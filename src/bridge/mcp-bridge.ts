/**
 * 私有 loopback MCP 桥（v1.0 真正多会话并发版）。
 *
 * 相比旧版的核心改造（方案 A）：
 * - 每个对话作用域（`owner`）独立拥有 Bearer token、工具目录、HTTP 会话表、
 *   `pending` 挂起调用队列与 `onParked` 监听器；
 * - 彻底移除全局单一 `#activeOwner` 瓶颈：同一共享 ACP 进程上的多个并发对话
 *   可同时运行回合、同时 park 工具调用、独立回喂与独立取消，互不干扰。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  matchesOtelToken,
  OTEL_AUTH_HEADER,
  OTEL_MAX_BODY_BYTES,
  OTEL_TRACES_PATH,
  parseOtlpTracesPayload,
} from './otel-receiver.js'
import type { OtelBridgeConfig, OtelUsageSample } from './otel-receiver.js'
export type { OtelBridgeConfig, OtelUsageSample }
import {
  BRIDGE_ROUTER_TOOL_NAME,
  MCP_TOOL_ALWAYS_LOAD_META,
  formatFullToolSchema,
  formatMissingParameterHints,
  inspectToolArguments,
  planExposedTools,
  renderToolSignature,
  safeKeyNames,
} from '../session/tool-args.js'
import type { ExposedToolsPlan } from '../session/tool-args.js'

export const AGY_BRIDGE_ERROR = {
  NOT_LISTENING: 'AGY_BRIDGE_NOT_LISTENING',
  UNAUTHORIZED: 'AGY_BRIDGE_UNAUTHORIZED',
  UNKNOWN_TOOL: 'AGY_BRIDGE_UNKNOWN_TOOL',
  CLOSED: 'AGY_BRIDGE_CLOSED',
  UNKNOWN_SESSION: 'AGY_BRIDGE_UNKNOWN_SESSION',
  INVALID_ARGUMENTS: 'AGY_BRIDGE_INVALID_ARGUMENTS',
} as const

export const BRIDGE_MCP_SERVER_NAME = 'dsh-tools'
export const BRIDGE_AUTH_HEADER = 'authorization'
export const BRIDGE_SESSION_HEADER = 'mcp-session-id'

const DEFAULT_SCOPE_OWNER = '__default__'
const MAX_SCOPES = 128

export function matchesBridgeToken(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  const actual = Buffer.from(header, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

export interface BridgeParkedCall {
  callId: string
  name: string
  arguments: string
}

export interface BridgeToolResult {
  callId: string
  text: string
  content?: CallToolResult['content']
  isError: boolean
}

type ToolListNotifier = (notification: { method: 'notifications/tools/list_changed' }) => Promise<void>

interface PendingEntry {
  owner: string
  call: BridgeParkedCall
  settle: (result: CallToolResult) => void
  sendNotification?: ToolListNotifier
}

interface HttpChannel {
  owner: string
  generation: number
  server: McpServer
  transport: StreamableHTTPServerTransport
}

interface BridgeScope {
  readonly owner: string
  token: string
  generation: number
  valid: boolean
  tools: readonly ToolSchema[]
  exposedPlan: ExposedToolsPlan
  toolsFingerprint: string
  toolsVersion: number
  lastListedVersion: number | undefined
  lastNotifiedVersion: number | undefined
  readonly sessions: Map<string, HttpChannel>
  readonly pending: Map<string, PendingEntry>
  readonly listeners: Set<(call: BridgeParkedCall) => void>
}

export interface ToolsListedDiagnostic {
  readonly owner: string
  readonly totalTools: number
  readonly exposedTools: number
  readonly routedTools: number
  readonly rawBytes: number
  readonly exposedBytes: number
  readonly estimatedAgyBytes: number
  readonly estimatedAgyTokens: number
  readonly compacted: boolean
}

const EMPTY_PLAN: ExposedToolsPlan = {
  exposed: [],
  routedNames: [],
  rawBytes: 0,
  exposedBytes: 0,
  estimatedAgyBytes: 0,
  estimatedAgyTokens: 0,
  compacted: false,
}

const ROUTER_PREFIX_RE = new RegExp(`^mcp_${BRIDGE_MCP_SERVER_NAME}_(?:[0-9a-f]{8}_)?`, 'i')

function fingerprintTools(tools: readonly ToolSchema[]): string {
  if (tools.length === 0) return ''
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex')
}

export interface McpToolBridgeOptions {
  port?: number
  token?: string
  onToolsListed?: (diag: ToolsListedDiagnostic) => void
  onError?: (context: string, error: unknown) => void
}

export class McpToolBridge {
  readonly #requestedPort: number
  readonly #onToolsListed: ((diag: ToolsListedDiagnostic) => void) | undefined
  readonly #onError: ((context: string, error: unknown) => void) | undefined
  readonly #scopes = new Map<string, BridgeScope>()
  readonly #callOwners = new Map<string, string>()
  /** 实例级 48-bit 随机前缀，确保桥重建、插件重载或 DSH 重启后 #callSeq 归零也不会与历史会话日志中的 callId 撞号（Issue #17）。 */
  readonly #instanceId = randomBytes(6).toString('hex')
  readonly #otelToken = randomBytes(32).toString('hex')
  readonly #otelListeners = new Set<(sample: OtelUsageSample) => void>()
  readonly #deferredCloses = new Map<ReturnType<typeof setImmediate>, HttpChannel[]>()
  readonly #closingChannels = new Set<Promise<void>>()
  #http: Server | undefined
  #starting: Promise<void> | undefined
  #bound = false
  #closed = false
  #address: string | undefined
  #otelEndpoint: string | undefined
  #callSeq = 0

  constructor(options: McpToolBridgeOptions = {}) {
    this.#requestedPort = options.port ?? 0
    this.#onToolsListed = options.onToolsListed
    this.#onError = options.onError
    this.#getOrCreateScope(DEFAULT_SCOPE_OWNER, options.token)
  }

  get url(): string | undefined { return this.#address }
  get listening(): boolean { return this.#bound }
  get requestTimeout(): number | undefined { return this.#http?.requestTimeout }
  get otelConfig(): OtelBridgeConfig | undefined {
    return this.#otelEndpoint ? { endpoint: this.#otelEndpoint, token: this.#otelToken } : undefined
  }

  /** 订阅通过 `/v1/traces` 接收到的 `antigravity.gen_ai.usage` 实时用量样本；返回退订函数。 */
  onOtelUsage(listener: (sample: OtelUsageSample) => void): () => void {
    this.#otelListeners.add(listener)
    return () => { this.#otelListeners.delete(listener) }
  }

  tokenFor(owner = DEFAULT_SCOPE_OWNER): string {
    return this.#getOrCreateScope(owner).token
  }

  /** 订阅指定对话作用域的 park 事件；返回退订函数。 */
  onParked(ownerOrListener: string | ((call: BridgeParkedCall) => void), maybeListener?: (call: BridgeParkedCall) => void): () => void {
    const owner = typeof ownerOrListener === 'string' ? ownerOrListener : DEFAULT_SCOPE_OWNER
    const listener = typeof ownerOrListener === 'function' ? ownerOrListener : maybeListener!
    const scope = this.#getOrCreateScope(owner)
    scope.listeners.add(listener)
    return () => { scope.listeners.delete(listener) }
  }

  publishTools(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    const scope = this.#getOrCreateScope(owner)
    this.#updateScopeTools(scope, tools, true)
  }

  /** 暴露给 `agy` 的实际 MCP 工具清单（溢出时含合成路由工具 `dsh_call_tool`），供权限识别放行使用。 */
  exposedToolSchemas(owner = DEFAULT_SCOPE_OWNER): readonly ToolSchema[] {
    return this.#scopes.get(owner)?.exposedPlan.exposed ?? []
  }

  exposedToolNames(owner = DEFAULT_SCOPE_OWNER): string[] {
    return this.exposedToolSchemas(owner).map((tool) => tool.name)
  }

  exposedToolsPlan(owner = DEFAULT_SCOPE_OWNER): ExposedToolsPlan {
    return this.#scopes.get(owner)?.exposedPlan ?? EMPTY_PLAN
  }

  hasScope(owner: string): boolean {
    return this.#scopes.get(owner)?.valid === true
  }

  /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
  beginRound(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    this.resetPending('已切换 ACP 回合', owner)
    const existing = this.#scopes.get(owner)
    if (existing) {
      existing.generation += 1
      existing.token = randomBytes(32).toString('hex')
      existing.valid = true
      existing.lastListedVersion = undefined
      existing.lastNotifiedVersion = undefined
      this.#updateScopeTools(existing, tools, false)
      this.#closeScopeChannels(existing)
      this.#touchScope(existing)
    } else {
      const created = this.#getOrCreateScope(owner)
      this.#updateScopeTools(created, tools, false)
    }
  }

  /** 复用已有 ACP 会话：仅刷新该作用域的工具目录，保留 token 与既有 MCP 通道。 */
  activateRound(tools: readonly ToolSchema[], owner: string): boolean {
    const scope = this.#scopes.get(owner)
    if (!scope || !scope.valid) return false
    this.resetPending('已切换 ACP 回合', owner)
    this.#updateScopeTools(scope, tools, true)
    this.#touchScope(scope)
    return true
  }

  /** 作废指定作用域的凭证、挂起调用与 HTTP 通道（不触碰其他对话）。 */
  invalidateScope(owner: string, reason: string): void {
    const scope = this.#scopes.get(owner)
    if (!scope) return
    scope.generation += 1
    scope.token = randomBytes(32).toString('hex')
    scope.valid = false
    scope.tools = []
    scope.exposedPlan = EMPTY_PLAN
    scope.toolsFingerprint = ''
    scope.lastListedVersion = undefined
    scope.lastNotifiedVersion = undefined
    this.resetPending(reason, owner)
    this.#closeScopeChannels(scope)
  }

  /** 彻底释放指定对话作用域及其全部 HTTP 通道。 */
  releaseScope(owner: string): void {
    if (owner === DEFAULT_SCOPE_OWNER) return
    const scope = this.#scopes.get(owner)
    if (!scope) return
    this.resetPending('对话作用域已释放', owner)
    scope.generation += 1
    scope.valid = false
    scope.tools = []
    scope.exposedPlan = EMPTY_PLAN
    scope.toolsFingerprint = ''
    scope.lastListedVersion = undefined
    scope.lastNotifiedVersion = undefined
    scope.listeners.clear()
    this.#closeScopeChannels(scope)
    this.#scopes.delete(owner)
  }

  acpRegistration(owner = DEFAULT_SCOPE_OWNER): AcpMcpServer[] {
    if (!this.#address) {
      throw new Error(`${AGY_BRIDGE_ERROR.NOT_LISTENING}: MCP 桥尚未监听，无法生成 ACP 注册信息`)
    }
    const scope = this.#getOrCreateScope(owner)
    return [{
      type: 'http',
      name: BRIDGE_MCP_SERVER_NAME,
      url: this.#address,
      headers: [{ name: BRIDGE_AUTH_HEADER, value: `Bearer ${scope.token}` }],
    }]
  }

  hasPending(callId: string): boolean {
    return this.#callOwners.has(callId)
  }

  async deliverResults(results: readonly BridgeToolResult[]): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，无法回喂工具结果`)
    // 先同步全量校验再一次性摘除，保证批内原子性，避免半批已投递半批抛错。
    const seen = new Set<string>()
    const matched: Array<{ result: BridgeToolResult; scope: BridgeScope; entry: PendingEntry }> = []
    for (const result of results) {
      const owner = this.#callOwners.get(result.callId)
      const scope = owner === undefined ? undefined : this.#scopes.get(owner)
      const entry = scope?.pending.get(result.callId)
      if (!entry || !scope || seen.has(result.callId)) {
        throw new Error(`${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: 未登记的 park 调用 ${result.callId}`)
      }
      seen.add(result.callId)
      matched.push({ result, scope, entry })
    }
    for (const { result, scope } of matched) {
      scope.pending.delete(result.callId)
      this.#callOwners.delete(result.callId)
    }
    for (const { result, scope, entry } of matched) {
      // 真机 1.5.21 实测：`agy` 不维持独立 GET SSE，但在 `tools/call` 响应 SSE 流内推送
      // `notifications/tools/list_changed` 会立刻触发重拉 `tools/list`。
      if (
        entry.sendNotification
        && !this.#closed
        && scope.valid
        && scope.lastListedVersion !== undefined
        && scope.toolsVersion > scope.lastListedVersion
        && scope.toolsVersion > (scope.lastNotifiedVersion ?? 0)
      ) {
        const targetVersion = scope.toolsVersion
        const targetGeneration = scope.generation
        try {
          await entry.sendNotification({ method: 'notifications/tools/list_changed' })
          if (!this.#closed && scope.valid && scope.generation === targetGeneration && targetVersion > (scope.lastNotifiedVersion ?? 0)) {
            scope.lastNotifiedVersion = targetVersion
          }
        } catch {
          // 推送失败不推进 lastNotifiedVersion，允许后续调用重试推送。
        }
      }
      entry.settle({
        content: result.content ?? [{ type: 'text', text: result.text }],
        isError: result.isError,
      })
    }
  }

  resetPending(reason: string, owner?: string): void {
    const scopes = owner === undefined
      ? [...this.#scopes.values()]
      : (this.#scopes.has(owner) ? [this.#scopes.get(owner)!] : [])
    for (const scope of scopes) {
      for (const [callId, entry] of scope.pending) {
        this.#callOwners.delete(callId)
        entry.settle({ content: [{ type: 'text', text: reason }], isError: true })
      }
      scope.pending.clear()
    }
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭`)
    if (this.#bound) return
    if (this.#starting) return this.#starting
    const run = (async () => {
      const http = createServer((req: IncomingMessage, res: ServerResponse) => {
        this.#handleHttp(req, res).catch((error) => {
          this.#onError?.('HTTP 请求处理异常', error)
          if (!res.headersSent) res.statusCode = 500
          if (!res.writableEnded) res.end()
        })
      })
      // 禁用 Node 默认 5 分钟 requestTimeout，避免长耗时工具或人工审批挂起期间误断 loopback MCP 连接（Issue #19）。
      http.requestTimeout = 0
      http.on('error', () => undefined)
      try {
        await new Promise<void>((resolve, reject) => {
          http.once('error', reject)
          http.listen(this.#requestedPort, '127.0.0.1', () => {
            http.removeListener('error', reject)
            resolve()
          })
        })
      } catch (error) {
        await new Promise<void>((resolve) => http.close(() => resolve())).catch(() => undefined)
        throw error
      }
      if (this.#closed) {
        await new Promise<void>((resolve) => {
          http.close(() => resolve())
          http.closeIdleConnections?.()
          http.closeAllConnections?.()
        })
        throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥在启动期间已关闭`)
      }
      this.#http = http
      const address = http.address() as AddressInfo | null
      const port = address?.port ?? this.#requestedPort
      this.#otelEndpoint = `http://127.0.0.1:${port}`
      this.#address = `${this.#otelEndpoint}/mcp`
      this.#bound = true
    })()
    this.#starting = run
    try {
      await run
    } finally {
      if (this.#starting === run) this.#starting = undefined
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#starting?.catch(() => undefined)
    this.resetPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`)
    const http = this.#http
    this.#http = undefined
    if (http) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeIdleConnections?.()
        http.closeAllConnections?.()
      })
    }
    const channels: HttpChannel[] = []
    for (const [timer, deferred] of this.#deferredCloses) {
      clearImmediate(timer)
      channels.push(...deferred)
    }
    this.#deferredCloses.clear()
    for (const scope of this.#scopes.values()) {
      channels.push(...scope.sessions.values())
      scope.sessions.clear()
      scope.listeners.clear()
      scope.valid = false
      scope.tools = []
      scope.exposedPlan = EMPTY_PLAN
    }
    await Promise.allSettled([
      ...channels.map((channel) => this.#closeChannelQuietly(channel)),
      ...this.#closingChannels,
    ])
    this.#otelListeners.clear()
    this.#otelEndpoint = undefined
    this.#address = undefined
    this.#bound = false
  }

  /* ── 内部实现 ────────────────────────────────────────────────────── */

  #getOrCreateScope(owner: string, initialToken?: string): BridgeScope {
    const existing = this.#scopes.get(owner)
    if (existing) {
      this.#touchScope(existing)
      return existing
    }
    const created: BridgeScope = {
      owner,
      token: initialToken ?? randomBytes(32).toString('hex'),
      generation: 0,
      valid: true,
      tools: [],
      exposedPlan: EMPTY_PLAN,
      toolsFingerprint: '',
      toolsVersion: 0,
      lastListedVersion: undefined,
      lastNotifiedVersion: undefined,
      sessions: new Map(),
      pending: new Map(),
      listeners: new Set(),
    }
    this.#scopes.set(owner, created)
    this.#evictOverflowScopes()
    return created
  }

  #touchScope(scope: BridgeScope): void {
    this.#scopes.delete(scope.owner)
    this.#scopes.set(scope.owner, scope)
  }

  #evictOverflowScopes(): void {
    while (this.#scopes.size > MAX_SCOPES) {
      let victim: BridgeScope | undefined
      for (const candidate of this.#scopes.values()) {
        if (candidate.owner === DEFAULT_SCOPE_OWNER) continue
        if (candidate.pending.size > 0 || candidate.listeners.size > 0) continue
        victim = candidate
        break
      }
      if (!victim) break
      victim.generation += 1
      victim.valid = false
      victim.tools = []
      victim.exposedPlan = EMPTY_PLAN
      this.#closeScopeChannels(victim)
      this.#scopes.delete(victim.owner)
    }
  }

  #closeChannelQuietly(channel: HttpChannel): Promise<void> {
    return Promise.all([
      channel.transport.close().catch(() => undefined),
      channel.server.close().catch(() => undefined),
    ]).then(() => undefined)
  }

  #trackChannelClose(channel: HttpChannel): Promise<void> {
    const task = this.#closeChannelQuietly(channel).finally(() => {
      this.#closingChannels.delete(task)
    })
    this.#closingChannels.add(task)
    return task
  }

  #closeScopeChannels(scope: BridgeScope): void {
    const channels = [...scope.sessions.values()]
    scope.sessions.clear()
    if (channels.length === 0) return
    // resetPending() 先 resolve 挂起的 MCP handler；推迟到下一轮再关闭旧传输，
    // 让错误响应有机会写回客户端，同时凭证与 scope 仍在当前轮立即失效。
    const timer = setImmediate(() => {
      this.#deferredCloses.delete(timer)
      for (const channel of channels) void this.#trackChannelClose(channel)
    })
    this.#deferredCloses.set(timer, channels)
  }

  #resolveScopeByAuth(header: string | string[] | undefined): BridgeScope | undefined {
    let matched: BridgeScope | undefined
    for (const scope of this.#scopes.values()) {
      if (scope.valid && matchesBridgeToken(header, scope.token)) matched = scope
    }
    return matched
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (pathname === OTEL_TRACES_PATH) {
      await this.#handleOtelTraces(req, res)
      return
    }
    const scope = this.#resolveScopeByAuth(req.headers[BRIDGE_AUTH_HEADER])
    if (!scope) {
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: AGY_BRIDGE_ERROR.UNAUTHORIZED }, id: null }))
      return
    }
    let channel: HttpChannel | undefined
    const sessionId = req.headers[BRIDGE_SESSION_HEADER]
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      channel = scope.sessions.get(sessionId)
      if (!channel) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: 未知的 MCP 会话` },
          id: null,
        }))
        return
      }
    } else {
      channel = await this.#createHttpChannel(scope)
      if (this.#closed || !scope.valid || channel.generation !== scope.generation) {
        await this.#closeChannelQuietly(channel)
        res.statusCode = 401
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNAUTHORIZED },
          id: null,
        }))
        return
      }
    }
    try {
      await channel.transport.handleRequest(req, res)
    } catch (error) {
      this.#onError?.('MCP transport 处理失败', error)
      if (!res.headersSent) {
        res.statusCode = 500
        res.end()
      }
    } finally {
      const stale = this.#closed || !scope.valid || channel.generation !== scope.generation
      if (stale) {
        const activeId = channel.transport.sessionId
        if (activeId && scope.sessions.get(activeId) === channel) {
          scope.sessions.delete(activeId)
        }
        await this.#closeChannelQuietly(channel)
      } else if (!channel.transport.sessionId) {
        await this.#closeChannelQuietly(channel)
      }
    }
  }

  async #handleOtelTraces(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.end()
      return
    }
    if (!matchesOtelToken(req.headers[OTEL_AUTH_HEADER], this.#otelToken)) {
      res.statusCode = 401
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: AGY_BRIDGE_ERROR.UNAUTHORIZED }))
      return
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    let tooLarge = false
    for await (const rawChunk of req) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      totalBytes += buf.length
      if (totalBytes > OTEL_MAX_BODY_BYTES) {
        tooLarge = true
        break
      }
      chunks.push(buf)
    }
    if (tooLarge) {
      res.statusCode = 413
      res.end()
      return
    }

    if (chunks.length > 0 && this.#otelListeners.size > 0) {
      let body: Buffer = Buffer.concat(chunks)
      const encoding = typeof req.headers['content-encoding'] === 'string'
        ? req.headers['content-encoding'].trim().toLowerCase()
        : ''
      if (encoding === 'gzip') {
        try {
          body = gunzipSync(body, { maxOutputLength: OTEL_MAX_BODY_BYTES })
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code
          if (code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
            res.statusCode = 413
            res.end()
            return
          }
          // 畸形 gzip 追踪帧静默忽略，绝不因观测链路影响主对话与 MCP 桥。
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end('{}')
          return
        }
      }
      try {
        const parsed = JSON.parse(body.toString('utf8')) as unknown
        for (const sample of parseOtlpTracesPayload(parsed)) {
          for (const listener of this.#otelListeners) {
            try {
              listener(sample)
            } catch (error) {
              this.#onError?.('OTel 用量回调执行异常', error)
            }
          }
        }
      } catch {
        // 畸形或非 JSON 追踪帧静默忽略，绝不因观测链路影响主对话与 MCP 桥。
      }
    }

    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end('{}')
  }

  async #createHttpChannel(scope: BridgeScope): Promise<HttpChannel> {
    const generation = scope.generation
    const server = this.#createServer(scope, generation)
    let channel: HttpChannel | undefined
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        if (!channel) return
        if (this.#closed || !scope.valid || generation !== scope.generation) {
          void this.#trackChannelClose(channel)
          return
        }
        scope.sessions.set(sessionId, channel)
      },
    })
    channel = { owner: scope.owner, generation, server, transport }
    transport.onclose = () => {
      const closedId = transport.sessionId
      if (closedId && scope.sessions.get(closedId) === channel) scope.sessions.delete(closedId)
      void server.close().catch(() => undefined)
    }
    await server.connect(transport)
    return channel
  }

  #updateScopeTools(scope: BridgeScope, tools: readonly ToolSchema[], notifyStandalone: boolean): void {
    const nextFp = fingerprintTools(tools)
    scope.tools = [...tools]
    if (nextFp === scope.toolsFingerprint && (tools.length === 0 || scope.exposedPlan.exposed.length > 0)) return
    scope.exposedPlan = planExposedTools(scope.tools)
    if (nextFp === scope.toolsFingerprint) return
    scope.toolsFingerprint = nextFp
    scope.toolsVersion += 1
    if (
      notifyStandalone
      && scope.lastListedVersion !== undefined
      && scope.toolsVersion > scope.lastListedVersion
      && scope.pending.size === 0
    ) {
      this.#notifyStandaloneChannels(scope)
    }
  }

  #notifyStandaloneChannels(scope: BridgeScope): void {
    for (const channel of scope.sessions.values()) {
      void channel.server.server.sendToolListChanged().catch(() => undefined)
    }
  }

  #createServer(scope: BridgeScope, generation: number): McpServer {
    const server = new McpServer({ name: BRIDGE_MCP_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } })
    server.server.setRequestHandler(ListToolsRequestSchema, () => {
      if (!scope.valid || generation !== scope.generation) return { tools: [] }
      scope.lastListedVersion = scope.toolsVersion
      return { tools: this.#mcpTools(scope) }
    })
    server.server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
      this.#parkCall(
        scope,
        request.params.name,
        request.params.arguments,
        generation,
        extra?.sendNotification
          ? (notification) => extra.sendNotification(notification)
          : undefined,
      ),
    )
    return server
  }

  #mcpTools(scope: BridgeScope): Tool[] {
    const plan = scope.exposedPlan
    this.#onToolsListed?.({
      owner: scope.owner,
      totalTools: scope.tools.length,
      exposedTools: plan.exposed.length,
      routedTools: plan.routedNames.length,
      rawBytes: plan.rawBytes,
      exposedBytes: plan.exposedBytes,
      estimatedAgyBytes: plan.estimatedAgyBytes,
      estimatedAgyTokens: plan.estimatedAgyTokens,
      compacted: plan.compacted,
    })
    return plan.exposed.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Tool['inputSchema'],
      _meta: { ...MCP_TOOL_ALWAYS_LOAD_META },
    }))
  }

  #unwrapRouterCall(
    scope: BridgeScope,
    rawArgs: Record<string, unknown> | undefined,
  ): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; message: string } {
    const rawName = typeof rawArgs?.name === 'string' ? rawArgs.name.trim() : ''
    if (!rawName) {
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME} 缺少必填参数 name（目标 DSH 工具短名）。`,
      }
    }
    const targetName = rawName.replace(ROUTER_PREFIX_RE, '')
    if (!scope.tools.some((tool) => tool.name === targetName)) {
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${targetName}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
      }
    }
    const supplied = rawArgs?.arguments
    if (supplied === undefined || supplied === null) {
      return { ok: true, name: targetName, args: {} }
    }
    if (typeof supplied === 'string') {
      const trimmed = supplied.trim()
      if (!trimmed) return { ok: true, name: targetName, args: {} }
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ok: true, name: targetName, args: parsed as Record<string, unknown> }
        }
      } catch {
        // 下方统一报 INVALID_ARGUMENTS
      }
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME}.arguments 必须是合法 JSON 对象。`,
      }
    }
    if (typeof supplied === 'object' && !Array.isArray(supplied)) {
      return { ok: true, name: targetName, args: supplied as Record<string, unknown> }
    }
    return {
      ok: false,
      message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME}.arguments 必须是 JSON 对象。`,
    }
  }

  #describeToolsLocally(scope: BridgeScope, rawNames: readonly string[]): CallToolResult {
    const cleaned = rawNames
      .map((item) => item.trim().replace(ROUTER_PREFIX_RE, ''))
      .filter((item) => item.length > 0)
      .slice(0, 10)
    if (cleaned.length === 0) {
      return {
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: 请至少传入 1 个 DSH 工具短名（见 <dsh-tool-signatures>）。`,
        }],
        isError: true,
      }
    }
    const found: string[] = []
    const unknown: string[] = []
    for (const targetName of cleaned) {
      const tool = scope.tools.find((item) => item.name === targetName)
      if (tool) found.push(formatFullToolSchema(tool))
      else unknown.push(targetName)
    }
    if (found.length === 0) {
      return {
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${unknown.join(', ')}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
        }],
        isError: true,
      }
    }
    const suffix = unknown.length > 0 ? `\n\n未找到以下工具：${unknown.join(', ')}` : ''
    return {
      content: [{ type: 'text', text: `${found.join('\n\n')}${suffix}` }],
      isError: false,
    }
  }

  #parkCall(
    scope: BridgeScope,
    name: string,
    args: Record<string, unknown> | undefined,
    generation: number,
    sendNotification?: ToolListNotifier,
  ): Promise<CallToolResult> {
    if (this.#closed || !scope.valid || generation !== scope.generation) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}` }],
        isError: true,
      })
    }

    let resolvedName = name
    let resolvedArgs: Record<string, unknown> = args ?? {}
    const isSyntheticRouter = name === BRIDGE_ROUTER_TOOL_NAME
      && !scope.tools.some((tool) => tool.name === BRIDGE_ROUTER_TOOL_NAME)
    if (isSyntheticRouter) {
      if (args?.describe === true) {
        const rawName = typeof args.name === 'string' ? args.name : ''
        return Promise.resolve(this.#describeToolsLocally(scope, rawName ? [rawName] : []))
      }
      const unwrapped = this.#unwrapRouterCall(scope, args)
      if (!unwrapped.ok) {
        return Promise.resolve({
          content: [{ type: 'text', text: unwrapped.message }],
          isError: true,
        })
      }
      resolvedName = unwrapped.name
      resolvedArgs = unwrapped.args
    }

    const tool = scope.tools.find((item) => item.name === resolvedName)
    if (!tool) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${resolvedName}` }],
        isError: true,
      })
    }
    const { missing } = inspectToolArguments(tool, resolvedArgs)
    if (missing.length > 0) {
      const hints = formatMissingParameterHints(tool, missing)
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${resolvedName} 缺少必填参数 ${safeKeyNames(missing).join(', ')}。正确签名：${renderToolSignature(tool)}。${hints}\n请补齐后重新调用。`,
        }],
        isError: true,
      })
    }
    const callId = `${BRIDGE_MCP_SERVER_NAME}-${this.#instanceId}-${++this.#callSeq}`
    const call: BridgeParkedCall = { callId, name: resolvedName, arguments: JSON.stringify(resolvedArgs) }
    return new Promise<CallToolResult>((resolve) => {
      scope.pending.set(callId, {
        owner: scope.owner,
        call,
        settle: resolve,
        ...(sendNotification ? { sendNotification } : {}),
      })
      this.#callOwners.set(callId, scope.owner)
      for (const listener of scope.listeners) listener(call)
    })
  }
}
