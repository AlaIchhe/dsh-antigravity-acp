/**
 * 私有 loopback MCP 桥（v1.0 真正多会话并发版）。
 *
 * 相比旧版的核心改造（方案 A）：
 * - 每个对话作用域（`owner`）独立拥有 Bearer token、工具目录、HTTP 会话表、
 *   `pending` 挂起调用队列与 `onParked` 监听器；
 * - 彻底移除全局单一 `#activeOwner` 瓶颈：同一共享 ACP 进程上的多个并发对话
 *   可同时运行回合、同时 park 工具调用、独立回喂与独立取消，互不干扰。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { BridgeScope, HttpChannel } from './mcp-scope.js'
import { BridgeScopeManager, DEFAULT_SCOPE_OWNER } from './mcp-scope.js'
import type {
  BridgeParkedCall,
  BridgeToolResult,
  McpToolBridgeOptions,
  ScopeBridgeDiagnostic,
  ToolsListedDiagnostic,
} from './mcp-types.js'
import {
  AGY_BRIDGE_ERROR,
  BRIDGE_AUTH_HEADER,
  BRIDGE_MCP_SERVER_NAME,
  BRIDGE_SESSION_HEADER,
  matchesBridgeToken,
} from './mcp-types.js'
import type { OtelBridgeConfig, OtelUsageSample } from './otel-receiver.js'
import {
  handleOtelTracesRequest,
  OTEL_BODY_TIMEOUT_MS,
  OTEL_MAX_BODY_BYTES,
  OTEL_TRACES_PATH,
} from './otel-receiver.js'
import type { ExposedToolsPlan } from './tool-args.js'

export type {
  BridgeParkedCall,
  BridgeToolResult,
  McpToolBridgeOptions,
  OtelBridgeConfig,
  OtelUsageSample,
  ScopeBridgeDiagnostic,
  ToolsListedDiagnostic,
}
export { AGY_BRIDGE_ERROR, BRIDGE_AUTH_HEADER, BRIDGE_MCP_SERVER_NAME, BRIDGE_SESSION_HEADER, matchesBridgeToken }

function writeJsonRpcError(res: ServerResponse, statusCode: number, message: string): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }))
}

export class McpToolBridge implements AsyncDisposable {
  readonly #requestedPort: number
  readonly #otelBodyTimeoutMs: number
  readonly #onError: ((context: string, error: unknown) => void) | undefined
  readonly #scopes: BridgeScopeManager
  readonly #otelToken = randomBytes(32).toString('hex')
  readonly #otelListeners = new Set<(sample: OtelUsageSample) => void>()
  readonly #deferredCloses = new Map<ReturnType<typeof setImmediate>, HttpChannel[]>()
  readonly #closingChannels = new Set<Promise<void>>()
  readonly #activeMcpResponses = new Set<Promise<void>>()
  #http: Server | undefined
  #starting: Promise<void> | undefined
  #closing: Promise<void> | undefined
  #bound = false
  #closed = false
  #address: string | undefined
  #otelEndpoint: string | undefined

  constructor(options: McpToolBridgeOptions = {}) {
    this.#requestedPort = options.port ?? 0
    this.#otelBodyTimeoutMs = options.otelBodyTimeoutMs ?? OTEL_BODY_TIMEOUT_MS
    this.#onError = options.onError
    this.#scopes = new BridgeScopeManager({
      ...(options.token === undefined ? {} : { defaultToken: options.token }),
      ...(options.onToolsListed ? { onToolsListed: options.onToolsListed } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      onCloseChannels: (channels) => this.#deferCloseChannels(channels),
    })
  }

  get url(): string | undefined {
    return this.#address
  }
  get listening(): boolean {
    return this.#bound
  }
  get requestTimeout(): number | undefined {
    return this.#http?.requestTimeout
  }
  get otelConfig(): OtelBridgeConfig | undefined {
    return this.#otelEndpoint ? { endpoint: this.#otelEndpoint, token: this.#otelToken } : undefined
  }

  /** 订阅通过 `/v1/traces` 接收到的 `antigravity.gen_ai.usage` 实时用量样本；返回退订函数。 */
  onOtelUsage(listener: (sample: OtelUsageSample) => void): () => void {
    this.#otelListeners.add(listener)
    return () => {
      this.#otelListeners.delete(listener)
    }
  }

  tokenFor(owner = DEFAULT_SCOPE_OWNER): string {
    return this.#scopes.tokenFor(owner)
  }

  /** 订阅指定对话作用域的 park 事件；返回退订函数。 */
  onParked(
    ownerOrListener: string | ((call: BridgeParkedCall) => void),
    maybeListener?: (call: BridgeParkedCall) => void,
  ): () => void {
    const owner = typeof ownerOrListener === 'string' ? ownerOrListener : DEFAULT_SCOPE_OWNER
    const listener = typeof ownerOrListener === 'function' ? ownerOrListener : maybeListener!
    return this.#scopes.onParked(owner, listener)
  }

  publishTools(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    this.#scopes.registerTools(tools, owner, true)
  }

  /** 暴露给 `agy` 的实际 MCP 工具清单（溢出时含合成路由工具 `dsh_call_tool`），供权限识别放行使用。 */
  exposedToolSchemas(owner = DEFAULT_SCOPE_OWNER): readonly ToolSchema[] {
    return this.#scopes.exposedToolSchemas(owner)
  }

  exposedToolNames(owner = DEFAULT_SCOPE_OWNER): string[] {
    return this.#scopes.exposedToolNames(owner)
  }

  exposedToolsPlan(owner = DEFAULT_SCOPE_OWNER): ExposedToolsPlan {
    return this.#scopes.exposedToolsPlan(owner)
  }

  hasScope(owner: string): boolean {
    return this.#scopes.hasScope(owner)
  }

  /** 检查指定作用域当前工具目录是否已被上游 MCP 客户端成功拉取（`tools/list`）。 */
  hasListedCurrentTools(owner = DEFAULT_SCOPE_OWNER): boolean {
    return this.#scopes.hasListedCurrentTools(owner)
  }

  /** 返回指定作用域的桥接连接与 HTTP 观测快照（供预载未就绪告警排障）。 */
  scopeDiagnostics(owner = DEFAULT_SCOPE_OWNER): ScopeBridgeDiagnostic | undefined {
    return this.#scopes.scopeDiagnostics(owner)
  }

  /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
  beginRound(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    this.#scopes.beginRound(tools, owner)
  }

  /** 复用已有 ACP 会话：仅刷新该作用域的工具目录，保留 token 与既有 MCP 通道。 */
  activateRound(tools: readonly ToolSchema[], owner: string): boolean {
    return this.#scopes.activateRound(tools, owner)
  }

  /** 作废指定作用域的凭证、挂起调用与 HTTP 通道（不触碰其他对话）。 */
  invalidateScope(owner: string, reason: string): void {
    this.#scopes.invalidateScope(owner, reason)
  }

  /** 彻底释放指定对话作用域及其全部 HTTP 通道。 */
  releaseScope(owner: string): void {
    this.#scopes.releaseOwner(owner)
  }

  acpRegistration(owner = DEFAULT_SCOPE_OWNER): AcpMcpServer[] {
    if (!this.#address) {
      throw new Error(`${AGY_BRIDGE_ERROR.NOT_LISTENING}: MCP 桥尚未监听，无法生成 ACP 注册信息`)
    }
    const scope = this.#scopes.getOrCreateScope(owner)
    return [
      {
        type: 'http',
        name: BRIDGE_MCP_SERVER_NAME,
        url: this.#address,
        headers: [{ name: BRIDGE_AUTH_HEADER, value: `Bearer ${scope.token}` }],
      },
    ]
  }

  hasPending(callId: string): boolean {
    return this.#scopes.hasPending(callId)
  }

  deliverResults(results: readonly BridgeToolResult[]): Promise<void> {
    return this.#scopes.deliverResults(results)
  }

  resetPending(reason: string, owner?: string): void {
    this.#scopes.cancelPending(reason, owner)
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
    if (this.#closing) return this.#closing
    this.#closed = true
    this.#scopes.markClosed()
    this.#closing = this.#doClose()
    return this.#closing
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  /* ── 内部实现 ────────────────────────────────────────────────────── */

  async #doClose(): Promise<void> {
    if (this.#starting) await this.#starting.catch(() => undefined)
    this.#scopes.cancelPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`)
    if (this.#activeMcpResponses.size > 0) {
      // 等待活跃 POST /mcp（含已 settle 的 tools/call）响应刷出到客户端（最多 100ms），避免 closeAllConnections 抢先断链。
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([...this.#activeMcpResponses]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 100)
          timer.unref?.()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
    }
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
    this.#scopes.cancelPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`)
    channels.push(...this.#scopes.drainAllForClose())
    await Promise.allSettled([
      ...channels.map((channel) => this.#closeChannelQuietly(channel)),
      ...this.#closingChannels,
    ])
    this.#otelListeners.clear()
    this.#otelEndpoint = undefined
    this.#address = undefined
    this.#bound = false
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

  #deferCloseChannels(channels: HttpChannel[]): void {
    // cancelPending() 先 resolve 挂起的 MCP handler；推迟到下一轮再关闭旧传输，
    // 让错误响应有机会写回客户端，同时凭证与 scope 仍在当前轮立即失效。
    const timer = setImmediate(() => {
      this.#deferredCloses.delete(timer)
      for (const channel of channels) void this.#trackChannelClose(channel)
    })
    this.#deferredCloses.set(timer, channels)
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (pathname === OTEL_TRACES_PATH) {
      await handleOtelTracesRequest(req, res, {
        token: this.#otelToken,
        unauthorizedMessage: AGY_BRIDGE_ERROR.UNAUTHORIZED,
        maxBytes: OTEL_MAX_BODY_BYTES,
        timeoutMs: this.#otelBodyTimeoutMs,
        listeners: this.#otelListeners,
        ...(this.#onError ? { onError: this.#onError } : {}),
      })
      return
    }
    const scope = this.#scopes.resolveScopeByAuth(req.headers[BRIDGE_AUTH_HEADER])
    if (!scope) {
      this.#onError?.(
        'HTTP 401 鉴权拒绝',
        new Error(
          `method=${req.method ?? '?'} hasAuth=${Boolean(req.headers[BRIDGE_AUTH_HEADER])} hasSession=${Boolean(req.headers[BRIDGE_SESSION_HEADER])}`,
        ),
      )
      writeJsonRpcError(res, 401, AGY_BRIDGE_ERROR.UNAUTHORIZED)
      return
    }
    let channel: HttpChannel | undefined
    const sessionId = req.headers[BRIDGE_SESSION_HEADER]
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      channel = scope.sessions.get(sessionId)
      if (!channel) {
        this.#scopes.recordScopeHttp(scope, req.method, 404)
        this.#onError?.(
          'HTTP 404 未知 MCP 会话',
          new Error(`owner=${scope.owner} method=${req.method ?? '?'} sessionId=${sessionId.slice(0, 12)}`),
        )
        writeJsonRpcError(res, 404, `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: 未知的 MCP 会话`)
        return
      }
    } else {
      channel = await this.#createHttpChannel(scope)
      if (this.#closed || !scope.valid || channel.generation !== scope.generation) {
        this.#scopes.recordScopeHttp(scope, req.method, 401)
        this.#onError?.(
          'HTTP 401 通道初始化期间作用域已失效',
          new Error(`owner=${scope.owner} method=${req.method ?? '?'} closed=${this.#closed}`),
        )
        await this.#closeChannelQuietly(channel)
        writeJsonRpcError(res, 401, this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNAUTHORIZED)
        return
      }
    }
    const responseDone =
      req.method === 'POST'
        ? new Promise<void>((resolve) => {
            if (res.writableEnded || res.destroyed) {
              resolve()
              return
            }
            const done = () => {
              res.off('finish', done)
              res.off('close', done)
              resolve()
            }
            res.once('finish', done)
            res.once('close', done)
          })
        : undefined
    if (responseDone) {
      this.#activeMcpResponses.add(responseDone)
      void responseDone.finally(() => {
        this.#activeMcpResponses.delete(responseDone)
      })
    }
    try {
      await channel.transport.handleRequest(req, res)
      this.#scopes.recordScopeHttp(scope, req.method, res.statusCode)
      if (res.statusCode >= 400) {
        this.#onError?.(
          `HTTP ${res.statusCode} MCP 请求异常`,
          new Error(`owner=${scope.owner} method=${req.method ?? '?'} status=${res.statusCode}`),
        )
      }
    } catch (error) {
      this.#onError?.('MCP transport 处理失败', error)
      if (!res.headersSent) {
        res.statusCode = 500
        res.end()
      }
      this.#scopes.recordScopeHttp(scope, req.method, res.statusCode || 500)
    } finally {
      const stale = this.#closed || !scope.valid || channel.generation !== scope.generation
      if (stale) {
        const activeId = channel.transport.sessionId
        if (activeId && scope.sessions.get(activeId) === channel) {
          scope.sessions.delete(activeId)
        }
        if (responseDone && !res.writableEnded && !res.destroyed) {
          // 响应流仍在将已 settle 的错误结果刷回客户端，待刷完后再关闭通道，同时立刻从 scope.sessions 摘除防僵尸复用。
          void responseDone.then(() => this.#trackChannelClose(channel))
        } else {
          await this.#closeChannelQuietly(channel)
        }
      } else if (!channel.transport.sessionId) {
        await this.#closeChannelQuietly(channel)
      }
    }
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

  #createServer(scope: BridgeScope, generation: number): McpServer {
    const server = new McpServer(
      { name: BRIDGE_MCP_SERVER_NAME, version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    )
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.#scopes.listToolsForScope(scope, generation),
    }))
    server.server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
      this.#scopes.parkCall(
        scope,
        request.params.name,
        request.params.arguments,
        generation,
        extra?.sendNotification ? (notification) => extra.sendNotification(notification) : undefined,
        extra?.signal,
      ),
    )
    return server
  }
}
