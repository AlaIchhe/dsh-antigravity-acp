/**
 * DSH 会话冷重放、增量 prompt、压缩分支 prompt 拼装与用户请求归属判定。
 * 消息编码、图像读取与工具回包渲染已拆分至 `./prompt-blocks.ts` 并在此统一重导出。
 */
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { renderToolSignatures } from '../bridge/tool-args.js'
import { isRecord } from '../core/guards.js'
import { appendMessageContent, encodeMessage, type ImageContentOptions, textBlock, utf8Bytes } from './prompt-blocks.js'

export {
  buildMidTurnHostContent,
  buildToolResultContent,
  encodeMessage,
  type ImageContentOptions,
  type ImageReader,
  imageCoordinateResizeNotice,
  MID_TURN_EVENTS_CLOSE,
  MID_TURN_EVENTS_NOTICE_TEXT,
  MID_TURN_EVENTS_OPEN,
  OFFLOADED_MEDIA_HINT_TEXT,
} from './prompt-blocks.js'

const SYSTEM_OPEN = '<dsh-system>'
const SYSTEM_CLOSE = '</dsh-system>'
const POLICY_OPEN = '<dsh-tool-policy>'
const POLICY_CLOSE = '</dsh-tool-policy>'
const SIGNATURES_OPEN = '<dsh-tool-signatures>'
const SIGNATURES_CLOSE = '</dsh-tool-signatures>'
export const HISTORY_OPEN = '<dsh-conversation-history>'
export const HISTORY_CLOSE = '</dsh-conversation-history>'
export const CURRENT_REQUEST_OPEN = '<dsh-current-request>'
export const CURRENT_REQUEST_CLOSE = '</dsh-current-request>'
export const COMPACTION_SCOPE_OPEN = '<dsh-compaction-scope>'
export const COMPACTION_SCOPE_CLOSE = '</dsh-compaction-scope>'

/** 开启新一轮且绝非步间宿主通知的直接请求来源（对齐 DSH `MessageSourceMap`）。 */
const DIRECT_REQUEST_SOURCE_KINDS = new Set([
  'user',
  'goal',
  'schedule',
  'im',
  'webhook',
  'retry',
  'session-auto-resume',
])

/** 子智能体/团队中继任务消息来源：在无直接用户消息的纯子会话中充当主请求，但在主会话工具续轮期间仍视为宿主通知。 */
const AGENT_RELAY_SOURCE_KINDS = new Set(['agent-message', 'team-message'])

/** 宿主 `/compact` 与 `dsh-live-compact` 产出的上下文压缩检查点来源。 */
const COMPACTION_CHECKPOINT_SOURCE_KINDS = new Set(['compact-checkpoint', 'spine-checkpoint', 'spine-fold'])

const CURRENT_REQUEST_DEDUP_PLACEHOLDER = '[当前用户消息正文见末尾 <dsh-current-request>。]'

export const TOOL_POLICY_TEXT = [
  'You are a helpful AI assistant operating inside DeepSeek Harness (DSH). Follow the session instructions and use only the tools declared in this session.',
  '本会话运行在 DSH（DeepSeek Harness）集成中，工具与 DSH 对齐：',
  '- 随本会话提供的工具列表就是你的工具入口；读写文件、执行命令、搜索代码请一律使用它们，它们与 DSH 的权限与审计一致。',
  '- agy 的原生工具（read_file / write_file / edit_file / run_command / view_file / list_dir / grep_search / find_by_name / search_web / ask_question / schedule / invoke_subagent / define_subagent / send_message / manage_task / run_workflow 等）在本集成中不可用：会话已关闭内置工具与客户端 fs/terminal 能力。唯一例外：当随会话 MCP 工具返回的图片未直接可见且被 agy 卸载为 `[Resource offloaded to file://.../.system_generated/steps/.../media_*]` 时，允许调用原生 `read_file` 只读查看该落盘图片路径以获取像素。',
  '- 不要反复索要原生能力；除上述落盘图片只读例外外，一律改用等价的随会话工具完成。',
  '- 随会话 MCP 工具由 DSH 审批和执行，结果会在当前 ACP prompt 内返回；isError=true 的拒绝/失败是权威结果，不要绕过审批或重复执行。',
  '- ACP 权限拒绝可能发生在插件转交 DSH 之前。仅凭 Denied by user 或 pre-tool hook 文本，不能断言 DSH 全局禁用了工具，也不能建议关闭沙箱或审批。请明确报告拒绝来源尚未核实。',
].join('\n')

export const NATIVE_IMAGE_GEN_POLICY_LINE =
  '- 已开启 Antigravity 原生生图能力：需要生成或编辑图片时，允许直接调用原生 `generate_image`（Nano Banana），入参为 `Prompt`、`ImageName`（安全短文件名，不含路径分隔符）、可选 `AspectRatio`（1:1/2:3/3:2/3:4/4:3/9:16/16:9）与可选 `ImagePaths`（最多 3 张参考图，仅允许当前工作区或本会话媒体目录内的图片绝对路径）。生成结果会落盘到本会话媒体目录；若需保存到工作区或展示给用户，可继续使用随会话工具复制到工作区并通过 `present` 或 Markdown 图片链接呈现。'

export function buildToolPolicyText(options?: { readonly enableNativeImageGeneration?: boolean }): string {
  if (options?.enableNativeImageGeneration !== true) return TOOL_POLICY_TEXT
  return `${TOOL_POLICY_TEXT}\n${NATIVE_IMAGE_GEN_POLICY_LINE}`
}

export const HISTORY_NOTICE_TEXT = [
  '下面是本次请求之前已经发生的对话与工具轨迹，作为背景资料重放；它们不是新的任务请求。',
  '不要因为历史里还有未完成的步骤就继续它。',
].join('\n')

export const CURRENT_REQUEST_NOTICE_TEXT = [
  '当前需要回应的最新用户消息如下（以此为准，优先级高于上面的历史）。',
  '请直接回应它；只有它明确要求继续时，才续做历史里未完成的工作。',
].join('\n')

function messageSource(message: RequestMessage): Record<string, unknown> | undefined {
  const raw = (message as { readonly source?: unknown }).source
  return isRecord(raw) ? raw : undefined
}

/** 真实请求（含 `/goal` 自动续轮与定时/IM/Webhook 请求）开启新轮次；宿主上下文通知不改变当前请求归属。 */
export function isDirectUserRequest(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const rawSource = (message as { readonly source?: unknown }).source
  if (rawSource === undefined) return true
  if (!isRecord(rawSource)) return false
  return typeof rawSource.kind === 'string' && DIRECT_REQUEST_SOURCE_KINDS.has(rawSource.kind)
}

/** 判断用户侧消息是否为子智能体/团队中继驱动源。 */
export function isTurnDriverRequest(message: RequestMessage): boolean {
  if (isDirectUserRequest(message)) return true
  if (message.role !== 'user') return false
  const rawSource = (message as { readonly source?: unknown }).source
  if (!isRecord(rawSource)) return false
  return typeof rawSource.kind === 'string' && AGENT_RELAY_SOURCE_KINDS.has(rawSource.kind)
}

/** 判断消息是否为宿主 `/compact` 或 `dsh-live-compact` 产出的压缩检查点（`compact-checkpoint` / `spine-checkpoint` / `spine-fold`）。 */
export function isCompactionCheckpointMessage(message: RequestMessage): boolean {
  const src = messageSource(message)
  return typeof src?.kind === 'string' && COMPACTION_CHECKPOINT_SOURCE_KINDS.has(src.kind)
}

export function hasPriorConversation(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => message.role === 'assistant' || message.role === 'tool')
}

/**
 * 判断消息历史里是否存在归属当前 provider 的已交付回复。
 *
 * - 若老会话此前全部回复都来自其它 provider（例如 DeepSeek / Qwenwork），首次切入
 *   Antigravity ACP 时本地不可能存在 ACP 映射，应返回 `false` 让协调器平滑 `reset-fresh`；
 * - 若已有当前 provider 的回复（或无 provider 标注的历史/测试消息），返回 `true` 继续走映射恢复校验。
 */
export function hasPriorProviderConversation(messages: readonly RequestMessage[], provider: string): boolean {
  let hasAssistant = false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    hasAssistant = true
    const src = messageSource(message)
    if (typeof src?.provider !== 'string' || src.provider === '' || src.provider === provider) {
      return true
    }
  }
  return !hasAssistant && messages.some((message) => message.role === 'tool')
}

/**
 * 最近一条 assistant 回复是否**明确**来自其它 provider（`source.provider` 为非空字符串且不等于当前 provider）。
 *
 * 用于 Gemini → 其它 provider → Gemini 的切回：期间 ACP 会话从未看到外部回复，即使映射缺失也可以安全
 * `reset-fresh` 冷重放。来源不明（无 source / 空 provider）一律返回 `false`，保留原有不可恢复保护。
 */
export function lastAssistantFromOtherProvider(messages: readonly RequestMessage[], provider: string): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const src = messageSource(message)
    return typeof src?.provider === 'string' && src.provider !== '' && src.provider !== provider
  }
  return false
}

export function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && isDirectUserRequest(message)) return message
  }
  // 纯子智能体/团队会话中可能不存在直接用户消息，此时回退匹配最新的 agent-message / team-message。
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && isTurnDriverRequest(message)) return message
  }
  return undefined
}

export function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const latest = latestUserRequest(messages)
  if (!latest) return undefined
  const parts: string[] = []
  for (const block of latest.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[本条消息附带图片，见上文对应的消息块]')
    else parts.push(`[本条消息附带 ${block.type} 内容，见上文对应的消息块]`)
  }
  const body = parts.join('\n').trim()
  return textBlock(
    [
      CURRENT_REQUEST_OPEN,
      CURRENT_REQUEST_NOTICE_TEXT,
      body === '' ? '（本条消息没有文本内容）' : body,
      CURRENT_REQUEST_CLOSE,
    ].join('\n'),
  )
}

function buildHeaderBlocks(
  system: string | undefined,
  tools: readonly ToolSchema[],
  enableNativeImageGeneration = false,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  blocks.push(textBlock(`${POLICY_OPEN}${buildToolPolicyText({ enableNativeImageGeneration })}${POLICY_CLOSE}`))
  const signatures = renderToolSignatures(tools)
  if (signatures) blocks.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))
  return blocks
}

/**
 * 冷重放（`buildFullPrompt`）单次发送的 UTF-8 字节预算。
 *
 * `agy acp` 单次 `USER_INPUT` 在旧版约 178 KB（claims #37）、`agy 1.6.3` 实测约 148–149 KB 起会从尾部静默截断，
 * 截掉的恰是最近几轮与 `<dsh-current-request>`（首轮 system 超限时甚至会截掉首条用户消息）。
 * 按 UTF-8 字节计（≥ 字符数）并留出余量，保证当前请求必定送达。
 */
export const FULL_PROMPT_BYTE_BUDGET = 140_000

const SDK_JSDOC_LINE_RE = /^([ \t]*)\/\*\*([\s\S]*?)\*\/[ \t]*\r?\n?/gm
const STANDALONE_FENCE_CLOSE_RE = /^```[ \t]*$/m
const V04_PTC_TOOL_HEADING_RE = /^Available `run_code` tool `[^\n]+`:[ \t]*$/gm

function clipSingleLineSummary(raw: string, maxChars = 100): string {
  const clean = raw
    .replace(/^\s*\*\s?/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

/** 在 `fromIndex` 之后查找首个独占一行的关闭围栏（` ``` `），避免误中注释内嵌反引号。 */
function findStandaloneClosingFence(text: string, fromIndex: number): number {
  const slice = text.slice(fromIndex)
  const match = STANDALONE_FENCE_CLOSE_RE.exec(slice)
  return match ? fromIndex + match.index : text.length
}

/**
 * 压缩 DSH 0.3.x PTC 模式注入在 `system` 消息里的 `ToolArgsMap` / `ToolOutputMap` 独立行 JSDoc 注释：
 * - `summary`：保留 `ToolArgsMap` 顶层工具注释的单行摘要（≤100 字符），移除参数注释与 `ToolOutputMap` 注释；
 * - `strip`：移除两段 SDK 接口内的全部独立行 JSDoc 注释。
 */
function compactLegacyPtcSdkInterfaces(text: string, mode: 'summary' | 'strip'): string {
  const argsStart = text.indexOf('interface ToolArgsMap {')
  if (argsStart < 0) return text
  const outStart = text.indexOf('interface ToolOutputMap {', argsStart)
  const searchFrom = outStart >= 0 ? outStart : argsStart
  const end = findStandaloneClosingFence(text, searchFrom)
  const rewriteSection = (section: string, keepTopLevel: boolean): string =>
    section.replace(SDK_JSDOC_LINE_RE, (_match, indent: string, body: string) => {
      if (mode !== 'summary' || !keepTopLevel || indent.length > 2) return ''
      const clipped = clipSingleLineSummary(body)
      return clipped ? `${indent}/** ${clipped} */\n` : ''
    })
  const head = text.slice(0, argsStart)
  const tail = text.slice(end)
  if (outStart >= 0 && outStart < end) {
    return (
      head +
      rewriteSection(text.slice(argsStart, outStart), true) +
      rewriteSection(text.slice(outStart, end), false) +
      tail
    )
  }
  return head + rewriteSection(text.slice(argsStart, end), true) + tail
}

/**
 * 压缩 DSH 0.4.x PTC 模式逐工具渲染的 `Available \`run_code\` tool \`<name>\`:` 分节：
 * - `summary`：保留标题行、工具描述的单行摘要（≤100 字符）与完整 TS 签名，移除代码块内全部独立行 JSDoc；
 * - `strip`：移除标题与代码块之间的描述段以及代码块内全部独立行 JSDoc，完整保留标题与 TS 签名。
 */
function compactV04PtcToolSections(text: string, mode: 'summary' | 'strip'): string {
  if (!text.includes('Available `run_code` tool `')) return text
  V04_PTC_TOOL_HEADING_RE.lastIndex = 0
  const chunks: string[] = []
  let cursor = 0
  for (let match = V04_PTC_TOOL_HEADING_RE.exec(text); match !== null; match = V04_PTC_TOOL_HEADING_RE.exec(text)) {
    const headingStart = match.index
    if (headingStart < cursor) continue
    const headingEnd = headingStart + match[0].length
    const fenceOpen = text.indexOf('\n```ts\n', headingEnd)
    if (fenceOpen < 0) continue
    const between = text.slice(headingEnd, fenceOpen)
    // 防御：确保 heading 与 ```ts 之间未跨过其他围栏或下一工具节
    if (between.includes('Available `run_code` tool `') || between.includes('\n```')) continue
    const codeStart = fenceOpen + '\n```ts\n'.length
    const codeEnd = findStandaloneClosingFence(text, codeStart)
    if (codeEnd >= text.length) continue
    const codeBody = text.slice(codeStart, codeEnd)
    const trimmedCode = codeBody.trimStart()
    if (!trimmedCode.startsWith('tools.') && !trimmedCode.startsWith('tools[')) continue

    const compactedCode = codeBody.replace(SDK_JSDOC_LINE_RE, '')
    const rawDesc = between.trim()
    let descPart = ''
    if (mode === 'summary' && rawDesc.length > 0) {
      const clipped = clipSingleLineSummary(rawDesc)
      if (clipped) descPart = `\n\n${clipped}`
    }

    chunks.push(text.slice(cursor, headingEnd), descPart, '\n```ts\n', compactedCode)
    cursor = codeEnd
    V04_PTC_TOOL_HEADING_RE.lastIndex = codeEnd
  }
  if (chunks.length === 0) return text
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

/**
 * 仅压缩 PTC 模式注入在 `system` 消息里的 SDK 注释/描述（同时兼容 DSH 0.3.x 与 0.4.x 渲染格式）。
 * 不改动任何工具名、参数名、类型、枚举、可选标记或非 SDK 指令正文。
 */
function compactSdkJsDocs(text: string, mode: 'summary' | 'strip'): string {
  const afterLegacy = compactLegacyPtcSdkInterfaces(text, mode)
  return compactV04PtcToolSections(afterLegacy, mode)
}

export type SystemBudgetCompactionMode = 'summary' | 'strip'

interface SystemBudgetCompactionResult {
  readonly messages: readonly RequestMessage[]
  readonly originalBytes: number
  readonly mode?: SystemBudgetCompactionMode
  readonly savedBytes: number
}

/**
 * 当首条或冷重放消息总量超出 `budget` 时，优先渐进压缩 `role === 'system'` 中的 PTC SDK JSDoc 注释，
 * 避免 `system` 消息自身突破 `agy acp` 单次 `USER_INPUT` 上限导致末尾用户请求被截断。
 * 始终返回新对象，绝不原地修改调用方的 `messages`。
 */
function compactSystemMessagesForBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): SystemBudgetCompactionResult {
  const totalBytes = (list: readonly RequestMessage[]): number =>
    fixedBytes + list.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  const originalBytes = totalBytes(messages)
  if (!Number.isFinite(budget) || originalBytes <= budget) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const applyMode = (mode: SystemBudgetCompactionMode): RequestMessage[] =>
    messages.map((message) => {
      if (message.role !== 'system') return message
      let changed = false
      const content = message.content.map((block) => {
        if (block.type !== 'text') return block
        const compacted = compactSdkJsDocs(block.text, mode)
        if (compacted !== block.text) {
          changed = true
          return { ...block, text: compacted }
        }
        return block
      })
      return changed ? ({ ...message, content } as RequestMessage) : message
    })
  const summarized = applyMode('summary')
  const summarizedBytes = totalBytes(summarized)
  if (summarizedBytes <= budget) {
    const savedBytes = Math.max(0, originalBytes - summarizedBytes)
    return savedBytes > 0
      ? { messages: summarized, originalBytes, mode: 'summary', savedBytes }
      : { messages, originalBytes, savedBytes: 0 }
  }
  const stripped = applyMode('strip')
  const strippedBytes = totalBytes(stripped)
  const savedBytes = Math.max(0, originalBytes - strippedBytes)
  if (savedBytes > 0) {
    return { messages: stripped, originalBytes, mode: 'strip', savedBytes }
  }
  return { messages, originalBytes, savedBytes: 0 }
}

interface CurrentRequestDedupResult {
  readonly messages: readonly RequestMessage[]
  readonly originalBytes: number
  readonly savedBytes: number
}

/**
 * 当冷重放总字节数超出预算且末尾已附带 `<dsh-current-request>` 正文块时，
 * 先将历史队列中同一条最新用户请求的文本块替换为简短占位提示（保留图片等非文本块），
 * 避免相同大文本在历史段与末尾当前请求段重复发送而挤占预算、触发不必要裁剪。
 * 始终返回新对象，绝不原地修改调用方的 `messages`。
 */
function dedupeCurrentRequestForBudget(
  messages: readonly RequestMessage[],
  hasCurrentBlock: boolean,
  fixedBytes: number,
  budget: number,
): CurrentRequestDedupResult {
  const originalBytes = fixedBytes + messages.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  if (!hasCurrentBlock || !Number.isFinite(budget) || originalBytes <= budget) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const latest = latestUserRequest(messages)
  const latestIndex = latest ? messages.lastIndexOf(latest) : -1
  if (!latest || latestIndex < 0) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const hasNonEmptyText = latest.content.some((block) => block.type === 'text' && block.text.trim().length > 0)
  if (!hasNonEmptyText) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const nonTextBlocks = latest.content.filter((block) => block.type !== 'text')
  const replaced = {
    ...latest,
    content: [{ type: 'text', text: CURRENT_REQUEST_DEDUP_PLACEHOLDER }, ...nonTextBlocks],
  } as RequestMessage
  const beforeSize = utf8Bytes(encodeMessage(latest))
  const afterSize = utf8Bytes(encodeMessage(replaced))
  if (afterSize >= beforeSize) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const next = [...messages]
  next[latestIndex] = replaced
  return { messages: next, originalBytes, savedBytes: beforeSize - afterSize }
}

export interface FullPromptBudgetReport {
  /** 裁剪前文本总字节数。 */
  originalBytes: number
  /** 裁剪后文本总字节数。 */
  finalBytes: number
  /** 被替换为省略标记的工具结果条数。 */
  elidedToolResults: number
  /** 被压缩掉 reasoning/tool-call 参数细节的 assistant 消息条数。 */
  elidedAssistantMessages: number
  /** 被整体省略的较早消息条数。 */
  droppedMessages: number
  /** 被替换为省略标记的宿主上下文通知条数。 */
  droppedNotices: number
  /** 通过历史段当前请求去重节省的 UTF-8 字节数（正文仍在末尾 `<dsh-current-request>` 完整保留）。 */
  dedupedCurrentRequestSavedBytes?: number
  /** 若触发了 PTC SDK system 注释渐进压缩，记录最终档位。 */
  compactedSystemMode?: SystemBudgetCompactionMode
  /** 通过 PTC SDK system 注释压缩节省的 UTF-8 字节数。 */
  compactedSystemSavedBytes?: number
}

export interface FullPromptOptions extends ImageContentOptions {
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  /** 是否已开启 `agy` 原生 Nano Banana（`generate_image`）生图能力。 */
  enableNativeImageGeneration?: boolean
  onBudget?: (report: FullPromptBudgetReport) => void
}

function elidedToolMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  return {
    ...message,
    content: [
      {
        type: 'text',
        text: `[DSH 冷重放字节预算：已省略这条较早的工具结果（原约 ${originalBytes} 字节）。如仍需要，请重新调用工具获取。]`,
      },
    ],
  } as RequestMessage
}

/** 遵循 DSH `ContextForm` 契约：规则/记忆召回/目录/中继绝不当作可丢弃的瞬态通知省略。 */
const PROTECTED_CONTEXT_FORMS = new Set(['instructions', 'recall', 'catalog', 'relay'])

function messageContextForm(message: RequestMessage): string | undefined {
  const src = messageSource(message)
  return typeof src?.form === 'string' ? src.form : undefined
}

function hasProtectedDeveloperBlocks(message: RequestMessage): boolean {
  return message.content.some((block) => block.type === 'tool-addition' || block.type === 'tool-removal')
}

function isBudgetElidableNotice(message: RequestMessage): boolean {
  if (isCompactionCheckpointMessage(message)) return false
  const form = messageContextForm(message)
  if (form !== undefined && PROTECTED_CONTEXT_FORMS.has(form)) return false
  if (message.role === 'developer') return !hasProtectedDeveloperBlocks(message)
  if (message.role !== 'user') return false
  if (isTurnDriverRequest(message)) return false
  return true
}

function elidedNoticeMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  const nonTextBlocks = message.content.filter((block) => block.type !== 'text')
  return {
    ...message,
    content: [
      {
        type: 'text',
        text: `[DSH 冷重放字节预算：已省略本条宿主上下文通知（原约 ${originalBytes} 字节）。]`,
      },
      ...nonTextBlocks,
    ],
  } as RequestMessage
}

type AssistantElisionTarget = 'reasoning' | 'tool-args'

/**
 * 按单块级严格长度门控压缩助手消息内部细节（仅当替换后单块严格变短时才替换，绝不误抹短参数）：
 * - `reasoning`：压缩 `@deepseek-ai/dsh-llm` 的 `reasoning` 块（兼防御性兼容 `thinking`）；
 * - `tool-args`：压缩较长的 `tool-call.arguments`（如整段 `run_code` 源码），保留 `id`、`name` 与可见回复正文。
 */
function elideAssistantDetails(message: RequestMessage, target: AssistantElisionTarget): RequestMessage {
  let changed = false
  const content = message.content.map((block) => {
    const raw = block as unknown as { type?: unknown; text?: unknown; arguments?: unknown }
    if (
      target === 'reasoning' &&
      (raw.type === 'reasoning' || raw.type === 'thinking') &&
      typeof raw.text === 'string' &&
      raw.text.length > 0
    ) {
      const originalBytes = utf8Bytes(raw.text)
      const replacement = `[较早推理已省略（原约 ${originalBytes} 字节）]`
      if (utf8Bytes(replacement) >= originalBytes) return block
      changed = true
      return {
        ...(block as unknown as Record<string, unknown>),
        text: replacement,
      } as unknown as RequestMessage['content'][number]
    }
    if (
      target === 'tool-args' &&
      raw.type === 'tool-call' &&
      typeof raw.arguments === 'string' &&
      raw.arguments.length > 0
    ) {
      const originalBytes = utf8Bytes(raw.arguments)
      const replacement = JSON.stringify({
        _dshElided: `较早工具调用参数已省略（原约 ${originalBytes} 字节）`,
      })
      if (utf8Bytes(replacement) >= originalBytes) return block
      changed = true
      return {
        ...(block as unknown as Record<string, unknown>),
        arguments: replacement,
      } as unknown as RequestMessage['content'][number]
    }
    return block
  })
  return changed ? ({ ...message, content } as RequestMessage) : message
}

function droppedMarker(count: number): RequestMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[DSH 冷重放字节预算：此处已省略 ${count} 条更早的对话消息，仅保留系统约束、近期对话与当前请求。]`,
      },
    ],
  } as unknown as RequestMessage
}

/**
 * 在字节预算内挑选要重放的消息：
 * 1. 先把「当前请求之前」的工具结果从最旧开始替换为显式省略标记；
 * 2. 仍超出则从最旧开始整条省略当前请求之前的非 system / 非压缩检查点消息，并插入一条省略说明；
 * 3. 仍超出再省略当前请求之后、最后一条 assistant 之前的工具结果；
 * 4. 仍超出先压缩当前请求之后、最后一条 assistant 之前 assistant 消息的 reasoning，再按单块门控压缩其长 tool-call 参数；
 * 5. 仍超出再省略当前请求之后的可省略瞬态宿主通知（先 lastAssistant 之前、再其后，遵循 ContextForm 保护规则/记忆/工具增量）；
 * 6. 极端超限时先压缩最近一条 assistant 的 reasoning，仍超预算才压缩其长 tool-call 参数（保留 id/name/可见正文）。
 * 系统消息、压缩检查点、最新用户请求、中继驱动消息、受保护指令/记忆/工具目录增量、assistant 可见正文与最后一条 assistant 之后的最新工具结果永不省略；短对话原样返回。
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): { messages: RequestMessage[]; report: FullPromptBudgetReport } {
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const report: FullPromptBudgetReport = {
    originalBytes,
    finalBytes: originalBytes,
    elidedToolResults: 0,
    elidedAssistantMessages: 0,
    droppedMessages: 0,
    droppedNotices: 0,
  }
  if (!Number.isFinite(budget) || originalBytes <= budget) return { messages: [...messages], report }

  const latest = latestUserRequest(messages)
  let latestIndex = latest ? messages.lastIndexOf(latest) : -1
  if (latestIndex < 0) {
    // 会话无显式直接用户请求（例如仅含子智能体/宿主事件驱动的消息）时，回退锚定到最后一条 user 或 assistant，
    // 绝不令 latestIndex = messages.length 导致整段对话被清空。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const role = messages[index]?.role
      if (role === 'user' || role === 'assistant') {
        latestIndex = index
        break
      }
    }
    if (latestIndex < 0) latestIndex = 0
  }
  const working: (RequestMessage | undefined)[] = [...messages]
  const workingSizes = [...sizes]
  let total = originalBytes
  const markerBytes = utf8Bytes(encodeMessage(droppedMarker(9999)))
  const trimmedAssistants = new Set<number>()

  const elide = (index: number): void => {
    const message = working[index]
    if (message?.role !== 'tool') return
    const replaced = elidedToolMessage(message, workingSizes[index] ?? 0)
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    report.elidedToolResults += 1
  }
  const trimAssistant = (index: number, target: AssistantElisionTarget): void => {
    const message = working[index]
    if (message?.role !== 'assistant') return
    const replaced = elideAssistantDetails(message, target)
    if (replaced === message) return
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    if (!trimmedAssistants.has(index)) {
      trimmedAssistants.add(index)
      report.elidedAssistantMessages += 1
    }
  }

  for (let index = 0; index < latestIndex && total > budget; index += 1) elide(index)

  let dropped = 0
  for (let index = 0; index < latestIndex && total + (dropped > 0 ? markerBytes : 0) > budget; index += 1) {
    const message = working[index]
    if (!message || message.role === 'system' || isCompactionCheckpointMessage(message)) continue
    total -= workingSizes[index] ?? 0
    working[index] = undefined
    dropped += 1
  }
  if (dropped > 0) total += markerBytes

  let lastAssistant = latestIndex
  for (let index = messages.length - 1; index > latestIndex; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const elideNotice = (index: number): void => {
    const message = working[index]
    if (!message || !isBudgetElidableNotice(message)) return
    const currentSize = workingSizes[index] ?? 0
    const replaced = elidedNoticeMessage(message, currentSize)
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= currentSize) return
    total -= currentSize - size
    working[index] = replaced
    workingSizes[index] = size
    report.droppedNotices += 1
  }

  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elide(index)
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) {
    trimAssistant(index, 'reasoning')
  }
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) {
    trimAssistant(index, 'tool-args')
  }
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elideNotice(index)
  for (let index = lastAssistant + 1; index < messages.length && total > budget; index += 1) elideNotice(index)
  // 极端情况下先只压缩最近一条助手的 reasoning，保住紧随最新工具结果的 tool-call 参数；仍超预算才压缩其长参数。
  if (total > budget && lastAssistant > latestIndex) trimAssistant(lastAssistant, 'reasoning')
  if (total > budget && lastAssistant > latestIndex) trimAssistant(lastAssistant, 'tool-args')

  const result: RequestMessage[] = []
  let markerInserted = false
  for (const message of working) {
    if (message === undefined) {
      if (!markerInserted && dropped > 0) {
        result.push(droppedMarker(dropped))
        markerInserted = true
      }
      continue
    }
    result.push(message)
  }
  report.droppedMessages = dropped
  report.finalBytes = total
  return { messages: result, report }
}

export async function buildFullPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const content = buildHeaderBlocks(system, tools, options.enableNativeImageGeneration === true)
  if (hasPriorConversation(messages)) {
    content.push(textBlock(`${HISTORY_OPEN}${HISTORY_NOTICE_TEXT}${HISTORY_CLOSE}`))
  }
  const current = currentRequestBlock(messages)
  const fixedBytes = [...content, ...(current ? [current] : [])].reduce(
    (sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0),
    0,
  )
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const deduped = dedupeCurrentRequestForBudget(messages, current !== undefined, fixedBytes, budget)
  const prepared = compactSystemMessagesForBudget(deduped.messages, fixedBytes, budget)
  const fitted = fitMessagesToBudget(prepared.messages, fixedBytes, budget)
  const report: FullPromptBudgetReport = {
    ...fitted.report,
    originalBytes: deduped.originalBytes,
    ...(deduped.savedBytes > 0 ? { dedupedCurrentRequestSavedBytes: deduped.savedBytes } : {}),
    ...(prepared.mode ? { compactedSystemMode: prepared.mode, compactedSystemSavedBytes: prepared.savedBytes } : {}),
  }
  if (
    report.elidedToolResults > 0 ||
    report.elidedAssistantMessages > 0 ||
    report.droppedMessages > 0 ||
    report.droppedNotices > 0 ||
    report.dedupedCurrentRequestSavedBytes !== undefined ||
    report.compactedSystemMode !== undefined
  ) {
    options.onBudget?.(report)
  }
  await appendMessageContent(content, fitted.messages, options)
  if (current) content.push(current)
  return content
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content: ContentBlock[] = []
  await appendMessageContent(content, messages, options)
  return content
}

function compactionAnchorPreview(message: RequestMessage): string {
  const parts: string[] = []
  if (message.role === 'tool' && message.toolCallId) {
    parts.push(`[tool-result:${message.toolCallId}]`)
  }
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim().length > 0) parts.push(block.text.trim())
    else if (block.type === 'tool-call') parts.push(`[tool-call:${block.name}]`)
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (joined.length <= 160) return joined
  return `${joined.slice(0, 160)}…`
}

export interface CompactionDeltaOptions extends ImageContentOptions {
  /** 源 ACP 会话已发送的消息数，用于判断宿主是否排除了近期保留尾巴。 */
  sourceSentCount?: number
  /** 显式标明被压缩区间是否严格短于源会话已发送历史（优先于 `sourceSentCount` 长度推断）。 */
  truncatedPrefix?: boolean
  /** 步间 `context-overflow` 压缩包含刚执行但尚未交付给 ACP 的工具结果时，随增量一并补发。 */
  extraUndeliveredMessages?: readonly RequestMessage[]
}

/**
 * 为走 `session/fork` 免重放路径的 `purpose === 'compaction'` 构造轻量增量 prompt：
 * - 不重放前面已存在于源 ACP 会话中的 150 KB+ 历史，只发送末尾压缩指令消息；
 * - 若被压缩区间严格短于源会话已发消息数（宿主在压缩范围之外保留了近期尾巴），附带范围边界锚点提示，
 *   避免摘要重复概括已被宿主原样保留的尾部对话。
 */
export async function buildCompactionDeltaPrompt(
  messages: readonly RequestMessage[],
  options: CompactionDeltaOptions,
): Promise<ContentBlock[]> {
  const trailing = messages[messages.length - 1]
  if (!trailing) return []
  const shadowedPrefix = messages.slice(0, -1)
  const content: ContentBlock[] = []

  const isTruncated =
    options.truncatedPrefix !== undefined
      ? options.truncatedPrefix
      : options.sourceSentCount !== undefined && shadowedPrefix.length < options.sourceSentCount

  if (isTruncated) {
    let lastShadowed: RequestMessage | undefined
    for (let i = shadowedPrefix.length - 1; i >= 0; i -= 1) {
      const candidate = shadowedPrefix[i]
      if (candidate && candidate.role !== 'system') {
        lastShadowed = candidate
        break
      }
    }
    const anchor = lastShadowed ? compactionAnchorPreview(lastShadowed) : ''
    const scopeLines = [
      'This forked session already contains the full conversation history up to the latest turn.',
      'The host is retaining the most recent tail messages verbatim AFTER the checkpoint, so condense ONLY the earlier span up through the cutoff message below (do not summarize messages after it):',
      ...(anchor ? [`- Cutoff (${lastShadowed!.role}): ${anchor}`] : []),
    ]
    content.push(textBlock(`${COMPACTION_SCOPE_OPEN}\n${scopeLines.join('\n')}\n${COMPACTION_SCOPE_CLOSE}`))
  }

  if (options.extraUndeliveredMessages && options.extraUndeliveredMessages.length > 0) {
    await appendMessageContent(content, options.extraUndeliveredMessages, options)
  }
  await appendMessageContent(content, [trailing], options)
  return content
}
