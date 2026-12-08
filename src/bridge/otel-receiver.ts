/**
 * Antigravity 内置 OTel `http/json` `/v1/traces` 轻量接收与解析模块。
 *
 * `agy 1.5.25+` 内置 `language_server/otel` Exporter，在启用
 * `ANTIGRAVITY_OTEL_ENABLED=true` 且指向本机 loopback OTLP `http/json` 端点时，
 * 每次模型调用都会通过 `/v1/traces` 批量上报 `event.name="antigravity.gen_ai.usage"` span，
 * 包含完整的六桶 token 明细（`input_tokens` / `cache_read` / `cache_creation` / `output_tokens` /
 * `thinking_output_tokens`）与会话/回合关联键（`gen_ai.conversation.id` / `antigravity.execution_id` /
 * `antigravity.generator.index`）。
 */
import { timingSafeEqual } from 'node:crypto'

export const OTEL_TRACES_PATH = '/v1/traces'
export const OTEL_AUTH_HEADER = 'x-agy-otel-token'
export const OTEL_MAX_BODY_BYTES = 2 * 1024 * 1024

export interface OtelBridgeConfig {
  /** Loopback OTLP 根地址（如 `http://127.0.0.1:12345`，不含 `/v1/traces`）。 */
  readonly endpoint: string
  /** 经 `ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS` 下发的随机鉴权令牌。 */
  readonly token: string
}

export interface OtelUsageSample {
  /** `gen_ai.conversation.id`（即 ACP `sessionId`）。 */
  readonly sessionId: string
  /** `antigravity.execution_id`（单次 `session/prompt` 回合唯一标识）。 */
  readonly executionId?: string
  /** `antigravity.generator.index`（回合内第几次模型调用，从 0 起）。 */
  readonly generatorIndex?: number
  /** `gen_ai.response.id`（单次模型响应唯一 ID，用于去重）。 */
  readonly responseId?: string
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens?: number
  /** Span 起始时间戳（毫秒），用于跨回合晚到 span 隔离。 */
  readonly startTimeMs?: number
}

export function buildOtelSubprocessEnv(config: OtelBridgeConfig): Record<string, string> {
  return {
    ANTIGRAVITY_OTEL_ENABLED: 'true',
    ANTIGRAVITY_OTEL_TRACES_EXPORTER: 'otlp',
    ANTIGRAVITY_OTEL_LOGS_EXPORTER: 'none',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: config.endpoint,
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE: 'true',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_COMPRESSION: 'none',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS: `${OTEL_AUTH_HEADER}=${config.token}`,
  }
}

export function matchesOtelToken(header: string | string[] | undefined, token: string): boolean {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string' || raw.length === 0 || token.length === 0) return false
  const expected = Buffer.from(token, 'utf8')
  const actual = Buffer.from(raw.trim(), 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined
    const truncated = Math.trunc(value)
    return Number.isSafeInteger(truncated) ? truncated : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

function readOtlpAttrValue(raw: unknown): string | number | boolean | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.stringValue === 'string') return obj.stringValue
  if (typeof obj.intValue === 'string' || typeof obj.intValue === 'number') return obj.intValue
  if (typeof obj.doubleValue === 'number') return obj.doubleValue
  if (typeof obj.boolValue === 'boolean') return obj.boolValue
  return undefined
}

function readSpanAttrs(rawAttrs: unknown): Map<string, string | number | boolean> {
  const map = new Map<string, string | number | boolean>()
  if (!Array.isArray(rawAttrs)) return map
  for (const item of rawAttrs) {
    if (!item || typeof item !== 'object') continue
    const key = (item as { key?: unknown }).key
    if (typeof key !== 'string' || key.length === 0) continue
    const val = readOtlpAttrValue((item as { value?: unknown }).value)
    if (val !== undefined) map.set(key, val)
  }
  return map
}

function parseUnixNanoToMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw / 1_000_000)
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    try {
      const ms = Number(BigInt(raw.trim()) / 1_000_000n)
      return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function parseOtlpTracesPayload(payload: unknown): OtelUsageSample[] {
  if (!payload || typeof payload !== 'object') return []
  const resourceSpans = (payload as { resourceSpans?: unknown }).resourceSpans
  if (!Array.isArray(resourceSpans)) return []

  const samples: OtelUsageSample[] = []
  for (const rs of resourceSpans) {
    if (!rs || typeof rs !== 'object') continue
    const scopeSpans = (rs as { scopeSpans?: unknown }).scopeSpans
    if (!Array.isArray(scopeSpans)) continue
    for (const ss of scopeSpans) {
      if (!ss || typeof ss !== 'object') continue
      const spans = (ss as { spans?: unknown }).spans
      if (!Array.isArray(spans)) continue
      for (const span of spans) {
        if (!span || typeof span !== 'object') continue
        const attrs = readSpanAttrs((span as { attributes?: unknown }).attributes)
        if (attrs.get('event.name') !== 'antigravity.gen_ai.usage') continue

        const sessionId = asNonEmptyString(attrs.get('gen_ai.conversation.id'))
        if (!sessionId) continue

        const inputTokens = asNonNegativeInt(attrs.get('gen_ai.usage.input_tokens'))
        const outputTokens = asNonNegativeInt(attrs.get('gen_ai.usage.output_tokens'))
        if (inputTokens === undefined || outputTokens === undefined) continue

        const cacheReadTokens = asNonNegativeInt(attrs.get('gen_ai.usage.cache_read.input_tokens')) ?? 0
        const cacheWriteTokens = asNonNegativeInt(attrs.get('gen_ai.usage.cache_creation.input_tokens')) ?? 0
        const rawThinking = asNonNegativeInt(attrs.get('antigravity.usage.thinking_output_tokens'))
        const reasoningTokens = rawThinking === undefined ? undefined : Math.min(rawThinking, outputTokens)
        const executionId = asNonEmptyString(attrs.get('antigravity.execution_id'))
        const generatorIndex = asNonNegativeInt(attrs.get('antigravity.generator.index'))
        const responseId = asNonEmptyString(attrs.get('gen_ai.response.id'))
        const startTimeMs = parseUnixNanoToMs((span as { startTimeUnixNano?: unknown }).startTimeUnixNano)

        samples.push({
          sessionId,
          ...(executionId ? { executionId } : {}),
          ...(generatorIndex === undefined ? {} : { generatorIndex }),
          ...(responseId ? { responseId } : {}),
          inputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
          ...(startTimeMs === undefined ? {} : { startTimeMs }),
        })
      }
    }
  }
  return samples
}
