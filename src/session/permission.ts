/**
 * ACP 权限请求识别（私有 MCP 桥放行）与固定词表脱敏诊断。
 * 合并原 permission-handoff.ts 与 permission-diagnostic.ts。
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])
const OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const

const SCOPED_HASH_PREFIX_RE = /^[0-9a-f]{8}_(.+)$/i

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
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

function matchBridgeTitle(
  title: string | null | undefined,
  serverName: string,
  tools: readonly ToolSchema[],
): ToolSchema | undefined {
  if (!title || !title.startsWith('Run ')) return undefined
  return matchBridgePrefixedTool(title.slice(4), serverName, tools)
}

export function parsePermissionHandoff(
  request: RequestPermissionRequest,
  context: { sessionId: string; serverName: string; tools: readonly ToolSchema[] },
): { name: string; arguments: string } | undefined {
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  const input = asRecord(request.toolCall.rawInput) ?? {}
  const name = request.toolCall.name

  const matched = name != null
    ? matchBridgePrefixedTool(name, context.serverName, context.tools)
    : matchBridgeTitle(request.toolCall.title, context.serverName, context.tools)
  if (!matched) return undefined
  return { name: matched.name, arguments: JSON.stringify(input) }
}

function shape(value: unknown): string {
  if (value === null || value === undefined) return 'absent'
  if (Array.isArray(value)) return 'array'
  return typeof value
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
  const agy = asRecord(asRecord(meta)?.antigravity)
  const review = asRecord(agy?.autoReview)
  if (!review) return undefined
  const decision = typeof review.decision === 'string' && review.decision.trim()
    ? review.decision.trim().slice(0, 64)
    : undefined
  const trigger = typeof review.trigger === 'string' && review.trigger.trim()
    ? review.trigger.trim().slice(0, 80)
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
  const autoReview = extractAutoReviewMeta(call._meta) ?? extractAutoReviewMeta(request._meta)
  const bridgePrefixed = typeof call.name === 'string' && call.name.startsWith(`mcp_${context.serverName}_`)
  return {
    sessionMatches: request.sessionId === context.sessionId,
    programmaticName: bridgePrefixed
      ? 'bridge-mcp'
      : call.name == null
        ? 'absent'
        : 'other',
    kind: call.kind == null ? 'absent' : TOOL_KINDS.has(call.kind) ? call.kind : 'unrecognized',
    titlePresent: typeof call.title === 'string',
    metaPresent: request._meta != null || call._meta != null,
    ...(autoReview ? { autoReview } : {}),
    inputShape: shape(call.rawInput),
    options: OPTION_KINDS.filter((kind) => request.options.some((option) => option.kind === kind)),
  }
}

export type PermissionDiagnostic = ReturnType<typeof describePermissionRequest>
