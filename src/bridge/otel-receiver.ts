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
import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { isRecord, timingSafeTokenEqual } from '../core/guards.js'

export const OTEL_TRACES_PATH = '/v1/traces'
export const OTEL_AUTH_HEADER = 'x-agy-otel-token'
export const OTEL_MAX_BODY_BYTES = 2 * 1024 * 1024
export const OTEL_BODY_TIMEOUT_MS = 10_000

const gunzipAsync = promisify(gunzip)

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

export type OtelBodyReadResult =
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly status: 408 | 413 }
  | { readonly ok: false; readonly status: 400; readonly reason: 'invalid_gzip' | 'stream_error' }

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
  return timingSafeTokenEqual(token, raw.trim())
}

/** 异步解压 OTel gzip 负载并强制输出字节上限，避免阻塞事件循环与 gzip 炸弹内存放大。 */
export function gunzipOtelBody(compressed: Buffer, maxBytes = OTEL_MAX_BODY_BYTES): Promise<Buffer> {
  return gunzipAsync(compressed, { maxOutputLength: maxBytes })
}

/**
 * 流式读取 `/v1/traces` POST 请求体并在需要时异步解压 gzip：
 * - 原始输入与解压后输出均严格受 `maxBytes` 上限约束（超限返回 `413`）；
 * - 慢速或挂起请求体在 `timeoutMs` 后自动超时返回 `408`（定时器调用 `.unref?.()` 不阻塞进程退出）；
 * - 不使用阻塞主线程的 `gunzipSync`。
 */
export async function readOtelTracesBody(
  req: IncomingMessage,
  maxBytes = OTEL_MAX_BODY_BYTES,
  timeoutMs = OTEL_BODY_TIMEOUT_MS,
): Promise<OtelBodyReadResult> {
  const rawContentLength = req.headers['content-length']
  if (typeof rawContentLength === 'string') {
    const declared = Number(rawContentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause()
      return { ok: false, status: 413 }
    }
  }

  if (req.readableEnded) {
    return { ok: true, body: Buffer.alloc(0) }
  }

  const rawResult = await new Promise<OtelBodyReadResult>((resolve) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: OtelBodyReadResult) => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      req.off('close', onClose)
      resolve(result)
    }

    const onData = (rawChunk: Buffer | string) => {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        req.pause()
        finish({ ok: false, status: 413 })
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      finish({
        ok: true,
        body: chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes),
      })
    }

    const onError = () => {
      finish({ ok: false, status: 400, reason: 'stream_error' })
    }

    const onAborted = () => {
      finish({ ok: false, status: 400, reason: 'stream_error' })
    }

    const onClose = () => {
      if (!req.complete) {
        finish({ ok: false, status: 400, reason: 'stream_error' })
      }
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        req.pause()
        finish({ ok: false, status: 408 })
      }, timeoutMs)
      timer.unref?.()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })

  if (!rawResult.ok || rawResult.body.length === 0) return rawResult

  const encoding =
    typeof req.headers['content-encoding'] === 'string' ? req.headers['content-encoding'].trim().toLowerCase() : ''
  if (encoding !== 'gzip' && encoding !== 'x-gzip') return rawResult

  try {
    const body = await gunzipOtelBody(rawResult.body, maxBytes)
    return { ok: true, body }
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined
    if (code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      return { ok: false, status: 413 }
    }
    return { ok: false, status: 400, reason: 'invalid_gzip' }
  }
}

export interface HandleOtelTracesOptions {
  readonly token: string
  readonly unauthorizedMessage: string
  readonly maxBytes?: number
  readonly timeoutMs?: number
  readonly listeners: ReadonlySet<(sample: OtelUsageSample) => void>
  readonly onError?: (context: string, error: unknown) => void
}

/** 处理 `/v1/traces` HTTP 请求（鉴权、限流/超时流式读取、异步解压与用量样本分发）。 */
export async function handleOtelTracesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: HandleOtelTracesOptions,
): Promise<void> {
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.end()
    return
  }
  if (!matchesOtelToken(req.headers[OTEL_AUTH_HEADER], options.token)) {
    res.statusCode = 401
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: options.unauthorizedMessage }))
    return
  }

  const readResult = await readOtelTracesBody(
    req,
    options.maxBytes ?? OTEL_MAX_BODY_BYTES,
    options.timeoutMs ?? OTEL_BODY_TIMEOUT_MS,
  )
  if (!readResult.ok) {
    if (readResult.status === 413 || readResult.status === 408) {
      if (!res.headersSent) {
        res.statusCode = readResult.status
        res.setHeader('connection', 'close')
      }
      if (!res.writableEnded) res.end()
      return
    }
    // 畸形 gzip 或客户端提前断开的追踪帧静默忽略，绝不因观测链路影响主对话与 MCP 桥。
    if (!res.headersSent) {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
    }
    if (!res.writableEnded) res.end('{}')
    return
  }

  if (readResult.body.length > 0 && options.listeners.size > 0) {
    try {
      const parsed = JSON.parse(readResult.body.toString('utf8')) as unknown
      for (const sample of parseOtlpTracesPayload(parsed)) {
        for (const listener of options.listeners) {
          try {
            listener(sample)
          } catch (error) {
            options.onError?.('OTel 用量回调执行异常', error)
          }
        }
      }
    } catch {
      // 畸形或非 JSON 追踪帧静默忽略，绝不因观测链路影响主对话与 MCP 桥。
    }
  }

  if (!res.headersSent) {
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
  }
  if (!res.writableEnded) res.end('{}')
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
  if (!isRecord(raw)) return undefined
  if (typeof raw.stringValue === 'string') return raw.stringValue
  if (typeof raw.intValue === 'string' || typeof raw.intValue === 'number') return raw.intValue
  if (typeof raw.doubleValue === 'number') return raw.doubleValue
  if (typeof raw.boolValue === 'boolean') return raw.boolValue
  return undefined
}

function readSpanAttrs(rawAttrs: unknown): Map<string, string | number | boolean> {
  const map = new Map<string, string | number | boolean>()
  if (!Array.isArray(rawAttrs)) return map
  for (const item of rawAttrs) {
    if (!isRecord(item)) continue
    const key = item.key
    if (typeof key !== 'string' || key.length === 0) continue
    const val = readOtlpAttrValue(item.value)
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
  if (!isRecord(payload)) return []
  const resourceSpans = payload.resourceSpans
  if (!Array.isArray(resourceSpans)) return []

  const samples: OtelUsageSample[] = []
  for (const rs of resourceSpans) {
    if (!isRecord(rs)) continue
    const scopeSpans = rs.scopeSpans
    if (!Array.isArray(scopeSpans)) continue
    for (const ss of scopeSpans) {
      if (!isRecord(ss)) continue
      const spans = ss.spans
      if (!Array.isArray(spans)) continue
      for (const span of spans) {
        if (!isRecord(span)) continue
        const attrs = readSpanAttrs(span.attributes)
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
        const startTimeMs = parseUnixNanoToMs(span.startTimeUnixNano)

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
