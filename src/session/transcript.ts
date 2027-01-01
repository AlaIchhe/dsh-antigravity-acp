/**
 * DSH 会话冷重放、增量 prompt、压缩分支 prompt 拼装与用户请求归属判定。
 */
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type {
  AssistantMessage,
  RequestMessage,
  SystemPromptMessageSource,
  SystemPromptSectionState,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { renderToolSignatures } from '../bridge/tool-args.js'
import type { ExposedToolsPlan } from '../bridge/tool-router-plan.js'
import { AGY_ADAPTER_ERROR } from '../core/errors.js'
import { appendMessageContent, encodeMessage, type ImageContentOptions, textBlock, utf8Bytes } from './prompt-blocks.js'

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
const SPINE_FOLD_SOURCE_KINDS = new Set(['spine-fold'])
const SUBAGENT_SETTLED_SOURCE_KINDS = new Set(['subagent-settled'])

const SUPERSEDABLE_CONTEXT_FORMS = new Set(['snapshot', 'catalog'])

const CURRENT_REQUEST_DEDUP_PLACEHOLDER = '[当前用户消息正文见末尾 <dsh-current-request>。]'

export const TOOL_POLICY_TEXT = [
  'You are a helpful AI assistant operating inside DeepSeek Harness (DSH). Follow the session instructions and use only the tools declared in this session.',
  '本会话运行在 DSH（DeepSeek Harness）集成中，工具与 DSH 对齐：',
  '- 随本会话提供的工具列表就是你的工具入口；读写文件、执行命令、搜索代码请一律使用它们，它们与 DSH 的权限与审计一致。',
  '- agy 的原生工具（read_file / write_file / edit_file / run_command / list_dir / grep_search / find_by_name / search_web / ask_question / schedule / invoke_subagent / define_subagent / send_message / manage_task / run_workflow 等）在本集成中不可用：会话已关闭内置工具与客户端 fs/terminal 能力。唯一例外：当随会话 MCP 工具返回的图片未直接可见且被 agy 卸载为 `[Resource offloaded to file://.../.system_generated/steps/.../media_*]` 时，允许调用原生 `read_file` 只读查看该落盘图片路径以获取像素。',
  '- 不要反复索要原生能力；除上述落盘图片只读例外外，一律改用等价的随会话工具完成。',
  '- 随会话 MCP 工具由 DSH 审批和执行，结果会在当前 ACP prompt 内返回；isError=true 的拒绝/失败是权威结果，不要绕过审批或重复执行。',
  '- ACP 权限拒绝可能发生在插件转交 DSH 之前。仅凭 Denied by user 或 pre-tool hook 文本，不能断言 DSH 全局禁用了工具，也不能建议关闭沙箱或审批。请明确报告拒绝来源尚未核实。',
].join('\n')

export const NATIVE_IMAGE_GEN_POLICY_LINE =
  '- 已开启 Antigravity 原生生图能力：需要生成或编辑图片时，允许直接调用原生 `generate_image`（Nano Banana），入参为 `Prompt`、`ImageName`（安全短文件名，不含路径分隔符）、可选 `AspectRatio`（1:1/2:3/3:2/3:4/4:3/9:16/16:9）与可选 `ImagePaths`（最多 3 张参考图，仅允许当前工作区或本会话媒体目录内的图片绝对路径）。生成结果会落盘到本会话媒体目录；若需保存到工作区或展示给用户，可继续使用随会话工具复制到工作区并通过 `present` 或 Markdown 图片链接呈现。'

export const ONE_SHOT_TOOL_POLICY_TEXT = [
  'You are a helpful AI assistant operating inside DeepSeek Harness (DSH).',
  '这是一次性只读辅助请求（例如上下文压缩、摘要或标题生成）：',
  '- 本会话不提供任何可用工具，严禁调用任何工具（包括 agy 原生 read_file / generate_image 等一切内置工具）。',
  '- 请仅基于本次请求中已提供的上下文与指令，直接输出文本结果。',
].join('\n')

export function buildToolPolicyText(options?: {
  readonly enableNativeImageGeneration?: boolean
  readonly oneShot?: boolean
}): string {
  if (options?.oneShot === true) return ONE_SHOT_TOOL_POLICY_TEXT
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

export const ONE_SHOT_REQUEST_NOTICE_TEXT = [
  '当前需要执行的一次性辅助指令如下（以此为准，优先级高于上面的历史）。',
  '请直接按此指令输出文本结果，不要继续历史中未完成的对话或调用任何工具。',
].join('\n')

/** 真实请求（含 `/goal` 自动续轮与定时/IM/Webhook 请求）开启新轮次；宿主上下文通知不改变当前请求归属。 */
export function isDirectUserRequest(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  return message.source === undefined || DIRECT_REQUEST_SOURCE_KINDS.has(message.source.kind)
}

/** 判断用户侧消息是否为子智能体/团队中继驱动源。 */
export function isTurnDriverRequest(message: RequestMessage): boolean {
  if (isDirectUserRequest(message)) return true
  if (message.role !== 'user') return false
  return message.source !== undefined && AGENT_RELAY_SOURCE_KINDS.has(message.source.kind)
}

/** 判断消息是否为宿主 `/compact` 或 `dsh-live-compact` 产出的压缩检查点（`compact-checkpoint` / `spine-checkpoint` / `spine-fold`）。 */
export function isCompactionCheckpointMessage(message: RequestMessage): boolean {
  return message.source !== undefined && COMPACTION_CHECKPOINT_SOURCE_KINDS.has(message.source.kind)
}

function isSubagentSettledMessage(message: RequestMessage): boolean {
  return (
    message.role === 'user' && message.source !== undefined && SUBAGENT_SETTLED_SOURCE_KINDS.has(message.source.kind)
  )
}

function messageSourceField(message: RequestMessage, key: string): string | undefined {
  const src = message.source
  if (!src || !(key in src)) return undefined
  const value = (src as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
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
    if (!message.source?.provider || message.source.provider === provider) {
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
    return Boolean(message.source?.provider && message.source.provider !== provider)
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

/**
 * 解析 `<dsh-current-request>` 与预算裁剪共用的请求锚点消息：
 * - 常规对话按 `latestUserRequest` 匹配最新直接用户/驱动消息；
 * - `oneShot`（压缩/标题等一次性辅助请求）只锚定末尾的 `role === 'user'` 指令消息（无论其自定义 `source.kind` 为何），
 *   绝不向前捞取早已回复的历史旧用户消息充当高优先级 `<dsh-current-request>`（#59）。
 */
function resolveAnchorRequest(messages: readonly RequestMessage[], oneShot?: boolean): RequestMessage | undefined {
  if (oneShot === true) {
    const trailing = messages[messages.length - 1]
    return trailing?.role === 'user' ? trailing : undefined
  }
  return latestUserRequest(messages)
}

export function currentRequestBlock(
  messages: readonly RequestMessage[],
  options?: { readonly oneShot?: boolean },
): ContentBlock | undefined {
  const latest = resolveAnchorRequest(messages, options?.oneShot)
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
      options?.oneShot === true ? ONE_SHOT_REQUEST_NOTICE_TEXT : CURRENT_REQUEST_NOTICE_TEXT,
      body === '' ? '（本条消息没有文本内容）' : body,
      CURRENT_REQUEST_CLOSE,
    ].join('\n'),
  )
}

function buildHeaderBlocks(
  system: string | undefined,
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  blocks.push(textBlock(`${POLICY_OPEN}${buildToolPolicyText(options)}${POLICY_CLOSE}`))
  if (options.oneShot !== true) {
    const signatures = renderToolSignatures(tools, options.toolPlan)
    if (signatures) blocks.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))
  }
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

export type PromptBudgetPath = 'full' | 'delta' | 'compaction-delta'

export interface PromptOversizeDiagnostic {
  readonly path: PromptBudgetPath
  readonly headerBytes?: number
  readonly messages?: readonly RequestMessage[]
  readonly budget?: number
  readonly report?: FullPromptBudgetReport
  readonly onOversize?: (summary: string) => void
}

function promptTextBytes(content: readonly ContentBlock[]): number {
  return content.reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
}

function summarizeRoleBytes(messages: readonly RequestMessage[]): string {
  const totals: Record<string, number> = {}
  for (const message of messages) {
    totals[message.role] = (totals[message.role] ?? 0) + utf8Bytes(encodeMessage(message))
  }
  return Object.entries(totals)
    .map(([role, bytes]) => `${role}:${bytes}`)
    .join(',')
}

function summarizeTopSystemSections(messages: readonly RequestMessage[], limit = 5): string | undefined {
  const totals = new Map<string, number>()
  for (const message of messages) {
    if (message.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    const source = message.source as SystemPromptMessageSource
    if (!source.sections) continue
    for (const section of source.sections) {
      let bytes = 0
      if (section.state === 'active') {
        const block = message.content[section.contentIndex]
        if (block?.type === 'text') bytes += utf8Bytes(block.text)
      }
      if (section.noticeIndex) {
        for (const idx of section.noticeIndex) {
          const block = message.content[idx]
          if (block?.type === 'text') bytes += utf8Bytes(block.text)
        }
      }
      if (bytes > 0) totals.set(section.name, (totals.get(section.name) ?? 0) + bytes)
    }
  }
  if (totals.size === 0) return undefined
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, bytes]) => `${name}:${bytes}`)
    .join(',')
}

function formatOversizeDiagnostic(bytes: number, budget: number, diag: PromptOversizeDiagnostic): string {
  const parts = [`path=${diag.path}`, `final=${bytes}B`, `budget=${budget}B`]
  if (diag.report) parts.push(`original=${diag.report.originalBytes}B`)
  if (diag.headerBytes !== undefined && diag.headerBytes > 0) parts.push(`header=${diag.headerBytes}B`)
  if (diag.messages && diag.messages.length > 0) {
    parts.push(`msgs=${diag.messages.length}`, `roles={${summarizeRoleBytes(diag.messages)}}`)
    const sysSections = summarizeTopSystemSections(diag.messages)
    if (sysSections) parts.push(`sysSections={${sysSections}}`)
  }
  if (diag.report) {
    if (diag.report.foldedSystemSections) {
      parts.push(`foldedSystem=${diag.report.foldedSystemSections}(-${diag.report.foldedSystemSavedBytes ?? 0}B)`)
    }
    if (diag.report.foldedContextMessages) {
      parts.push(`foldedContext=${diag.report.foldedContextMessages}(-${diag.report.foldedContextSavedBytes ?? 0}B)`)
    }
    if (diag.report.omittedCheckpointQuotes) parts.push(`omittedQuotes=${diag.report.omittedCheckpointQuotes}`)
    if (diag.report.droppedCheckpoints) parts.push(`droppedCheckpoints=${diag.report.droppedCheckpoints}`)
    if (diag.report.compactedSystemMode) {
      parts.push(`compactedSystem=${diag.report.compactedSystemMode}(-${diag.report.compactedSystemSavedBytes ?? 0}B)`)
    }
    if (diag.report.truncatedSubagentNotices) {
      parts.push(`truncatedSubagent=${diag.report.truncatedSubagentNotices}`)
    }
    parts.push(
      `elidedTools=${diag.report.elidedToolResults}`,
      `elidedAssistant=${diag.report.elidedAssistantMessages}`,
      `dropped=${diag.report.droppedMessages}`,
      `droppedNotices=${diag.report.droppedNotices}`,
    )
  }
  return parts.join(' ')
}

/** 所有 session/prompt 路径共用；包含最终生成的图片说明和省略标记。 */
export function assertPromptBudget(content: readonly ContentBlock[], diagnostic?: PromptOversizeDiagnostic): void {
  const budget = diagnostic?.budget ?? FULL_PROMPT_BYTE_BUDGET
  const bytes = promptTextBytes(content)
  if (bytes > budget) {
    if (diagnostic) diagnostic.onOversize?.(formatOversizeDiagnostic(bytes, budget, diagnostic))
    const pathNote = diagnostic ? `（path=${diagnostic.path}）` : ''
    throw LlmError.fromFailure({
      code: AGY_ADAPTER_ERROR.PROMPT_TOO_LARGE,
      message: `本轮请求未发送${pathNote}：文本共 ${bytes} 字节，超过 ${budget} 字节安全预算。请缩短输入、将大段内容改为文件，或减少工具目录和上下文。`,
    })
  }
}

const SDK_JSDOC_LINE_RE = /^([ \t]*)\/\*\*([\s\S]*?)\*\/[ \t]*\r?\n?/gm
const STANDALONE_FENCE_CLOSE_RE = /^```[ \t]*$/m
const PTC_TOOL_HEADING_RE = /^Available `run_code` tool `[^\n]+`:[ \t]*$/gm

function clipSingleLineSummary(raw: string, maxChars = 100): string {
  const clean = raw
    .replace(/^\s*\*\s?/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length <= maxChars
    ? clean
    : `${clean
        .slice(0, maxChars - 1)
        .replace(/[\uD800-\uDBFF]$/, '')
        .trimEnd()}…`
}

/** 在 `fromIndex` 之后查找首个独占一行的关闭围栏（` ``` `），避免误中注释内嵌反引号。 */
function findStandaloneClosingFence(text: string, fromIndex: number): number {
  const slice = text.slice(fromIndex)
  const match = STANDALONE_FENCE_CLOSE_RE.exec(slice)
  return match ? fromIndex + match.index : text.length
}

/**
 * 压缩 DSH PTC 模式逐工具渲染的 `Available \`run_code\` tool \`<name>\`:` 分节：
 * - `summary`：保留标题行、工具描述的单行摘要（≤100 字符）与完整 TS 签名，移除代码块内全部独立行 JSDoc；
 * - `strip`：移除标题与代码块之间的描述段以及代码块内全部独立行 JSDoc，完整保留标题与 TS 签名。
 */
function compactPtcToolSections(text: string, mode: 'summary' | 'strip'): string {
  if (!text.includes('Available `run_code` tool `')) return text
  PTC_TOOL_HEADING_RE.lastIndex = 0
  const chunks: string[] = []
  let cursor = 0
  for (let match = PTC_TOOL_HEADING_RE.exec(text); match !== null; match = PTC_TOOL_HEADING_RE.exec(text)) {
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
    PTC_TOOL_HEADING_RE.lastIndex = codeEnd
  }
  if (chunks.length === 0) return text
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

export type SystemBudgetCompactionMode = 'summary' | 'strip'

/** 只匹配 dsh-mcp-client catalog() 的标题、加载指引及紧邻的工具列表。 */
function compactMcpCatalogs(text: string, mode: SystemBudgetCompactionMode): string {
  if (!text.includes('### On-demand tools from MCP server ')) return text
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!/^### On-demand tools from MCP server .+$/.test(lines[i]!) || lines[i + 1] !== '' || lines[i + 3] !== '')
      continue
    if (!/^These tools are not in your tool list\. Before calling one, load it with \S+\.$/.test(lines[i + 2] ?? ''))
      continue
    let j = i + 4
    for (; j < lines.length; j++) {
      const line = lines[j]!
      if (!line.startsWith('- ') || line.length <= 2) break
      const sep = line.indexOf(': ', 2)
      if (sep < 0) continue
      const name = line.slice(2, sep)
      const desc = line.slice(sep + 2)
      if (mode === 'strip') lines[j] = `- ${name}`
      else if (desc.length > 64) lines[j] = `- ${name}: ${clipSingleLineSummary(desc, 64)}`
    }
    i = j - 1
  }
  return lines.join('\n')
}

/** frameSummary 的引用没有可靠的逐消息分隔符。只替换首尾框架内的完整引用，绝不扫描摘要正文。 */
function omitCheckpointQuote(message: RequestMessage): RequestMessage {
  if (message.role !== 'user' || message.source?.kind !== 'compact-checkpoint' || message.content.length < 3)
    return message
  const head = message.content[0]
  const tail = message.content.at(-1)
  const open = '\n\n<compacted-summary>'
  const close = '</compacted-summary>'
  const start = '\n\n<recent-messages>\n'
  const end = '\n</recent-messages>'
  if (head?.type !== 'text' || tail?.type !== 'text' || !head.text.endsWith(open) || !tail.text.startsWith(close))
    return message
  const prefix = head.text.slice(0, -open.length)
  const suffix = tail.text.slice(close.length)
  const at = prefix.indexOf(start)
  const before = at >= 0 && prefix.endsWith(end) && suffix === ''
  const after = at < 0 && suffix.startsWith(start) && suffix.endsWith(end)
  if (!before && !after) return message
  const notice = `${start}[DSH 冷重放字节预算：近期历史引用已省略，摘要完整保留。]${end}`
  const content = [...message.content]
  if (before) content[0] = { ...head, text: prefix.slice(0, at) + notice + open }
  else content[content.length - 1] = { ...tail, text: close + notice }
  return { ...message, content }
}

function compactSystemMessage(message: RequestMessage, mode: SystemBudgetCompactionMode): RequestMessage {
  if (message.role !== 'system') return message
  let changed = false
  const content = message.content.map((block) => {
    if (block.type !== 'text') return block
    const compacted = compactMcpCatalogs(compactPtcToolSections(block.text, mode), mode)
    if (compacted !== block.text) {
      changed = true
      return { ...block, text: compacted }
    }
    return block
  })
  return changed ? ({ ...message, content } as RequestMessage) : message
}

/**
 * 严格依据 DSH `SystemPromptMessageSource`（`source.kind === 'system-prompt'`）契约，
 * 折叠已被较晚 `system/message` 同名 section 替代/退役或 `reset: true` 覆盖的旧系统段。
 * 绝不按正则猜文案，不触碰非 `system-prompt` 来源的系统消息，不原地修改输入。
 */
function foldSupersededSystemSections(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
): { foldedSections: number; savedBytes: number } {
  const seenNames = new Set<string>()
  let resetSeen = false
  let foldedSections = 0
  let savedBytes = 0

  for (let i = working.length - 1; i >= 0; i--) {
    const message = working[i]
    if (message?.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    const source = message.source as SystemPromptMessageSource
    const currentSize = workingSizes[i] ?? 0

    if (resetSeen) {
      working[i] = undefined
      workingSizes[i] = 0
      savedBytes += currentSize
      foldedSections += Math.max(1, source.sections?.length ?? 1)
      continue
    }

    const sections = source.sections
    if (sections && sections.length > 0) {
      const dropIndices = new Set<number>()
      const keptSections: SystemPromptSectionState[] = []
      let droppedCount = 0
      for (const section of sections) {
        if (seenNames.has(section.name)) {
          droppedCount += 1
          if (section.state === 'active') dropIndices.add(section.contentIndex)
          if (section.noticeIndex) {
            for (const idx of section.noticeIndex) dropIndices.add(idx)
          }
        } else {
          seenNames.add(section.name)
          keptSections.push(section)
        }
      }

      if (droppedCount > 0) {
        const nextContent: RequestMessage['content'][number][] = []
        const indexMap = new Map<number, number>()
        for (let idx = 0; idx < message.content.length; idx++) {
          if (dropIndices.has(idx)) continue
          indexMap.set(idx, nextContent.length)
          nextContent.push(message.content[idx]!)
        }
        if (nextContent.length === 0) {
          working[i] = undefined
          workingSizes[i] = 0
          savedBytes += currentSize
          foldedSections += droppedCount
        } else {
          const remappedSections: SystemPromptSectionState[] = keptSections.map((section) => {
            const noticeIndex = section.noticeIndex
              ?.map((idx) => indexMap.get(idx))
              .filter((idx): idx is number => idx !== undefined)
            const noticeField = noticeIndex && noticeIndex.length > 0 ? { noticeIndex } : {}
            if (section.state === 'retired') {
              return { name: section.name, state: 'retired', ...noticeField }
            }
            return {
              name: section.name,
              state: 'active',
              order: section.order,
              contentIndex: indexMap.get(section.contentIndex) ?? section.contentIndex,
              ...noticeField,
            }
          })
          const nextMessage = {
            ...message,
            content: nextContent,
            source: { ...source, sections: remappedSections },
          } as RequestMessage
          const nextSize = utf8Bytes(encodeMessage(nextMessage))
          if (nextSize < currentSize) {
            working[i] = nextMessage
            workingSizes[i] = nextSize
            savedBytes += currentSize - nextSize
            foldedSections += droppedCount
          }
        }
      }
    }

    if (source.reset === true) resetSeen = true
  }

  return { foldedSections, savedBytes }
}

/**
 * 依据 DSH `ContextForm` 契约，折叠已被较晚同源（相同 `source.kind`）消息覆盖的旧 `snapshot` / `catalog`。
 * 仅做零信息损失的同源去重，绝不触碰 `system`、检查点或含工具增删块的 developer 消息。
 */
function foldSupersededContextMessages(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
): { foldedMessages: number; savedBytes: number } {
  const seenByForm = new Map<string, Set<string>>()
  let foldedMessages = 0
  let savedBytes = 0

  for (let i = working.length - 1; i >= 0; i--) {
    const message = working[i]
    if (!message || message.role === 'system' || isCompactionCheckpointMessage(message)) continue
    if (message.role === 'developer' && hasProtectedDeveloperBlocks(message)) continue
    const kind = message.source?.kind
    const form = messageContextForm(message)
    if (!kind || !form || !SUPERSEDABLE_CONTEXT_FORMS.has(form)) continue

    let seen = seenByForm.get(form)
    if (!seen) {
      seen = new Set<string>()
      seenByForm.set(form, seen)
    }
    if (seen.has(kind)) {
      savedBytes += workingSizes[i] ?? 0
      working[i] = undefined
      workingSizes[i] = 0
      foldedMessages += 1
    } else {
      seen.add(kind)
    }
  }

  return { foldedMessages, savedBytes }
}

/**
 * 依据 DSH `SystemPromptSectionState` 契约，超预算时剥离已退役（`state === 'retired'`）的纯过渡通知块，
 * 绝不触碰 `state === 'active'` 的规范指令段。
 */
function stripRetiredSystemNotices(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
): { strippedSections: number; savedBytes: number } {
  let strippedSections = 0
  let savedBytes = 0

  for (let i = 0; i < working.length; i++) {
    const message = working[i]
    if (message?.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    const source = message.source as SystemPromptMessageSource
    const sections = source.sections
    if (!sections || sections.length === 0) continue

    const dropIndices = new Set<number>()
    const keptSections: SystemPromptSectionState[] = []
    let droppedCount = 0
    for (const section of sections) {
      if (section.state === 'retired' && section.noticeIndex && section.noticeIndex.length > 0) {
        droppedCount += 1
        for (const idx of section.noticeIndex) dropIndices.add(idx)
      } else {
        keptSections.push(section)
      }
    }
    if (droppedCount === 0) continue

    const currentSize = workingSizes[i] ?? 0
    const nextContent: RequestMessage['content'][number][] = []
    const indexMap = new Map<number, number>()
    for (let idx = 0; idx < message.content.length; idx++) {
      if (dropIndices.has(idx)) continue
      indexMap.set(idx, nextContent.length)
      nextContent.push(message.content[idx]!)
    }
    if (nextContent.length === 0) {
      working[i] = undefined
      workingSizes[i] = 0
      savedBytes += currentSize
      strippedSections += droppedCount
    } else {
      const remappedSections: SystemPromptSectionState[] = keptSections.map((section) => {
        const noticeIndex = section.noticeIndex
          ?.map((idx) => indexMap.get(idx))
          .filter((idx): idx is number => idx !== undefined)
        const noticeField = noticeIndex && noticeIndex.length > 0 ? { noticeIndex } : {}
        if (section.state === 'retired') {
          return { name: section.name, state: 'retired', ...noticeField }
        }
        return {
          name: section.name,
          state: 'active',
          order: section.order,
          contentIndex: indexMap.get(section.contentIndex) ?? section.contentIndex,
          ...noticeField,
        }
      })
      const nextMessage = {
        ...message,
        content: nextContent,
        source: { ...source, sections: remappedSections },
      } as RequestMessage
      const nextSize = utf8Bytes(encodeMessage(nextMessage))
      if (nextSize < currentSize) {
        working[i] = nextMessage
        workingSizes[i] = nextSize
        savedBytes += currentSize - nextSize
        strippedSections += droppedCount
      }
    }
  }

  return { strippedSections, savedBytes }
}

function compactSystemMessagesInPlace(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
  total: number,
  budget: number,
): { mode?: SystemBudgetCompactionMode; savedBytes: number } {
  const trySystemMode = (mode: SystemBudgetCompactionMode) => {
    const nextMessages: (RequestMessage | undefined)[] = [...working]
    const nextSizes = [...workingSizes]
    let saved = 0
    for (let i = 0; i < working.length; i++) {
      const message = working[i]
      if (message?.role !== 'system') continue
      const compacted = compactSystemMessage(message, mode)
      if (compacted === message) continue
      const size = utf8Bytes(encodeMessage(compacted))
      if (size >= (workingSizes[i] ?? 0)) continue
      saved += (workingSizes[i] ?? 0) - size
      nextMessages[i] = compacted
      nextSizes[i] = size
    }
    return { nextMessages, nextSizes, saved }
  }
  const summary = trySystemMode('summary')
  const chosen =
    total - summary.saved <= budget
      ? summary.saved > 0
        ? { mode: 'summary' as const, ...summary }
        : undefined
      : (() => {
          const strip = trySystemMode('strip')
          return strip.saved > 0 ? { mode: 'strip' as const, ...strip } : undefined
        })()
  if (!chosen) return { savedBytes: 0 }
  for (let i = 0; i < working.length; i++) {
    working[i] = chosen.nextMessages[i]
    workingSizes[i] = chosen.nextSizes[i]!
  }
  return { mode: chosen.mode, savedBytes: chosen.saved }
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
  oneShot?: boolean,
): CurrentRequestDedupResult {
  const originalBytes = fixedBytes + messages.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  if (!hasCurrentBlock || !Number.isFinite(budget) || originalBytes <= budget) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const latest = resolveAnchorRequest(messages, oneShot)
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
  /** 通过 DSH system-prompt 契约折叠的已失效旧系统段数量。 */
  foldedSystemSections?: number
  /** 通过折叠已失效旧系统段节省的 UTF-8 字节数。 */
  foldedSystemSavedBytes?: number
  /** 通过 DSH ContextForm 覆盖契约折叠的旧 snapshot/catalog 条数。 */
  foldedContextMessages?: number
  /** 通过折叠旧 snapshot/catalog 节省的 UTF-8 字节数。 */
  foldedContextSavedBytes?: number
  /** 若触发了 PTC SDK system 注释渐进压缩，记录最终档位。 */
  compactedSystemMode?: SystemBudgetCompactionMode
  /** 通过 PTC SDK system 注释压缩节省的 UTF-8 字节数。 */
  compactedSystemSavedBytes?: number
  omittedCheckpointQuotes?: number
  /** 极端超预算时按从旧到新合并省略的历史压缩检查点条数。 */
  droppedCheckpoints?: number
  /** 极端超预算时按有界窗口截断（保留 summary 与头尾）的尾部未消费子代理汇报条数。 */
  truncatedSubagentNotices?: number
}

export interface FullPromptOptions extends ImageContentOptions {
  toolPlan?: ExposedToolsPlan
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  /** 是否为一次性只读辅助请求（标题/压缩等）：不附带工具目录，仅锚定末尾指令，避免误调工具或回指历史旧消息（#59）。 */
  oneShot?: boolean
  /** 是否已开启 `agy` 原生 Nano Banana（`generate_image`）生图能力。 */
  enableNativeImageGeneration?: boolean
  onBudget?: (report: FullPromptBudgetReport) => void
}

function elidedToolMessage(message: RequestMessage, originalBytes: number, oneShot?: boolean): RequestMessage {
  return {
    ...message,
    content: [
      {
        type: 'text',
        text: oneShot
          ? `[DSH 冷重放字节预算：已省略这条较早的工具结果（原约 ${originalBytes} 字节）。]`
          : `[DSH 冷重放字节预算：已省略这条较早的工具结果（原约 ${originalBytes} 字节）。如仍需要，请重新调用工具获取。]`,
      },
    ],
  } as RequestMessage
}

/** 遵循 DSH `ContextForm` 契约：规则/记忆召回/目录/中继绝不当作可丢弃的瞬态通知省略。 */
const PROTECTED_CONTEXT_FORMS = new Set(['instructions', 'recall', 'catalog', 'relay'])

export function messageContextForm(message: RequestMessage): string | undefined {
  const src = message.source
  return src && 'form' in src && typeof src.form === 'string' ? src.form : undefined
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
  const kind = message.source?.kind
  const summary = messageSourceField(message, 'summary')
  const senderSessionId = messageSourceField(message, 'senderSessionId')
  const metaParts: string[] = []
  if (kind) metaParts.push(`kind=${kind}`)
  if (senderSessionId) metaParts.push(`sender=${senderSessionId}`)
  metaParts.push(`原约 ${originalBytes} 字节`)
  const summaryPart = summary ? ` 摘要：${clipSingleLineSummary(summary, 240)}` : ''
  return {
    ...message,
    content: [
      {
        type: 'text',
        text: `[DSH 冷重放字节预算：已省略本条宿主上下文通知（${metaParts.join('，')}）。${summaryPart}]`,
      },
      ...nonTextBlocks,
    ],
  } as RequestMessage
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const chBytes = utf8Bytes(ch)
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    end += ch.length
  }
  return text.slice(0, end)
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  const chars = [...text]
  let bytes = 0
  let start = text.length
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!
    const chBytes = utf8Bytes(ch)
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    start -= ch.length
  }
  return text.slice(start)
}

/**
 * 对尾部尚未被主会话消费、但单条即超出剩余预算的 `subagent-settled` 做有界降级截断：
 * - 必保 DSH `SubagentSettledMessageSource` 的结构化契约字段（`summary` / `senderSessionId` / `stopReason`）；
 * - 若剩余预算允许，保留正文头尾窗口（60% 头 + 40% 尾）并显式标出省略字节数与可回查的子会话 ID。
 */
function truncateSubagentSettledForBudget(
  message: RequestMessage,
  currentSize: number,
  maxAllowedBytes: number,
): RequestMessage {
  const nonTextBlocks = message.content.filter((block) => block.type !== 'text')
  const rawText = message.content
    .filter((block): block is Extract<RequestMessage['content'][number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
  const summary = messageSourceField(message, 'summary')
  const senderSessionId = messageSourceField(message, 'senderSessionId')
  const stopReason = messageSourceField(message, 'stopReason')

  const metaParts = ['kind=subagent-settled']
  if (senderSessionId) metaParts.push(`sender=${senderSessionId}`)
  if (stopReason) metaParts.push(`stopReason=${stopReason}`)
  metaParts.push(`原约 ${currentSize} 字节`)
  const headerLines = [
    `[DSH 冷重放字节预算：本条最新子代理汇报超出单次输入上限，已保留摘要与头尾片段（${metaParts.join('，')}）。${
      senderSessionId ? `完整结果保存在子会话 ${senderSessionId}，可按需读取。` : ''
    }]`,
  ]
  if (summary) headerLines.push(`摘要：${clipSingleLineSummary(summary, 320)}`)
  const header = headerLines.join('\n')

  const buildCandidate = (bodyText: string): RequestMessage =>
    ({
      ...message,
      content: [{ type: 'text', text: bodyText }, ...nonTextBlocks],
    }) as RequestMessage

  const summaryOnly = buildCandidate(header)
  const summaryOnlySize = utf8Bytes(encodeMessage(summaryOnly))
  const availableForWindow = maxAllowedBytes - summaryOnlySize - 256
  if (availableForWindow < 512 || rawText.length === 0) {
    return summaryOnly
  }

  // encodeMessage 会对换行、引号等字符做 JSON 转义，按编码后实际字节最多收缩 3 次，避免误退回纯摘要。
  let windowBudget = availableForWindow
  for (let attempt = 0; attempt < 4 && windowBudget >= 512; attempt++) {
    const headBudget = Math.floor(windowBudget * 0.6)
    const tailBudget = windowBudget - headBudget
    const head = sliceUtf8Prefix(rawText, headBudget).trimEnd()
    const tail = sliceUtf8Suffix(rawText, tailBudget).trimStart()
    const omittedBytes = Math.max(0, utf8Bytes(rawText) - utf8Bytes(head) - utf8Bytes(tail))
    if (omittedBytes <= 0) return message
    const middleNotice = `\n\n[... 已按冷重放预算省略中段约 ${omittedBytes} 字节 ...]\n\n`
    const windowed = buildCandidate(`${header}\n\n${head}${middleNotice}${tail}`)
    const encodedSize = utf8Bytes(encodeMessage(windowed))
    if (encodedSize <= maxAllowedBytes) return windowed
    const overshoot = encodedSize - maxAllowedBytes
    windowBudget = Math.min(Math.floor(windowBudget * 0.8), windowBudget - overshoot - 128)
  }
  return summaryOnly
}

/**
 * 按剩余预算在多条 `subagent-settled` 汇报间公平分配窗口并做有界头尾截断。
 * 供冷重放（`fitMessagesToBudget`）与增量路径（`buildDeltaPrompt`）复用。
 */
function truncateSubagentSettledInPlace(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
  indices: readonly number[],
  total: number,
  budget: number,
): { total: number; truncatedCount: number } {
  if (total <= budget || indices.length === 0) return { total, truncatedCount: 0 }
  const subagentTotal = indices.reduce((sum, idx) => sum + (workingSizes[idx] ?? 0), 0)
  const nonSubagentBytes = total - subagentTotal
  const remainingForSubagents = Math.max(0, budget - nonSubagentBytes)
  const perItemCap = Math.floor(remainingForSubagents / indices.length)
  const sorted = [...indices].sort((a, b) => (workingSizes[a] ?? 0) - (workingSizes[b] ?? 0))
  let pool = remainingForSubagents
  let left = sorted.length
  let nextTotal = total
  let truncatedCount = 0
  for (const index of sorted) {
    const message = working[index]
    if (!message) {
      left -= 1
      continue
    }
    const currentSize = workingSizes[index] ?? 0
    const share = Math.max(perItemCap, Math.floor(pool / Math.max(1, left)))
    if (currentSize <= share) {
      pool = Math.max(0, pool - currentSize)
      left -= 1
      continue
    }
    const truncated = truncateSubagentSettledForBudget(message, currentSize, Math.max(0, share))
    const nextSize = utf8Bytes(encodeMessage(truncated))
    if (nextSize < currentSize) {
      nextTotal -= currentSize - nextSize
      working[index] = truncated
      workingSizes[index] = nextSize
      truncatedCount += 1
    }
    pool = Math.max(0, pool - (workingSizes[index] ?? 0))
    left -= 1
  }
  return { total: nextTotal, truncatedCount }
}

type AssistantElisionTarget = 'reasoning' | 'tool-args'

/**
 * 按单块级严格长度门控压缩助手消息内部细节（仅当替换后单块严格变短时才替换，绝不误抹短参数）：
 * - `reasoning`：压缩 `@deepseek-ai/dsh-llm` 的 `reasoning` 块；
 * - `tool-args`：压缩较长的 `tool-call.arguments`（如整段 `run_code` 源码），保留 `id`、`name` 与可见回复正文。
 */
function elideAssistantDetails(message: AssistantMessage, target: AssistantElisionTarget): AssistantMessage {
  let changed = false
  const content = message.content.map((block) => {
    if (target === 'reasoning' && block.type === 'reasoning' && block.text.length > 0) {
      const originalBytes = utf8Bytes(block.text)
      const replacement = `[较早推理已省略（原约 ${originalBytes} 字节）]`
      if (utf8Bytes(replacement) >= originalBytes) return block
      changed = true
      return { ...block, text: replacement }
    }
    if (target === 'tool-args' && block.type === 'tool-call' && block.arguments.length > 0) {
      const originalBytes = utf8Bytes(block.arguments)
      const replacement = JSON.stringify({
        _dshElided: `较早工具调用参数已省略（原约 ${originalBytes} 字节）`,
      })
      if (utf8Bytes(replacement) >= originalBytes) return block
      changed = true
      return { ...block, arguments: replacement }
    }
    return block
  })
  return changed ? { ...message, content } : message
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
  }
}

function droppedCheckpointsMarker(count: number, ids: readonly string[]): RequestMessage {
  const idHint =
    ids.length > 0 ? `（ID: ${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ` 等共 ${ids.length} 项` : ''}）` : ''
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[DSH 冷重放字节预算：已省略 ${count} 条较早的上下文压缩检查点${idHint}，仅保留较新的压缩摘要与当前对话。如需回溯更早细节，请按需检索会话记录。]`,
      },
    ],
  }
}

/**
 * 在字节预算内挑选要重放的消息：
 * 1. 零信息损失契约折叠：折叠被替代/重置的 `system-prompt` 段、被同源较晚消息覆盖的旧 `snapshot`/`catalog`、以及经典 `/compact` 检查点的 `<recent-messages>` 留尾；
 * 2. 省略「当前请求之前」的旧工具结果；仍超预算时剥离已 `retired` 的系统提示过渡通知，再渐进压缩 `system` 中的 PTC SDK / MCP 工具目录；
 * 3. 省略「当前请求之前」的普通历史消息（暂保留压缩检查点）并插入省略标记；
 * 4. 压缩当前轮较早工具结果、较早 assistant 的 `reasoning`/`tool-args` 与已消费通知（保留 `source.summary`），以及尾部非 `subagent-settled` 通知；
 * 5. 仍超预算时，按从旧到新渐进淘汰历史 `compact-checkpoint` / `spine-checkpoint` / `spine-fold`（优先保留最新 `spine-fold` 与最近检查点）并合并为单条带 `compactionId` 的占位；
 * 6. 若尾部存在未消费 `subagent-settled` 且上轮已结束（无后续工具结果），允许淘汰已结束的上轮消息；随后压缩 `lastAssistant` 的 `reasoning`/`tool-args`；
 * 7. 最后防线：若单条或多条未消费 `subagent-settled` 仍超预算，按剩余字节预算做保留 `summary`/`senderSessionId`/`stopReason` 与头尾窗口的有界截断。
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
  options?: { readonly oneShot?: boolean },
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

  const latest = resolveAnchorRequest(messages, options?.oneShot)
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
    const replaced = elidedToolMessage(message, workingSizes[index] ?? 0, options?.oneShot)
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

  const folded = foldSupersededSystemSections(working, workingSizes)
  if (folded.savedBytes > 0) {
    total -= folded.savedBytes
    report.foldedSystemSections = folded.foldedSections
    report.foldedSystemSavedBytes = folded.savedBytes
  }

  const foldedContext = foldSupersededContextMessages(working, workingSizes)
  if (foldedContext.savedBytes > 0) {
    total -= foldedContext.savedBytes
    report.foldedContextMessages = foldedContext.foldedMessages
    report.foldedContextSavedBytes = foldedContext.savedBytes
  }

  for (let i = 0; i < messages.length && total > budget; i++) {
    const message = working[i]
    if (!message) continue
    const replacement = omitCheckpointQuote(message)
    if (replacement === message) continue
    const size = utf8Bytes(encodeMessage(replacement))
    if (size >= (workingSizes[i] ?? 0)) continue
    total -= (workingSizes[i] ?? 0) - size
    working[i] = replacement
    workingSizes[i] = size
    report.omittedCheckpointQuotes = (report.omittedCheckpointQuotes ?? 0) + 1
  }
  for (let index = 0; index < latestIndex && total > budget; index += 1) elide(index)

  if (total > budget) {
    const retired = stripRetiredSystemNotices(working, workingSizes)
    if (retired.savedBytes > 0) {
      total -= retired.savedBytes
      report.foldedSystemSections = (report.foldedSystemSections ?? 0) + retired.strippedSections
      report.foldedSystemSavedBytes = (report.foldedSystemSavedBytes ?? 0) + retired.savedBytes
    }
  }

  // 先省略可再生的检查点留尾与旧工具结果，仍超预算再渐进压缩 system 中的 PTC/MCP 工具描述，避免无故剥光工具说明。
  if (total > budget) {
    const compacted = compactSystemMessagesInPlace(working, workingSizes, total, budget)
    if (compacted.mode) {
      total -= compacted.savedBytes
      report.compactedSystemMode = compacted.mode
      report.compactedSystemSavedBytes = compacted.savedBytes
    }
  }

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
  // 尾部尚未被主会话消费的 subagent-settled 优先于历史压缩检查点保留，先只省略其他尾部瞬态通知。
  for (let index = lastAssistant + 1; index < messages.length && total > budget; index += 1) {
    const message = working[index]
    if (message && isSubagentSettledMessage(message)) continue
    elideNotice(index)
  }

  // 先压缩最近一条助手的 reasoning（保住紧随最新工具结果的 tool-call 参数），仍超预算才压缩其长参数；
  // 优先保住历史压缩检查点，绝不为了保留内部推理而淘汰检查点。
  if (total > budget && lastAssistant > latestIndex) trimAssistant(lastAssistant, 'reasoning')
  if (total > budget && lastAssistant > latestIndex) trimAssistant(lastAssistant, 'tool-args')

  // 若历史普通消息、旧通知与助手内部细节均已裁完仍超预算，按从旧到新渐进淘汰历史压缩检查点（如 Strata 累计卡片），
  // 优先保留最新 spine-fold 与最近一张检查点；仅当仍超预算时才继续淘汰剩余检查点，彻底杜绝 path=full 死锁。
  let droppedCheckpoints = 0
  let firstDroppedCheckpointIndex = -1
  const droppedCheckpointIds: string[] = []
  if (total > budget) {
    const checkpointIndices: number[] = []
    let latestSpineFoldIndex = -1
    for (let index = 0; index < messages.length; index += 1) {
      if (index === latestIndex) continue
      const message = working[index]
      if (!message || !isCompactionCheckpointMessage(message)) continue
      checkpointIndices.push(index)
      if (message.source !== undefined && SPINE_FOLD_SOURCE_KINDS.has(message.source.kind)) latestSpineFoldIndex = index
    }
    const newestCheckpointIndex = checkpointIndices.at(-1) ?? -1
    const evictionOrder = [
      ...checkpointIndices.filter((idx) => idx !== latestSpineFoldIndex && idx !== newestCheckpointIndex),
      ...(latestSpineFoldIndex >= 0 && latestSpineFoldIndex !== newestCheckpointIndex ? [latestSpineFoldIndex] : []),
      ...(newestCheckpointIndex >= 0 ? [newestCheckpointIndex] : []),
    ]
    const cpMarkerEstimate = utf8Bytes(encodeMessage(droppedCheckpointsMarker(999, ['cp_0000000000000000'])))
    for (const index of evictionOrder) {
      if (total + (droppedCheckpoints > 0 ? cpMarkerEstimate : 0) <= budget) break
      const message = working[index]
      if (!message) continue
      // 保留最后一张较小的检查点作为会话锚点（仅当最后一张自身 > 4 KiB 仍超预算时才淘汰，防止单张巨型卡片锁死）。
      const remainingCheckpoints = checkpointIndices.length - droppedCheckpoints
      if (remainingCheckpoints <= 1 && (workingSizes[index] ?? 0) <= 4096) break
      const id = messageSourceField(message, 'compactionId')
      if (id) droppedCheckpointIds.push(id)
      if (firstDroppedCheckpointIndex < 0 || index < firstDroppedCheckpointIndex) {
        firstDroppedCheckpointIndex = index
      }
      total -= workingSizes[index] ?? 0
      working[index] = undefined
      workingSizes[index] = 0
      droppedCheckpoints += 1
    }
    if (droppedCheckpoints > 0) {
      total += utf8Bytes(encodeMessage(droppedCheckpointsMarker(droppedCheckpoints, droppedCheckpointIds)))
    }
  }

  // 当尾部存在新到的 subagent-settled 驱动新轮次且无未消费工具结果时，若仍超预算，淘汰已结束的上轮消息（含旧 assistant）。
  const trailingSubagentIndices: number[] = []
  let hasTrailingToolResult = false
  for (let index = lastAssistant + 1; index < messages.length; index += 1) {
    const message = working[index]
    if (!message) continue
    if (message.role === 'tool') hasTrailingToolResult = true
    if (isSubagentSettledMessage(message)) trailingSubagentIndices.push(index)
  }
  if (total > budget && trailingSubagentIndices.length > 0 && !hasTrailingToolResult && lastAssistant > latestIndex) {
    for (let index = latestIndex; index <= lastAssistant && total > budget; index += 1) {
      const message = working[index]
      if (!message || message.role === 'system') continue
      total -= workingSizes[index] ?? 0
      working[index] = undefined
      workingSizes[index] = 0
      if (dropped === 0) total += markerBytes
      dropped += 1
    }
  }

  // 最后防线：若单条或多条未消费的 subagent-settled 仍超剩余预算，按有界窗口保留 summary 与头尾片段。
  if (total > budget && trailingSubagentIndices.length > 0) {
    const truncated = truncateSubagentSettledInPlace(working, workingSizes, trailingSubagentIndices, total, budget)
    total = truncated.total
    if (truncated.truncatedCount > 0) report.truncatedSubagentNotices = truncated.truncatedCount
  }

  const result: RequestMessage[] = []
  let markerInserted = false
  let cpMarkerInserted = false
  for (let i = 0; i < working.length; i++) {
    const message = working[i]
    if (message === undefined) {
      if (!cpMarkerInserted && droppedCheckpoints > 0 && i === firstDroppedCheckpointIndex) {
        result.push(droppedCheckpointsMarker(droppedCheckpoints, droppedCheckpointIds))
        cpMarkerInserted = true
        continue
      }
      if (!markerInserted && dropped > 0) {
        result.push(droppedMarker(dropped))
        markerInserted = true
      }
      continue
    }
    result.push(message)
  }
  if (!cpMarkerInserted && droppedCheckpoints > 0) {
    result.unshift(droppedCheckpointsMarker(droppedCheckpoints, droppedCheckpointIds))
  }
  report.droppedMessages = dropped
  if (droppedCheckpoints > 0) report.droppedCheckpoints = droppedCheckpoints
  report.finalBytes = total
  return { messages: result, report }
}

export async function buildFullPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const content = buildHeaderBlocks(system, tools, options)
  if (hasPriorConversation(messages)) {
    content.push(textBlock(`${HISTORY_OPEN}${HISTORY_NOTICE_TEXT}${HISTORY_CLOSE}`))
  }
  const current = currentRequestBlock(messages, { oneShot: options.oneShot })
  const fixedBytes = promptTextBytes(current ? [...content, current] : content)
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const deduped = dedupeCurrentRequestForBudget(messages, current !== undefined, fixedBytes, budget, options.oneShot)
  const fitted = fitMessagesToBudget(deduped.messages, fixedBytes, budget, { oneShot: options.oneShot })
  await appendMessageContent(content, fitted.messages, options)
  if (current) content.push(current)
  const report: FullPromptBudgetReport = {
    ...fitted.report,
    finalBytes: promptTextBytes(content),
    originalBytes: deduped.originalBytes,
    ...(deduped.savedBytes > 0 ? { dedupedCurrentRequestSavedBytes: deduped.savedBytes } : {}),
  }
  if (
    report.foldedSystemSections !== undefined ||
    report.foldedContextMessages !== undefined ||
    report.omittedCheckpointQuotes !== undefined ||
    report.droppedCheckpoints !== undefined ||
    report.truncatedSubagentNotices !== undefined ||
    report.elidedToolResults > 0 ||
    report.elidedAssistantMessages > 0 ||
    report.droppedMessages > 0 ||
    report.droppedNotices > 0 ||
    report.dedupedCurrentRequestSavedBytes !== undefined ||
    report.compactedSystemMode !== undefined
  ) {
    options.onBudget?.(report)
  }
  return content
}

export interface DeltaPromptOptions extends ImageContentOptions {
  readonly byteBudget?: number
  readonly onBudget?: (report: FullPromptBudgetReport) => void
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: DeltaPromptOptions,
): Promise<ContentBlock[]> {
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = sizes.reduce((sum, size) => sum + size, 0)
  let selected: readonly RequestMessage[] = messages
  let report: FullPromptBudgetReport | undefined

  if (Number.isFinite(budget) && originalBytes > budget) {
    const working: (RequestMessage | undefined)[] = [...messages]
    const workingSizes = [...sizes]
    let total = originalBytes
    const folded = foldSupersededSystemSections(working, workingSizes)
    total -= folded.savedBytes
    const foldedContext = foldSupersededContextMessages(working, workingSizes)
    total -= foldedContext.savedBytes
    const retired =
      total > budget ? stripRetiredSystemNotices(working, workingSizes) : { strippedSections: 0, savedBytes: 0 }
    total -= retired.savedBytes
    const compacted =
      total > budget ? compactSystemMessagesInPlace(working, workingSizes, total, budget) : { savedBytes: 0 }
    total -= compacted.savedBytes
    const deltaSubagentIndices: number[] = []
    if (total > budget) {
      for (let i = 0; i < working.length; i++) {
        const message = working[i]
        if (message && isSubagentSettledMessage(message)) deltaSubagentIndices.push(i)
      }
    }
    const truncatedSubagents = truncateSubagentSettledInPlace(
      working,
      workingSizes,
      deltaSubagentIndices,
      total,
      budget,
    )
    total = truncatedSubagents.total
    const totalFoldedSections = folded.foldedSections + retired.strippedSections
    const totalFoldedSaved = folded.savedBytes + retired.savedBytes
    if (
      totalFoldedSaved > 0 ||
      foldedContext.savedBytes > 0 ||
      compacted.mode !== undefined ||
      truncatedSubagents.truncatedCount > 0
    ) {
      selected = working.filter((message): message is RequestMessage => message !== undefined)
      report = {
        originalBytes,
        finalBytes: total,
        elidedToolResults: 0,
        elidedAssistantMessages: 0,
        droppedMessages: 0,
        droppedNotices: 0,
        ...(totalFoldedSaved > 0
          ? { foldedSystemSections: totalFoldedSections, foldedSystemSavedBytes: totalFoldedSaved }
          : {}),
        ...(foldedContext.savedBytes > 0
          ? {
              foldedContextMessages: foldedContext.foldedMessages,
              foldedContextSavedBytes: foldedContext.savedBytes,
            }
          : {}),
        ...(compacted.mode
          ? { compactedSystemMode: compacted.mode, compactedSystemSavedBytes: compacted.savedBytes }
          : {}),
        ...(truncatedSubagents.truncatedCount > 0
          ? { truncatedSubagentNotices: truncatedSubagents.truncatedCount }
          : {}),
      }
    }
  }

  const content: ContentBlock[] = []
  await appendMessageContent(content, selected, options)
  if (report) {
    report.finalBytes = promptTextBytes(content)
    options.onBudget?.(report)
  }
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
  /** 已由会话协调器核验，且没有原生 messageId 精确截断时才附带范围提示。 */
  truncatedPrefix: boolean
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

  if (options.truncatedPrefix) {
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
