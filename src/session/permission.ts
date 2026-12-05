/**
 * ACP 权限请求识别（私有 MCP 桥放行）与固定词表脱敏诊断。
 * 合并原 permission-handoff.ts 与 permission-diagnostic.ts。
 */
import { realpathSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

const INPUT_FIELDS = [
  'ServerName', 'ToolName', 'Arguments', 'name', 'tool_name', 'toolName',
  'server_name', 'serverName', 'args', 'input', 'arguments', 'parameters',
  'tool_input', 'toolInput',
] as const
const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])
const OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const

const SCOPED_HASH_PREFIX_RE = /^[0-9a-f]{8}_(.+)$/i

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function matchesBridgeServerName(candidate: unknown, serverName: string): boolean {
  if (typeof candidate !== 'string') return false
  if (candidate === serverName) return true
  if (!candidate.startsWith(`${serverName}_`)) return false
  return /^[0-9a-f]{8}$/i.test(candidate.slice(serverName.length + 1))
}

/**
 * 匹配 `agy 1.5+` 暴露给模型的私有 MCP 桥工具名：
 * - `mcp_<serverName>_<tool>`（单会话默认）
 * - `mcp_<serverName>_<8位hex>_<tool>`（多会话隔离哈希后缀）
 */
function matchBridgePrefixedTool(
  candidate: string,
  serverName: string,
  tools: readonly ToolSchema[],
): ToolSchema | undefined {
  const prefix = `mcp_${serverName}_`
  if (!candidate.startsWith(prefix)) return undefined
  const rest = candidate.slice(prefix.length)
  const direct = tools.find((item) => item.name === rest)
  if (direct) return direct
  const hashed = SCOPED_HASH_PREFIX_RE.exec(rest)
  if (!hashed) return undefined
  return tools.find((item) => item.name === hashed[1])
}

function matchToolByTitle(
  title: string | null | undefined,
  serverName: string,
  tools: readonly ToolSchema[],
): ToolSchema | undefined {
  if (!title) return undefined
  const trimmed = title.endsWith('?') ? title.slice(0, -1) : title
  if (!trimmed.startsWith('Run ')) return undefined
  const target = trimmed.slice(4)
  const prefixed = matchBridgePrefixedTool(target, serverName, tools)
  if (prefixed) return prefixed
  if (title.endsWith('?')) {
    return tools.find((item) => target === item.name || target === `${serverName}_${item.name}`)
  }
  return undefined
}

export function parsePermissionHandoff(
  request: RequestPermissionRequest,
  context: { sessionId: string; serverName: string; tools: readonly ToolSchema[] },
): { name: string; arguments: string } | undefined {
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  const meta = asRecord(request.toolCall._meta)
  const mcp = asRecord(meta?.mcp)
  const input = asRecord(request.toolCall.rawInput) ?? {}
  const wrappedMcp = meta?.is_mcp_tool_call === true
  const name = request.toolCall.name

  if (wrappedMcp) {
    const tool = matchesBridgeServerName(mcp?.server, context.serverName)
      ? context.tools.find((item) => item.name === mcp?.tool)
      : undefined
    if (!tool) return undefined
    if (
      name != null
      && name !== 'call_mcp_tool'
      && name !== tool.name
      && matchBridgePrefixedTool(name, context.serverName, [tool]) !== tool
    ) {
      return undefined
    }
    const properties = asRecord(asRecord(tool.parameters)?.properties)
    const args = properties && Object.hasOwn(properties, 'arguments')
      ? input
      : asRecord(input.arguments) ?? input
    return { name: tool.name, arguments: JSON.stringify(args) }
  }

  if (name != null) {
    const prefixedTool = matchBridgePrefixedTool(name, context.serverName, context.tools)
    if (prefixedTool) return { name: prefixedTool.name, arguments: JSON.stringify(input) }
    const titleTool = matchToolByTitle(request.toolCall.title, context.serverName, context.tools)
    if (!titleTool) return undefined
    if (name !== 'call_mcp_tool' && name !== titleTool.name) return undefined
    return { name: titleTool.name, arguments: JSON.stringify(input) }
  }

  const titleTool = matchToolByTitle(request.toolCall.title, context.serverName, context.tools)
  if (!titleTool) return undefined
  return { name: titleTool.name, arguments: JSON.stringify(input) }
}

function shape(value: unknown): string {
  if (value === null || value === undefined) return 'absent'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function inputSummary(value: unknown, serverName: string, toolNames: readonly string[]) {
  const input = asRecord(value)
  return {
    shape: shape(value),
    fields: INPUT_FIELDS.filter((key) => input && Object.hasOwn(input, key)),
    serverMatches: input?.ServerName === serverName || input?.server_name === serverName || input?.serverName === serverName,
    toolAdvertised: [input?.ToolName, input?.tool_name, input?.toolName].some(
      (name) => typeof name === 'string' && toolNames.includes(name),
    ),
  }
}

export interface AutoReviewDiagnostic {
  readonly decision?: string
  readonly trigger?: string
  readonly escalated?: boolean
}

/**
 * 提取 `agy 1.5.25+` 在 `tool_call` / `session/request_permission` 上附带的
 * `_meta.antigravity.autoReview` 元数据（只保留固定枚举与脱敏短字段，不泄露用户输入）。
 */
export function extractAutoReviewMeta(meta: unknown): AutoReviewDiagnostic | undefined {
  const root = asRecord(meta)
  const agy = asRecord(root?.antigravity)
  const review = asRecord(agy?.autoReview) ?? asRecord(root?.autoReview)
  if (!review) return undefined
  const decision = typeof review.decision === 'string' && review.decision.trim()
    ? review.decision.trim().slice(0, 64)
    : typeof review.outcome === 'string' && review.outcome.trim()
      ? review.outcome.trim().slice(0, 64)
      : undefined
  const trigger = typeof review.trigger === 'string' && review.trigger.trim()
    ? review.trigger.trim().slice(0, 80)
    : typeof review.escalationTrigger === 'string' && review.escalationTrigger.trim()
      ? review.escalationTrigger.trim().slice(0, 80)
      : undefined
  const escalated = typeof review.escalated === 'boolean' ? review.escalated : undefined
  if (decision === undefined && trigger === undefined && escalated === undefined) return undefined
  return {
    ...(decision === undefined ? {} : { decision }),
    ...(trigger === undefined ? {} : { trigger }),
    ...(escalated === undefined ? {} : { escalated }),
  }
}

/** 判断 ACP `tool_call` 通知是否属于私有 DSH MCP 桥工具。 */
export function isBridgeMcpToolCallUpdate(update: unknown, serverName: string): boolean {
  const rec = asRecord(update)
  if (!rec) return false
  const meta = asRecord(rec._meta)
  const mcp = asRecord(meta?.mcp)
  if (meta?.is_mcp_tool_call === true && matchesBridgeServerName(mcp?.server, serverName)) return true
  const name = typeof rec.name === 'string' ? rec.name : undefined
  if (name && name.startsWith(`mcp_${serverName}_`)) return true
  const title = typeof rec.title === 'string' ? rec.title : undefined
  if (title && title.startsWith(`Run mcp_${serverName}_`)) return true
  return false
}

export function describePermissionRequest(
  request: RequestPermissionRequest,
  context: { sessionId: string; serverName: string; toolNames: readonly string[] },
) {
  const call = request.toolCall
  const input = asRecord(call.rawInput)
  const meta = asRecord(call._meta)
  const mcp = asRecord(meta?.mcp)
  const autoReview = extractAutoReviewMeta(call._meta) ?? extractAutoReviewMeta(request._meta)
  const bridgePrefixed = typeof call.name === 'string' && call.name.startsWith(`mcp_${context.serverName}_`)
  return {
    sessionMatches: request.sessionId === context.sessionId,
    programmaticName: call.name === 'call_mcp_tool'
      ? 'mcp-wrapper'
      : bridgePrefixed
        ? 'bridge-mcp'
        : call.name == null
          ? 'absent'
          : 'other',
    kind: call.kind == null ? 'absent' : TOOL_KINDS.has(call.kind) ? call.kind : 'unrecognized',
    titlePresent: typeof call.title === 'string',
    metaPresent: request._meta != null || call._meta != null,
    ...(autoReview ? { autoReview } : {}),
    mcpMeta: {
      marked: meta?.is_mcp_tool_call === true,
      serverMatches: matchesBridgeServerName(mcp?.server, context.serverName),
      toolAdvertised: typeof mcp?.tool === 'string' && context.toolNames.includes(mcp.tool),
    },
    input: inputSummary(call.rawInput, context.serverName, context.toolNames),
    nested: ['args', 'input', 'arguments', 'parameters', 'tool_input', 'toolInput']
      .filter((key) => input && Object.hasOwn(input, key))
      .map((key) => ({ field: key, ...inputSummary(input?.[key], context.serverName, context.toolNames) })),
    options: OPTION_KINDS.filter((kind) => request.options.some((option) => option.kind === kind)),
  }
}

const NATIVE_MEDIA_READ_TOOLS = new Set(['read_file', 'view_file'])
const MEDIA_PATH_FIELDS = ['Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'absolute_path'] as const
const OFFLOADED_MEDIA_TAIL_RE = /(?:^|\/)brain\/([^/]+)\/\.system_generated\/steps\/\d+\/media_\d+(?:_[0-9a-f]+)?\.(?:png|jpe?g|webp|gif)$/i

function stripFileScheme(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  if (!/^file:\/\//i.test(trimmed)) return trimmed
  let out: string
  try {
    out = fileURLToPath(trimmed)
  } catch {
    out = decodeURIComponent(trimmed.replace(/^file:\/\//i, ''))
  }
  const winDrive = /^\/([A-Za-z]:[\\/].*)$/.exec(out)
  return winDrive ? winDrive[1]! : out
}

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).includes('..')
}

function toPosixComparable(pathText: string): string {
  const unified = pathText.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(unified) ? unified.toLowerCase() : unified
}

function resolveForContainment(rawPath: string): string {
  try {
    return realpathSync(rawPath)
  } catch {
    return /^[A-Za-z]:[\\/]/.test(rawPath) ? rawPath : resolve(rawPath)
  }
}

function isInsideBrainSteps(
  resolvedTarget: string,
  sessionId: string,
  allowedBrainRoots: readonly string[],
): boolean {
  if (allowedBrainRoots.length === 0) return true
  const targetComparable = toPosixComparable(resolvedTarget)
  for (const root of allowedBrainRoots) {
    const resolvedRoot = resolveForContainment(root)
    const expectedSteps = join(resolvedRoot, sessionId, '.system_generated', 'steps')
    if (/^[A-Za-z]:[\\/]/.test(resolvedRoot) || /^[A-Za-z]:[\\/]/.test(resolvedTarget)) {
      const prefix = `${toPosixComparable(expectedSteps).replace(/\/+$/, '')}/`
      if (targetComparable.startsWith(prefix)) return true
      continue
    }
    const rel = relative(normalize(expectedSteps), normalize(resolvedTarget))
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) return true
  }
  return false
}

/**
 * 极窄白名单（Issue #13）：当且仅当本回合已向 `agy` 回传过工具图片时，
 * 允许 `agy` 原生只读 `read_file` / `view_file` 读取当前会话刚落盘的
 * `.../brain/<sessionId>/.system_generated/steps/<N>/media_<I>.<ext>` 图片文件。
 */
export function matchOffloadedMediaRead(
  request: RequestPermissionRequest,
  context: {
    sessionId: string
    hasDeliveredImage: boolean
    allowedBrainRoots?: readonly string[]
  },
): string | undefined {
  if (!context.hasDeliveredImage) return undefined
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  const name = request.toolCall.name
  if (typeof name !== 'string' || !NATIVE_MEDIA_READ_TOOLS.has(name)) return undefined
  const kind = request.toolCall.kind
  if (kind != null && kind !== 'read') return undefined

  const input = asRecord(request.toolCall.rawInput)
  const candidates: string[] = []
  if (input) {
    for (const field of MEDIA_PATH_FIELDS) {
      const value = input[field]
      if (typeof value === 'string' && value.trim().length > 0) candidates.push(value)
    }
  }
  const locations = request.toolCall.locations
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc.path === 'string' && loc.path.trim().length > 0) {
        candidates.push(loc.path)
      }
    }
  }
  if (candidates.length === 0) return undefined

  let canonicalFirst: string | undefined
  for (const raw of candidates) {
    const stripped = stripFileScheme(raw)
    if (!stripped || hasParentTraversal(stripped)) return undefined
    const resolved = resolveForContainment(stripped)
    const posix = resolved.replace(/\\/g, '/')
    const matched = OFFLOADED_MEDIA_TAIL_RE.exec(posix)
    if (!matched || matched[1] !== context.sessionId) return undefined
    if (!isInsideBrainSteps(resolved, context.sessionId, context.allowedBrainRoots ?? [])) return undefined
    const comparable = toPosixComparable(resolved)
    if (canonicalFirst === undefined) canonicalFirst = comparable
    else if (canonicalFirst !== comparable) return undefined
  }
  return stripFileScheme(candidates[0]!)
}

export type PermissionDiagnostic = ReturnType<typeof describePermissionRequest>
