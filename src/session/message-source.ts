import type { RequestMessage } from '@deepseek-ai/dsh-llm'

const DIRECT_REQUEST_SOURCE_KINDS = new Set(['user', 'goal', 'schedule', 'im', 'webhook'])

/** 真实请求（含 `/goal` 自动续轮与定时/IM/Webhook 请求）开启新轮次；宿主上下文通知不改变当前请求归属。 */
export function isDirectUserRequest(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const source = (message as { readonly source?: { readonly kind?: unknown } }).source
  return source === undefined || (typeof source.kind === 'string' && DIRECT_REQUEST_SOURCE_KINDS.has(source.kind))
}
