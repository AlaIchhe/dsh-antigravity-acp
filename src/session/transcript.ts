/**
 * DSH 会话冷重放、增量 prompt、压缩分支 prompt 拼装与用户请求归属判定。
 * 消息编码、图像读取与工具回包渲染已拆分至 `./prompt-blocks.ts` 并在此统一重导出。
 */
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { AssistantMessage, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { type ExposedToolsPlan, renderToolSignatures } from '../bridge/tool-args.js'
import { appendMessageContent, encodeMessage, type ImageContentOptions, textBlock, utf8Bytes } from './prompt-blocks.js'
import { formatPromptSpillInstruction, type PromptSpillWriter } from './prompt-spill.js'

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
export {
  createTempPromptSpillWriter,
  detectPromptReadToolHint,
  formatPromptSpillInstruction,
  type PromptReadToolHint,
  type PromptSpillEntry,
  type PromptSpillKind,
  type PromptSpillWriter,
  sweepExpiredPromptSpills,
  type TempPromptSpillWriterOptions,
} from './prompt-spill.js'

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
  options: FullPromptOptions,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  blocks.push(textBlock(`${POLICY_OPEN}${buildToolPolicyText(options)}${POLICY_CLOSE}`))
  const signatures = renderToolSignatures(tools, options.toolPlan)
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

/** 正常长度的单条用户消息优先内联直达；仅当单条消息自身超过该上限且整包超预算时外置到临时文件。 */
const MAX_INLINE_USER_MESSAGE_BYTES = 64_000
/** 超长用户消息外置到临时文件时，在内联正文中保留的开头预览字节上限。 */
const USER_SPILL_PREVIEW_BYTES = 4_096
/** MCP On-demand 目录 `summary` 档的单条描述字符上限与 UTF-8 字节上限。 */
const MCP_CATALOG_SUMMARY_MAX_CHARS = 48
const MCP_CATALOG_SUMMARY_MAX_BYTES = 64
/** 系统提示词段落溢出外置/兜底截断时，至少保留的可读最小长度（防止过短块越截越大）。 */
const MIN_SYSTEM_BLOCK_KEEP_BYTES = 256

const SDK_JSDOC_LINE_RE = /^([ \t]*)\/\*\*([\s\S]*?)\*\/[ \t]*\r?\n?/gm
const STANDALONE_FENCE_CLOSE_RE = /^```[ \t]*$/m
const PTC_TOOL_HEADING_RE = /^Available `run_code` tool `[^\n]+`:[ \t]*$/gm
const MCP_ONDEMAND_HEADING_MARKER = '### On-demand tools from MCP server '
const MCP_ONDEMAND_HEADING_LINE_RE = /^### On-demand tools from MCP server [^\n]+$/
const MARKDOWN_HEADING_LINE_RE = /^#{1,6}\s/
const MCP_ONDEMAND_ITEM_LINE_RE = /^- ([A-Za-z0-9_./@-]+)(?::\s*(.*))?$/

function adjustSurrogateBoundary(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(end, text.length))
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) return end - 1
  return end
}

/**
 * 在不破坏 UTF-16 代理对的前提下，截取不超过 `maxBytes` UTF-8 字节与 `maxChars` 字符的前缀。
 * 可选 `preferLineBoundary`：当截断点前 25% 范围内存在换行符时优先回退到行尾。
 */
function sliceUtf8Prefix(
  text: string,
  maxBytes: number,
  options?: { maxChars?: number; preferLineBoundary?: boolean },
): string {
  const maxChars = options?.maxChars ?? Number.POSITIVE_INFINITY
  if (maxBytes <= 0 || maxChars <= 0 || text.length === 0) return ''
  if (text.length <= maxChars && utf8Bytes(text) <= maxBytes) return text
  let low = 0
  let high = Math.min(text.length, Number.isFinite(maxChars) ? Math.floor(maxChars) : text.length)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const safeMid = adjustSurrogateBoundary(text, mid)
    if (safeMid === low) {
      // 下一个字符是代理对，检查包含完整代理对的 mid + 1 是否超限
      const pairEnd = Math.min(text.length, low + 2)
      if (pairEnd <= high && utf8Bytes(text.slice(0, pairEnd)) <= maxBytes) {
        low = pairEnd
      }
      break
    }
    if (utf8Bytes(text.slice(0, safeMid)) <= maxBytes) {
      low = safeMid
    } else {
      high = safeMid - 1
    }
  }
  let end = adjustSurrogateBoundary(text, low)
  if (options?.preferLineBoundary && end > 0 && end < text.length) {
    const minLinePos = Math.floor(end * 0.75)
    const lastNl = text.lastIndexOf('\n', end - 1)
    if (lastNl >= minLinePos) {
      end = lastNl + 1
    }
  }
  return text.slice(0, end)
}

function clipSingleLineSummary(raw: string, maxChars = 100, maxBytes?: number): string {
  const clean = raw
    .replace(/^\s*\*\s?/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const overChars = clean.length > maxChars
  const overBytes = maxBytes !== undefined && utf8Bytes(clean) > maxBytes
  if (!overChars && !overBytes) return clean
  const ellipsisBytes = utf8Bytes('…')
  const prefix =
    maxBytes !== undefined
      ? sliceUtf8Prefix(clean, Math.max(0, maxBytes - ellipsisBytes), { maxChars: Math.max(0, maxChars - 1) })
      : clean.slice(0, adjustSurrogateBoundary(clean, Math.max(0, maxChars - 1)))
  const trimmed = prefix.trimEnd()
  return trimmed ? `${trimmed}…` : ''
}

/** 在 `fromIndex` 之后查找首个独占一行的关闭围栏（` ``` `），避免误中注释内嵌反引号。 */
function findStandaloneClosingFence(text: string, fromIndex: number): number {
  const slice = text.slice(fromIndex)
  const match = STANDALONE_FENCE_CLOSE_RE.exec(slice)
  return match ? fromIndex + match.index : text.length
}

/**
 * 对 TypeScript 签名代码块做字符串字面量安全的空白折叠：
 * 仅压缩单引号/双引号/模板字面量之外的换行与多余缩进空白，完整保留全部标识符、类型与字面量值。
 */
function minifyTypeScriptSignature(code: string): string {
  let out = ''
  let quote: '' | "'" | '"' | '`' = ''
  let escaped = false
  let pendingSpace = false
  const NO_SPACE_AFTER = new Set(['{', '(', '[', ';', ',', ':'])
  const NO_SPACE_BEFORE = new Set(['}', ')', ']', ';', ','])
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!
    if (quote !== '') {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (pendingSpace && out.length > 0 && !NO_SPACE_AFTER.has(out[out.length - 1]!)) {
        out += ' '
      }
      pendingSpace = false
      quote = ch
      out += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (out.length > 0) pendingSpace = true
      continue
    }
    if (pendingSpace) {
      const prev = out[out.length - 1]!
      if (!NO_SPACE_AFTER.has(prev) && !NO_SPACE_BEFORE.has(ch)) {
        out += ' '
      }
      pendingSpace = false
    }
    out += ch
  }
  return out.length > 0 ? `${out}\n` : ''
}

/**
 * 压缩 DSH PTC 模式逐工具渲染的 `Available \`run_code\` tool \`<name>\`:` 分节：
 * - `summary`：保留标题行、工具描述的单行摘要（≤100 字符）与完整 TS 签名，移除代码块内全部独立行 JSDoc；
 * - `strip`：移除标题与代码块之间的描述段以及代码块内全部独立行 JSDoc，完整保留标题与 TS 签名；
 * - `minify`：在 `strip` 基础上折叠 TS 代码块内的换行与缩进空白（保护字面量不变）。
 */
function compactPtcToolSections(text: string, mode: 'summary' | 'strip' | 'minify'): string {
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

    const withoutJsdoc = codeBody.replace(SDK_JSDOC_LINE_RE, '')
    const compactedCode = mode === 'minify' ? minifyTypeScriptSignature(withoutJsdoc) : withoutJsdoc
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

/**
 * 压缩 DSH `@deepseek-ai/dsh-mcp-client` 渲染的 `### On-demand tools from MCP server <name>` 目录节：
 * - `summary`：保留标题、加载器说明与全部精确工具名，将每条工具描述收紧至 ≤48 字符 / ≤64 UTF-8 字节；
 * - `strip`：保留标题、加载器说明与全部精确工具名（紧凑列表），省去冗长描述，工具仍可按原名调用 `load_tools`。
 */
function compactMcpOnDemandSections(text: string, mode: 'summary' | 'strip'): string {
  if (!text.includes(MCP_ONDEMAND_HEADING_MARKER)) return text
  const srcLines = text.split(/\r?\n/)
  const out: string[] = []
  let inCatalog = false
  let changed = false
  let strippedNames: string[] = []

  const flushStripped = (): void => {
    if (strippedNames.length === 0) return
    out.push(`[Tool descriptions omitted for prompt budget; load by exact name: ${strippedNames.join(', ')}]`)
    strippedNames = []
  }

  for (const line of srcLines) {
    if (MCP_ONDEMAND_HEADING_LINE_RE.test(line)) {
      flushStripped()
      inCatalog = true
      out.push(line)
      continue
    }
    if (inCatalog && MARKDOWN_HEADING_LINE_RE.test(line)) {
      flushStripped()
      inCatalog = false
      out.push(line)
      continue
    }
    if (inCatalog) {
      const item = MCP_ONDEMAND_ITEM_LINE_RE.exec(line)
      if (item) {
        const toolName = item[1]!
        const desc = (item[2] ?? '').trim()
        if (mode === 'summary') {
          const shortDesc = clipSingleLineSummary(desc, MCP_CATALOG_SUMMARY_MAX_CHARS, MCP_CATALOG_SUMMARY_MAX_BYTES)
          const nextLine = shortDesc ? `- ${toolName}: ${shortDesc}` : `- ${toolName}`
          if (nextLine !== line) changed = true
          out.push(nextLine)
        } else {
          changed = true
          strippedNames.push(toolName)
        }
        continue
      }
      if (line.trim().length > 0) {
        flushStripped()
      }
      if (strippedNames.length === 0) out.push(line)
      continue
    }
    out.push(line)
  }
  flushStripped()
  return changed ? out.join('\n') : text
}

export type SystemBudgetCompactionMode = 'summary' | 'strip' | 'minify'

interface SystemBudgetCompactionResult {
  readonly messages: readonly RequestMessage[]
  readonly originalBytes: number
  readonly mode?: SystemBudgetCompactionMode
  readonly savedBytes: number
}

/**
 * 当首条或冷重放消息总量超出 `budget` 时，渐进压缩 `role === 'system'` 中的 PTC SDK 声明与 MCP On-demand 工具目录：
 * 1. `summary`：PTC 单行摘要 + 去 JSDoc，MCP On-demand 描述收紧至 ≤48 字 / ≤64B；
 * 2. `strip`：PTC 剥离描述与 JSDoc，MCP On-demand 折叠为精确工具名清单；
 * 3. `minify`：在 `strip` 基础上折叠 PTC TS 签名代码块内的换行与缩进空白。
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
        const mcpMode = mode === 'summary' ? 'summary' : 'strip'
        const compacted = compactMcpOnDemandSections(compactPtcToolSections(block.text, mode), mcpMode)
        if (compacted !== block.text) {
          changed = true
          return { ...block, text: compacted }
        }
        return block
      })
      return changed ? ({ ...message, content } as RequestMessage) : message
    })
  let bestMessages: readonly RequestMessage[] = messages
  let bestBytes = originalBytes
  let bestMode: SystemBudgetCompactionMode | undefined
  for (const mode of ['summary', 'strip', 'minify'] as const) {
    const candidate = applyMode(mode)
    const candidateBytes = totalBytes(candidate)
    if (candidateBytes < bestBytes) {
      bestMessages = candidate
      bestBytes = candidateBytes
      bestMode = mode
    }
    if (bestBytes <= budget) break
  }
  const savedBytes = Math.max(0, originalBytes - bestBytes)
  if (bestMode && savedBytes > 0) {
    return { messages: bestMessages, originalBytes, mode: bestMode, savedBytes }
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
  /** 若触发了 system（PTC SDK / MCP On-demand 目录）渐进压缩，记录最终档位。 */
  compactedSystemMode?: SystemBudgetCompactionMode
  /** 通过 system 渐进压缩节省的 UTF-8 字节数。 */
  compactedSystemSavedBytes?: number
  /** 极端超限时外置到临时文件的系统提示词段落数。 */
  spilledSystemBlocks?: number
  /** 系统提示词外置到临时文件节省的 UTF-8 字节数。 */
  spilledSystemSavedBytes?: number
  /** 系统提示词外置落盘的临时文件路径列表。 */
  spilledSystemPaths?: readonly string[]
  /** 因单条正文过长而外置到临时文件的用户消息数。 */
  spilledUserMessages?: number
  /** 超长用户消息外置到临时文件节省的 UTF-8 字节数。 */
  spilledUserSavedBytes?: number
  /** 超长用户消息外置落盘的临时文件路径列表。 */
  spilledUserPaths?: readonly string[]
  /** 无可用只读文件工具时，触发兜底截断的系统提示词段落数。 */
  truncatedSystemBlocks?: number
  /** 兜底截断系统提示词节省的 UTF-8 字节数。 */
  truncatedSystemSavedBytes?: number
  /** 无可用只读文件工具时，单条超长用户消息触发兜底截断节省的 UTF-8 字节数。 */
  truncatedUserSavedBytes?: number
}

export interface FullPromptOptions extends ImageContentOptions {
  toolPlan?: ExposedToolsPlan
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  /** 是否已开启 `agy` 原生 Nano Banana（`generate_image`）生图能力。 */
  enableNativeImageGeneration?: boolean
  /** 超限系统指令或超长用户消息的私有临时文件外置写入器；未提供或无读工具时优雅回退。 */
  promptSpill?: PromptSpillWriter
  onBudget?: (report: FullPromptBudgetReport) => void
}

export interface DeltaPromptBudgetReport {
  /** 处理前增量文本总字节数。 */
  originalBytes: number
  /** 处理后增量文本总字节数。 */
  finalBytes: number
  /** 外置到临时文件的超长消息条数。 */
  spilledMessages: number
  /** 外置节省的 UTF-8 字节数。 */
  spilledSavedBytes: number
  /** 外置生成的临时文件路径列表。 */
  spilledPaths: readonly string[]
  /** 无可用只读工具时兜底截断的消息条数。 */
  truncatedMessages: number
  /** 兜底截断节省的 UTF-8 字节数。 */
  truncatedSavedBytes: number
}

export interface DeltaPromptOptions extends ImageContentOptions {
  /** 增量单次发送字节预算；未传入或 `Infinity` 时不做额外裁剪。 */
  byteBudget?: number
  /** 超长增量消息的私有临时文件外置写入器。 */
  promptSpill?: PromptSpillWriter
  onBudget?: (report: DeltaPromptBudgetReport) => void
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

function canSpillToTempFile(writer: PromptSpillWriter | undefined): writer is PromptSpillWriter {
  return writer !== undefined && writer.readToolHint !== 'none'
}

function extractPlainTextBody(message: RequestMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n')
}

function replaceMessageTextContent(message: RequestMessage, text: string): RequestMessage {
  const nonTextBlocks = message.content.filter((block) => block.type !== 'text')
  return { ...message, content: [{ type: 'text', text }, ...nonTextBlocks] } as RequestMessage
}

function buildCurrentRequestBlockFromMessage(message: RequestMessage): ContentBlock {
  const parts: string[] = []
  for (const block of message.content) {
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

interface UserOverflowResult {
  readonly messages: readonly RequestMessage[]
  readonly current: ContentBlock | undefined
  readonly fixedBytes: number
  readonly spilledMessages: number
  readonly savedBytes: number
  readonly paths: readonly string[]
}

/**
 * 仅当整包超预算且单条最新用户消息正文自身超过内联上限时，将其完整正文外置到私有临时文件，
 * 内联保留开头预览与读取指引，避免巨型单条用户输入挤爆 `agy acp` 单次 `USER_INPUT` 上限。
 * 普通长度用户消息永远完整内联直达，享有最高预算优先级。
 */
async function spillOversizedCurrentUserForBudget(
  originalMessages: readonly RequestMessage[],
  workingMessages: readonly RequestMessage[],
  current: ContentBlock | undefined,
  headerBytes: number,
  fixedBytes: number,
  budget: number,
  promptSpill: PromptSpillWriter | undefined,
  wasDeduped: boolean,
): Promise<UserOverflowResult> {
  const noChange: UserOverflowResult = {
    messages: workingMessages,
    current,
    fixedBytes,
    spilledMessages: 0,
    savedBytes: 0,
    paths: [],
  }
  if (!Number.isFinite(budget) || !canSpillToTempFile(promptSpill)) return noChange
  const currentTotal = fixedBytes + workingMessages.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  if (currentTotal <= budget) return noChange

  const latest = latestUserRequest(originalMessages)
  const latestIndex = latest ? originalMessages.lastIndexOf(latest) : -1
  if (!latest || latestIndex < 0) return noChange

  const fullText = extractPlainTextBody(latest)
  const fullTextBytes = utf8Bytes(fullText)
  const userInlineCap = Math.min(
    MAX_INLINE_USER_MESSAGE_BYTES,
    Math.max(8_000, Math.floor(Math.max(0, budget - headerBytes) * 0.5)),
  )
  if (fullTextBytes <= userInlineCap) return noChange

  const entry = await promptSpill.write({ kind: 'user', content: fullText })
  const previewBudget = Math.min(USER_SPILL_PREVIEW_BYTES, Math.max(0, userInlineCap - 512))
  const preview = sliceUtf8Prefix(fullText, previewBudget, { preferLineBoundary: true }).trimEnd()
  const instruction = formatPromptSpillInstruction({
    kind: 'user',
    entry,
    readToolHint: promptSpill.readToolHint,
    hasInlinePrefix: preview.length > 0,
  })
  const compactText = preview.length > 0 ? `${preview}\n\n${instruction}` : instruction
  const compactUserMsg = replaceMessageTextContent(latest, compactText)
  const nextCurrent = current ? buildCurrentRequestBlockFromMessage(compactUserMsg) : undefined
  const nextFixedBytes = headerBytes + (nextCurrent && nextCurrent.type === 'text' ? utf8Bytes(nextCurrent.text) : 0)
  const nextMessages = [...workingMessages]
  if (!wasDeduped && latestIndex < nextMessages.length) {
    nextMessages[latestIndex] = compactUserMsg
  }
  const nextTotal = nextFixedBytes + nextMessages.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  const savedBytes = Math.max(0, currentTotal - nextTotal)
  if (savedBytes === 0) return noChange
  return {
    messages: nextMessages,
    current: nextCurrent,
    fixedBytes: nextFixedBytes,
    spilledMessages: 1,
    savedBytes,
    paths: [entry.path],
  }
}

interface SystemOverflowResult {
  readonly messages: readonly RequestMessage[]
  readonly finalBytes: number
  readonly spilledBlocks: number
  readonly spilledSavedBytes: number
  readonly spilledPaths: readonly string[]
  readonly truncatedBlocks: number
  readonly truncatedSavedBytes: number
}

/**
 * 最后一道防线：仅当渐进压缩与历史裁剪全部完成后总量仍超 `budget` 时触发。
 * 优先从最大的 `role === "system"` 文本块尾部外置到私有临时文件并附加读取指引
 * （若会话无可用只读工具则退回带显式字节数的尾部安全截断），保证末尾用户请求完整送达。
 */
async function overflowSystemForBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
  promptSpill: PromptSpillWriter | undefined,
): Promise<SystemOverflowResult> {
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  let total = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  if (!Number.isFinite(budget) || total <= budget) {
    return {
      messages,
      finalBytes: total,
      spilledBlocks: 0,
      spilledSavedBytes: 0,
      spilledPaths: [],
      truncatedBlocks: 0,
      truncatedSavedBytes: 0,
    }
  }

  interface CandidateBlock {
    readonly msgIndex: number
    readonly blockIndex: number
    readonly bytes: number
  }
  const candidates: CandidateBlock[] = []
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex]
    if (message?.role !== 'system') continue
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex]
      if (block?.type !== 'text') continue
      const bytes = utf8Bytes(block.text)
      if (bytes > MIN_SYSTEM_BLOCK_KEEP_BYTES) {
        candidates.push({ msgIndex, blockIndex, bytes })
      }
    }
  }
  candidates.sort((a, b) => b.bytes - a.bytes)

  const working = [...messages]
  const workingSizes = [...sizes]
  const canSpill = canSpillToTempFile(promptSpill)
  let spilledBlocks = 0
  let spilledSavedBytes = 0
  const spilledPaths: string[] = []
  let truncatedBlocks = 0
  let truncatedSavedBytes = 0

  for (const candidate of candidates) {
    if (total <= budget) break
    const message = working[candidate.msgIndex]
    if (!message) continue
    const block = message.content[candidate.blockIndex]
    if (block?.type !== 'text') continue
    const blockText = block.text
    const blockBytes = utf8Bytes(blockText)
    const excess = total - budget
    const noticeReserve = canSpill ? 560 : 200
    const targetKeepBytes = blockBytes - excess - noticeReserve
    const prefix =
      targetKeepBytes >= MIN_SYSTEM_BLOCK_KEEP_BYTES
        ? sliceUtf8Prefix(blockText, targetKeepBytes, { preferLineBoundary: true })
        : ''
    const tailContent = prefix.length > 0 ? blockText.slice(prefix.length) : blockText
    if (tailContent.length === 0) continue

    let replacement: string
    let spillPath: string | undefined
    if (canSpill) {
      const entry = await promptSpill.write({ kind: 'system', content: tailContent })
      spillPath = entry.path
      const instruction = formatPromptSpillInstruction({
        kind: 'system',
        entry,
        readToolHint: promptSpill.readToolHint,
        hasInlinePrefix: prefix.length > 0,
      })
      replacement = prefix.length > 0 ? `${prefix.trimEnd()}\n\n${instruction}` : instruction
    } else {
      const droppedBytes = utf8Bytes(tailContent)
      const notice = `[DSH 字节预算兜底：已截断本系统提示词段落末尾约 ${droppedBytes} 字节，以确保当前用户请求完整送达。]`
      replacement = prefix.length > 0 ? `${prefix.trimEnd()}\n\n${notice}` : notice
    }

    const nextContent = message.content.map((item, idx) =>
      idx === candidate.blockIndex && item.type === 'text' ? { ...item, text: replacement } : item,
    )
    const nextMessage = { ...message, content: nextContent } as RequestMessage
    const prevSize = workingSizes[candidate.msgIndex] ?? 0
    const nextSize = utf8Bytes(encodeMessage(nextMessage))
    if (nextSize >= prevSize) continue
    const saved = prevSize - nextSize
    working[candidate.msgIndex] = nextMessage
    workingSizes[candidate.msgIndex] = nextSize
    total -= saved
    if (spillPath !== undefined) {
      spilledBlocks += 1
      spilledSavedBytes += saved
      spilledPaths.push(spillPath)
    } else {
      truncatedBlocks += 1
      truncatedSavedBytes += saved
    }
  }

  return {
    messages: working,
    finalBytes: total,
    spilledBlocks,
    spilledSavedBytes,
    spilledPaths,
    truncatedBlocks,
    truncatedSavedBytes,
  }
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
  const headerBytes = content.reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  const initialCurrent = currentRequestBlock(messages)
  const initialFixedBytes =
    headerBytes + (initialCurrent && initialCurrent.type === 'text' ? utf8Bytes(initialCurrent.text) : 0)
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const deduped = dedupeCurrentRequestForBudget(messages, initialCurrent !== undefined, initialFixedBytes, budget)
  const userOverflow = await spillOversizedCurrentUserForBudget(
    messages,
    deduped.messages,
    initialCurrent,
    headerBytes,
    initialFixedBytes,
    budget,
    options.promptSpill,
    deduped.savedBytes > 0,
  )
  let current = userOverflow.current
  const fixedBytes = userOverflow.fixedBytes
  const prepared = compactSystemMessagesForBudget(userOverflow.messages, fixedBytes, budget)
  const fitted = fitMessagesToBudget(prepared.messages, fixedBytes, budget)
  const systemOverflow = await overflowSystemForBudget(fitted.messages, fixedBytes, budget, options.promptSpill)
  let finalMessages = systemOverflow.messages
  let finalBytes = systemOverflow.finalBytes
  let truncatedUserSavedBytes = 0
  // 无只读工具时（例如纯 chat 预设），若单条超长用户消息在压缩并截断全部系统块后仍超预算，作最终安全尾部截断兜底。
  if (Number.isFinite(budget) && finalBytes > budget && !canSpillToTempFile(options.promptSpill)) {
    const latestOrig = latestUserRequest(messages)
    if (latestOrig) {
      const fullUserText = extractPlainTextBody(latestOrig)
      const fullUserBytes = utf8Bytes(fullUserText)
      const excess = finalBytes - budget
      const keepCap = Math.max(0, fullUserBytes - excess - 240)
      if (fullUserBytes > keepCap) {
        const preview = sliceUtf8Prefix(fullUserText, keepCap, { preferLineBoundary: true }).trimEnd()
        const droppedBytes = Math.max(0, fullUserBytes - utf8Bytes(preview))
        const notice = `[DSH 字节预算兜底：本条用户消息正文过长，已截断末尾约 ${droppedBytes} 字节以避免触发 agy 静默截断。]`
        const compactText = preview.length > 0 ? `${preview}\n\n${notice}` : notice
        const compactMsg = replaceMessageTextContent(latestOrig, compactText)
        const nextCurrent = current ? buildCurrentRequestBlockFromMessage(compactMsg) : undefined
        const nextCurrentBytes = nextCurrent && nextCurrent.type === 'text' ? utf8Bytes(nextCurrent.text) : 0
        const prevCurrentBytes = current && current.type === 'text' ? utf8Bytes(current.text) : 0
        let nextMessages = finalMessages
        if (deduped.savedBytes === 0) {
          const latestInFinal = latestUserRequest(finalMessages)
          const idx = latestInFinal ? finalMessages.lastIndexOf(latestInFinal) : -1
          if (idx >= 0) {
            nextMessages = finalMessages.map((m, i) => (i === idx ? compactMsg : m))
          }
        }
        const nextMsgBytes = nextMessages.reduce((sum, m) => sum + utf8Bytes(encodeMessage(m)), 0)
        const prevMsgBytes = finalMessages.reduce((sum, m) => sum + utf8Bytes(encodeMessage(m)), 0)
        const saved = prevCurrentBytes - nextCurrentBytes + (prevMsgBytes - nextMsgBytes)
        if (saved > 0) {
          current = nextCurrent
          finalMessages = nextMessages
          finalBytes -= saved
          truncatedUserSavedBytes = saved
        }
      }
    }
  }
  const report: FullPromptBudgetReport = {
    ...fitted.report,
    originalBytes: deduped.originalBytes,
    finalBytes,
    ...(deduped.savedBytes > 0 ? { dedupedCurrentRequestSavedBytes: deduped.savedBytes } : {}),
    ...(prepared.mode ? { compactedSystemMode: prepared.mode, compactedSystemSavedBytes: prepared.savedBytes } : {}),
    ...(systemOverflow.spilledBlocks > 0
      ? {
          spilledSystemBlocks: systemOverflow.spilledBlocks,
          spilledSystemSavedBytes: systemOverflow.spilledSavedBytes,
          spilledSystemPaths: systemOverflow.spilledPaths,
        }
      : {}),
    ...(userOverflow.spilledMessages > 0
      ? {
          spilledUserMessages: userOverflow.spilledMessages,
          spilledUserSavedBytes: userOverflow.savedBytes,
          spilledUserPaths: userOverflow.paths,
        }
      : {}),
    ...(systemOverflow.truncatedBlocks > 0
      ? {
          truncatedSystemBlocks: systemOverflow.truncatedBlocks,
          truncatedSystemSavedBytes: systemOverflow.truncatedSavedBytes,
        }
      : {}),
    ...(truncatedUserSavedBytes > 0 ? { truncatedUserSavedBytes } : {}),
  }
  if (
    report.elidedToolResults > 0 ||
    report.elidedAssistantMessages > 0 ||
    report.droppedMessages > 0 ||
    report.droppedNotices > 0 ||
    report.dedupedCurrentRequestSavedBytes !== undefined ||
    report.compactedSystemMode !== undefined ||
    report.spilledSystemBlocks !== undefined ||
    report.spilledUserMessages !== undefined ||
    report.truncatedSystemBlocks !== undefined ||
    report.truncatedUserSavedBytes !== undefined
  ) {
    options.onBudget?.(report)
  }
  await appendMessageContent(content, finalMessages, options)
  if (current) content.push(current)
  return content
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: DeltaPromptOptions,
): Promise<ContentBlock[]> {
  const budget = options.byteBudget
  let working: readonly RequestMessage[] = messages
  if (budget !== undefined && Number.isFinite(budget)) {
    const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
    const originalBytes = sizes.reduce((sum, size) => sum + size, 0)
    if (originalBytes > budget) {
      const mutable = [...messages]
      const mutableSizes = [...sizes]
      let total = originalBytes
      const spillWriter = canSpillToTempFile(options.promptSpill) ? options.promptSpill : undefined
      let spilledMessages = 0
      let spilledSavedBytes = 0
      const spilledPaths: string[] = []
      let truncatedMessages = 0
      let truncatedSavedBytes = 0

      const order = mutable
        .map((message, index) => ({ index, size: mutableSizes[index] ?? 0, message }))
        .filter((item) => extractPlainTextBody(item.message).length > 0)
        .sort((a, b) => b.size - a.size)

      for (const item of order) {
        if (total <= budget) break
        const message = mutable[item.index]
        if (!message) continue
        const fullText = extractPlainTextBody(message)
        const fullTextBytes = utf8Bytes(fullText)
        const excess = total - budget
        const kind = message.role === 'system' ? 'system' : 'user'
        const previewCap = spillWriter
          ? Math.min(USER_SPILL_PREVIEW_BYTES, Math.max(0, fullTextBytes - excess - 512))
          : Math.max(0, fullTextBytes - excess - 240)
        const preview = sliceUtf8Prefix(fullText, previewCap, { preferLineBoundary: true }).trimEnd()
        let compactText: string
        let spillPath: string | undefined
        if (spillWriter) {
          const entry = await spillWriter.write({ kind, content: fullText })
          spillPath = entry.path
          const instruction = formatPromptSpillInstruction({
            kind,
            entry,
            readToolHint: spillWriter.readToolHint,
            hasInlinePrefix: preview.length > 0,
          })
          compactText = preview.length > 0 ? `${preview}\n\n${instruction}` : instruction
        } else {
          const droppedBytes = Math.max(0, fullTextBytes - utf8Bytes(preview))
          const notice = `[DSH 字节预算兜底：本条消息正文过长，已截断末尾约 ${droppedBytes} 字节以避免触发 agy 静默截断。]`
          compactText = preview.length > 0 ? `${preview}\n\n${notice}` : notice
        }
        const replaced = replaceMessageTextContent(message, compactText)
        const prevSize = mutableSizes[item.index] ?? 0
        const nextSize = utf8Bytes(encodeMessage(replaced))
        if (nextSize >= prevSize) continue
        const saved = prevSize - nextSize
        mutable[item.index] = replaced
        mutableSizes[item.index] = nextSize
        total -= saved
        if (spillPath !== undefined) {
          spilledMessages += 1
          spilledSavedBytes += saved
          spilledPaths.push(spillPath)
        } else {
          truncatedMessages += 1
          truncatedSavedBytes += saved
        }
      }

      if (spilledMessages > 0 || truncatedMessages > 0) {
        working = mutable
        options.onBudget?.({
          originalBytes,
          finalBytes: total,
          spilledMessages,
          spilledSavedBytes,
          spilledPaths,
          truncatedMessages,
          truncatedSavedBytes,
        })
      }
    }
  }
  const content: ContentBlock[] = []
  await appendMessageContent(content, working, options)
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
