/**
 * ACP v1 stdio 客户端链接层（原创实现）。
 *
 * 以官方 `@agentclientprotocol/sdk` 的 transport 原语（`ndJsonStream`、
 * `Stream`、JSON-RPC 消息类型与 schema 类型）为基础，自写客户端侧的
 * 请求多路复用、超时/取消、通知分发与协议方法封装。SDK 1.4.0 的高层
 * `ClientApp` 面向一次性 `connectWith` 工作流，不适合长生命周期 adapter，
 * 因此不复用其连接编排，仅用其帧协议原语与类型。
 *
 * 进程启动不在此文件内触碰 child_process：stdio 通道由调用方注入
 * （生产路径经宿主注入的 ctx.subprocess，测试路径注入 fake 双向流）。
 */
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Writable, Readable } from 'node:stream'
import { PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  AnyMessage,
  AnyNotification,
  AnyRequest,
  AnyResponse,
  CancelNotification,
  ClientCapabilities,
  ForkSessionRequest,
  ForkSessionResponse,
  Implementation,
  InitializeRequest,
  InitializeResponse,
  JsonRpcId,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  Stream,
} from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { OtelBridgeConfig } from '../bridge/otel-receiver.js'
import type { ProxySettings } from '../runtime/proxy.js'
import { buildSubprocessEnv } from '../runtime/process-env.js'

/** 本包原创协议层错误码（AGY_* 前缀命名体系）。 */
export const AGY_LINK_ERROR = {
  /** 子进程启动失败或 stdio 形状不符合预期。 */
  LAUNCH_FAILED: 'AGY_LAUNCH_FAILED',
  /** initialize 握手超时。 */
  HANDSHAKE_TIMEOUT: 'AGY_HANDSHAKE_TIMEOUT',
  /** 普通请求等待响应超时。 */
  REQUEST_TIMEOUT: 'AGY_REQUEST_TIMEOUT',
  /** 链接已关闭后再发起请求，或链接对端断开。 */
  LINK_CLOSED: 'AGY_LINK_CLOSED',
  /**
   * 收到无法路由/结构非法的消息。
   *
   * 单帧畸形只丢弃并通过 `onProtocolViolation` 留痕，不再以此码关闭链路；
   * 保留该码供诊断与既有调用方识别语义。
   */
  PROTOCOL_VIOLATION: 'AGY_PROTOCOL_VIOLATION',
  /** 对端以 JSON-RPC error 显式拒绝。 */
  AGENT_REFUSED: 'AGY_AGENT_REFUSED',
  /** 未完成 initialize 就调用会话方法。 */
  NOT_INITIALIZED: 'AGY_NOT_INITIALIZED',
  INCOMPATIBLE_PROTOCOL: 'AGY_INCOMPATIBLE_PROTOCOL',
  UNSUPPORTED_CAPABILITY: 'AGY_UNSUPPORTED_CAPABILITY',
} as const

/** ACP / JSON-RPC 标准资源不存在错误码（`agy 1.5.20+` 对失效或跨应用会话返回 `-32002`）。 */
export const ACP_JSONRPC_RESOURCE_NOT_FOUND = -32002

export function isResourceNotFoundError(error: unknown): boolean {
  return error instanceof AgentLinkError
    && error.code === AGY_LINK_ERROR.AGENT_REFUSED
    && error.jsonRpc?.code === ACP_JSONRPC_RESOURCE_NOT_FOUND
}

export class AgentLinkError extends Error {
  /** AGY_* 机器错误码。 */
  public readonly code: string
  /** 对端返回的 JSON-RPC 错误细节（AGY_AGENT_REFUSED 时存在）。 */
  public readonly jsonRpc?: { code: number; message: string; data?: unknown }

  constructor(code: string, message: string, options?: { cause?: unknown; jsonRpc?: { code: number; message: string; data?: unknown } }) {
    super(message, options)
    this.name = 'AgentLinkError'
    this.code = code
    this.jsonRpc = options?.jsonRpc
  }
}

export interface AgentLinkHandlers {
  /**
   * `session/update` 通知回调（流式 chunk、工具调用、计划等）。
   * 上层在此挂点上把 ACP 更新映射为 DSH StreamChunk。
   */
  onSessionUpdate?(notification: SessionNotification): void | Promise<void>
  /**
   * `session/request_permission` 入站请求处理（agent 请用户授权工具调用）。
   * 返回值作为响应发回 agent。
   */
  onRequestPermission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse> | RequestPermissionResponse
  /**
   * 其余 agent→client 方法（`fs/*`、`terminal/*`、`session/create_elicitation` 等，
   * 即 clientCapabilities 未声明支持的原生能力）的入站观测点。没有注册该回调时按原样回
   * method-not-found；注册后先回调再照旧回错误响应，便于上层在同一次交互里记录
   * 「非预期原生活动」并终止回合。
   */
  onUnexpectedAgentRequest?(method: string, request: AnyRequest): void | Promise<void>
  /**
   * 收到无法路由的 JSON-RPC 消息（对端 bug 或版本漂移）。
   *
   * 该帧被丢弃，链路与在途请求都不受影响；回调只用于留痕。
   */
  onProtocolViolation?(detail: string): void
}

export interface AgentLinkOptions {
  /** 已连接的 JSON-RPC 双向流（可来自子进程 stdio 或测试 fake）。 */
  stream: Stream
  /** initialize 时上报的客户端信息。 */
  clientInfo?: Implementation
  /** 单请求默认超时（毫秒）。 */
  requestTimeoutMs?: number
  /** initialize 握手专用超时（毫秒）。 */
  handshakeTimeoutMs?: number
  handlers?: AgentLinkHandlers
  /** 关闭仅等待有界时间；进程回收仍由宿主负责。 */
  closeTimeoutMs?: number
}

/** 在途请求的活跃超时控制器：用于长耗时流式 RPC（如 session/prompt）按进展续期与等待工具期间暂停。 */
export interface RequestTimerControl {
  /** 收到对端进展时重置超时计时（暂停期间无操作）。 */
  touch(): void
  /** 等待宿主执行工具期间暂停超时计时。 */
  pause(): void
  /** 工具结果回喂对端后恢复超时计时并从头起算。 */
  resume(): void
}

export interface AgentLinkRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** 请求登记后立即同步回调，提供活跃续期/暂停控制器。 */
  onTimerControl?: (control: RequestTimerControl) => void
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | undefined
  method: string
  paused: boolean
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000

/**
 * 畸形帧的诊断预览：只用于定位，不进入模型上下文。
 *
 * 截断长度并压成单行，避免把一条超大/多行的坏消息整段写进日志。
 * 环形引用等序列化异常也在这里兜住。
 */
function safeMessagePreview(message: unknown): string {
  try {
    return JSON.stringify(message).slice(0, 200)
  } catch {
    return '<无法序列化的消息>'
  }
}

/** 官方 client 实现信息（initialize 上报）。 */
export const AGY_CLIENT_INFO: Implementation = { name: 'dsh-bundle-antigravity-acp', version: readPackageVersion() }

/** 向官方 agent 声明的 client 能力：一律关闭，工具全走私有 MCP 桥回到 DSH。 */
export const AGY_CLIENT_CAPABILITIES: ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
}

/** 读本包 package.json 的版本（src 与 dist 到它的相对路径一致）；读不到不影响启动。 */
function readPackageVersion(): string {
  try {
    const file = fileURLToPath(new URL('../../package.json', import.meta.url))
    const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && version.length > 0 ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * ACP v1 客户端链接。生命周期：new AgentLink({ stream }) → start() →
 * initialize() → 会话方法 … → close()。
 */
export class AgentLink {
  #stream: Stream
  #clientInfo?: Implementation
  #requestTimeoutMs: number
  #handshakeTimeoutMs: number
  #handlers: AgentLinkHandlers
  #closeTimeoutMs: number
  /** 无法路由的畸形帧只留痕并丢弃，不据此关闭链路（见 #route）。 */
  #onProtocolViolation: ((detail: string) => void) | undefined
  #closePromise?: Promise<void>

  #pending = new Map<JsonRpcId, PendingEntry>()
  #nextId = 1
  #closed = false
  #pumpPromise?: Promise<void>
  #initialized = false
  #initializeResponse?: InitializeResponse
  #boundSessionId: string | undefined
  /** 出站单例 writer：并发 #write 复用同一个 writer，避免重复 getWriter 撞锁。 */
  #writer?: WritableStreamDefaultWriter<AnyMessage>
  /** 入站单例 reader；close 时 cancel，保证 pump 可结束、close 可完成。 */
  #reader?: ReadableStreamDefaultReader<AnyMessage>

  constructor(options: AgentLinkOptions) {
    this.#stream = options.stream
    this.#clientInfo = options.clientInfo
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.#handlers = options.handlers ?? {}
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 250
    this.#onProtocolViolation = options.handlers?.onProtocolViolation
  }

  /** 链路是否已关闭（主动 close 或对端断流会置位）；已关闭的链路不可复用。 */
  get closed(): boolean {
    return this.#closed
  }

  /** 补齐或更新入站回调（共享链路复用时确保 adapter 回调挂载生效）。 */
  setHandlers(handlers: AgentLinkHandlers): void {
    this.#handlers = {
      ...this.#handlers,
      ...(handlers.onSessionUpdate ? { onSessionUpdate: handlers.onSessionUpdate } : {}),
      ...(handlers.onRequestPermission ? { onRequestPermission: handlers.onRequestPermission } : {}),
      ...(handlers.onUnexpectedAgentRequest ? { onUnexpectedAgentRequest: handlers.onUnexpectedAgentRequest } : {}),
      ...(handlers.onProtocolViolation ? { onProtocolViolation: handlers.onProtocolViolation } : {}),
    }
    if (handlers.onProtocolViolation) {
      this.#onProtocolViolation = handlers.onProtocolViolation
    }
  }

  /** 是否已完成 initialize。 */
  get initialized(): boolean {
    return this.#initialized
  }

  /** 最近一次 session/new 保存的会话 id；未创建时为 undefined。 */
  get sessionId(): string | undefined {
    return this.#boundSessionId
  }

  /**
   * worker2 补丁：保存的 initialize 响应。目录/能力观察需要读到协议版本与
   * agentCapabilities，且不得为此重发一次 initialize。
   */
  get initializeResponse(): InitializeResponse | undefined {
    return this.#initializeResponse
  }

  /** 启动入站消息泵。重复调用无副作用。 */
  start(): void {
    this.#pumpPromise ??= this.#pump()
  }

  async #pump(): Promise<void> {
    const reader = this.#stream.readable.getReader()
    this.#reader = reader
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        this.#route(value)
      }
    } catch (error) {
      // 本模块自己抛出的协议错误（例如单帧超限）保留原错误码与说明：把
      // 「对端吐了 64 MiB 以上的单帧」显示成通用的「链接关闭」会丢掉诊断。
      this.#rejectAllPending(error instanceof AgentLinkError
        ? error
        : new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 流读取失败，链接关闭', { cause: error }))
    } finally {
      reader.releaseLock()
      this.#closed = true
      this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭'))
    }
  }

  #route(message: AnyMessage): void {
    if ('method' in message) {
      if ('id' in message && message.id !== undefined) {
        void this.#routeInboundRequest(message as AnyRequest)
      } else {
        this.#routeNotification(message as AnyNotification)
      }
      return
    }
    if ('id' in message && ('result' in message || 'error' in message)) {
      this.#routeResponse(message as AnyResponse)
      return
    }
    // 带 id 却没有 result/error：这是「形状非法的响应」，而不是无关垃圾帧。
    // 命中在途请求时必须立即按协议违规拒绝它——丢弃会让那个请求白等到
    // requestTimeoutMs（默认 30s）才报超时。
    // 上面两个分支已把 AnyMessage 的联合类型窄到 never，这里按原始形状取值。
    // 带 method 的帧上面已归入请求/通知，所以到这里必然没有 method；此时若还带着
    // 我方 pending id，只可能是在回应那个请求（只是形状坏了）。不必再验证其它响应
    // 侧字段——那会漏掉「只有 id」这种最常见的畸形形态。
    const malformedId = (message as { id?: JsonRpcId | null }).id
    if (malformedId !== undefined && malformedId !== null) {
      const entry = this.#pending.get(malformedId)
      if (entry) {
        this.#pending.delete(malformedId)
        clearTimeout(entry.timer)
        entry.reject(new AgentLinkError(
          AGY_LINK_ERROR.PROTOCOL_VIOLATION,
          `ACP 响应缺少 result/error (${entry.method}): ${safeMessagePreview(message)}`,
        ))
        return
      }
    }
    // 单条畸形消息不足以判定整条链路失效：抛错会沿 #pump 关闭链路并让所有在途
    // 请求以 LINK_CLOSED 失败。这里只记录（截断、不含正文之外的材料）并丢弃这一帧，
    // 真正的断流仍由 `reader.read()` 的 done/异常路径处理。
    // 回调属于上层（adapter）逻辑，与 #routeNotification 一样必须隔离：它抛错会
    // 沿 #pump 重新把整条链路判死，正好抵消这条修复。
    try {
      this.#onProtocolViolation?.(`无法路由的 JSON-RPC 消息: ${safeMessagePreview(message)}`)
    } catch {
      // 留痕失败不影响丢弃该帧。
    }
  }

  async #routeInboundRequest(request: AnyRequest): Promise<void> {
    if (request.method === 'session/request_permission') {
      const handler = this.#handlers.onRequestPermission
      if (!handler) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: `本客户端未注册 session/request_permission 处理器（${AGY_LINK_ERROR.NOT_INITIALIZED}）` },
        }).catch(() => undefined)
        return
      }
      try {
        const outcome = await handler(request.params as RequestPermissionRequest)
        await this.#write({ jsonrpc: '2.0', id: request.id, result: outcome })
      } catch (cause) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: cause instanceof Error ? cause.message : String(cause) },
        }).catch(() => undefined)
      }
      return
    }
    // 其余 agent→client 方法本阶段未实现，回标准 method-not-found。
    // 先给可选观测回调一个机会（worker2 补丁）：它只旁路记录，不改变回包。
    // 观测回调出错不能让 agent 的请求永远得不到应答，也不能变成 unhandledRejection。
    try {
      await this.#handlers.onUnexpectedAgentRequest?.(request.method, request)
    } catch {
      // 仅旁路观测；照旧回 method-not-found。
    }
    await this.#write({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `未实现的入站请求方法: ${request.method}` },
    }).catch(() => undefined)
  }

  #routeNotification(notification: AnyNotification): void {
    if (notification.method !== 'session/update') return
    const handler = this.#handlers.onSessionUpdate
    if (!handler) return
    // 回调属于上层（adapter）逻辑：同步抛错会沿 #route → #pump 把整条链路判死，
    // 异步 reject 无人接会变成 unhandledRejection 终止宿主进程。两者都隔离在这里。
    try {
      const outcome = handler(notification.params as SessionNotification)
      if (outcome) void Promise.resolve(outcome).catch(() => undefined)
    } catch {
      // 单条通知处理失败不影响后续消息与在途请求。
    }
  }

  #routeResponse(response: AnyResponse): void {
    const entry = this.#pending.get(response.id)
    if (!entry) return
    this.#pending.delete(response.id)
    clearTimeout(entry.timer)
    const failure = (response as { error?: { code: number; message: string; data?: unknown } }).error
    if (failure) {
      entry.reject(
        new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, `ACP 请求被拒绝 (${entry.method}): ${failure.message}`, {
          jsonRpc: { code: failure.code, message: failure.message, data: failure.data },
        }),
      )
      return
    }
    entry.resolve((response as { result?: unknown }).result)
  }

  #rejectAllPending(error: AgentLinkError): void {
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#pending.clear()
  }

  async #write(message: AnyMessage): Promise<void> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭，无法写出消息')
    }
    // 单例 writer：WritableStream 只允许一个 writer，并发写必须复用。
    this.#writer ??= this.#stream.writable.getWriter()
    await this.#writer.write(message)
  }

  /** 发出一次请求并等待关联响应；超时同时发出协作式取消通知。 */
  async request<Response = unknown>(method: string, params: unknown, options: AgentLinkRequestOptions = {}): Promise<Response> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, `ACP 链路已关闭，无法发起请求 ${method}`)
    }
    // signal 在发起前就已中止：不发请求（否则会留下一个无人关心的在途请求）。
    if (options.signal?.aborted) {
      throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求被中止: ${method}`, { cause: options.signal.reason })
    }
    const id: JsonRpcId = this.#nextId++
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    let timerControl: RequestTimerControl | undefined
    const pending = new Promise<Response>((resolve, reject) => {
      const onTimeout = (): void => {
        const current = this.#pending.get(id)
        if (!current) return
        current.timer = undefined
        this.#pending.delete(id)
        // 协作式取消：JSON-RPC 标准的 $/cancel_request 通知（尽力而为）。
        void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
        reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求超时（${timeoutMs}ms）: ${method}`))
      }
      const entry: PendingEntry = {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: setTimeout(onTimeout, timeoutMs),
        method,
        paused: false,
      }
      this.#pending.set(id, entry)
      const arm = (): void => {
        if (!this.#pending.has(id)) return
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.timer = setTimeout(onTimeout, timeoutMs)
      }
      timerControl = {
        touch: () => {
          if (entry.paused || !this.#pending.has(id)) return
          arm()
        },
        pause: () => {
          if (!this.#pending.has(id)) return
          entry.paused = true
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
        },
        resume: () => {
          if (!this.#pending.has(id)) return
          entry.paused = false
          arm()
        },
      }
    })
    if (timerControl) options.onTimerControl?.(timerControl)
    // 写失败路径不会 await 这个 promise：先挂一个 no-op 处理器，保证任何时序下
    // 它的 rejection 都不会变成 unhandledRejection（那会终止宿主进程）。
    // 正常路径仍用 `await pending` 取到同一 rejection，语义不变。
    void pending.catch(() => undefined)
    let writeCompleted = false
    let writeFailed = false
    let abortedByCaller = false
    let raceSettled = false
    const abortHandler = () => {
      const entry = this.#pending.get(id)
      if (!entry) return
      abortedByCaller = true
      this.#pending.delete(id)
      clearTimeout(entry.timer)
      void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
      entry.reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求被中止: ${method}`, { cause: options.signal?.reason }))
    }
    options.signal?.addEventListener('abort', abortHandler, { once: true })
    try {
      const sent = this.#write({ jsonrpc: '2.0', id, method, params }).then(
        () => {
          writeCompleted = true
          return pending
        },
        (writeError) => {
          writeFailed = true
          // 若 request() 已先因调用方 abort 结束，则在写失败真正发生时补关已损坏链路；
          // 否则交由 catch 块关闭，避免 #rejectAllPending 抢先覆盖原始 writeError。
          if (raceSettled) void this.close()
          throw writeError
        },
      )
      // 防止 pending 先于 sent 结束（如调用方 abort）后，sent 自身再 reject 导致 unhandledRejection。
      void sent.catch(() => undefined)
      // 响应 deadline 同时覆盖管道 backpressure；不能先无限等待 write。
      return await Promise.race([sent, pending])
    } catch (error) {
      raceSettled = true
      // 写入是否已完整送达无法确认时，不允许复用这条连接。但「对端已经回过帧」
      // 本身就是送达证据：AGENT_REFUSED 与 PROTOCOL_VIOLATION 只可能来自收到的
      // 响应（哪怕形状非法）。不排除这两种时，一个畸形响应会在 write 尚未落定
      // 的时序下把链路误关掉，等于把这次修复又撤销了。
      const answeredByPeer = error instanceof AgentLinkError
        && (error.code === AGY_LINK_ERROR.AGENT_REFUSED || error.code === AGY_LINK_ERROR.PROTOCOL_VIOLATION)
      // 调用方单方 abort 时，ndJsonStream 内部按整行原子串行写出，不会破坏帧边界；
      // 仅在写出自身 reject 或非调用方中止（如超时）导致写出未完成时才关闭整条共享链路。
      const cancelledByCaller = abortedByCaller || (options.signal?.aborted === true)
      if (writeFailed || (!writeCompleted && !answeredByPeer && !cancelledByCaller)) void this.close()
      // 写出失败（对端断流、链路关闭）时 pending 条目没有人消费：必须当场摘除并
      // 清掉超时定时器，否则它会一直留在表里，定时器到期后写出多余的
      // $/cancel_request，并 reject 一个无人等待的 promise。
      const entry = this.#pending.get(id)
      if (entry) {
        this.#pending.delete(id)
        clearTimeout(entry.timer)
      }
      throw error
    } finally {
      options.signal?.removeEventListener('abort', abortHandler)
    }
  }

  /** 发出一条通知（无 id、无响应）。 */
  async notify(method: string, params: unknown): Promise<void> {
    await this.#write({ jsonrpc: '2.0', method, params })
  }

  /**
   * 握手：initialize。请求携带协议版本与客户端信息；握手专用超时触发
   * AGY_HANDSHAKE_TIMEOUT（区别于普通请求超时码）。
   */
  async initialize(params: Partial<InitializeRequest> = {}): Promise<InitializeResponse> {
    try {
      const response = await this.request<InitializeResponse>(
        'initialize',
        {
          protocolVersion: params.protocolVersion ?? PROTOCOL_VERSION,
          clientInfo: params.clientInfo ?? this.#clientInfo,
          ...params,
        },
        { timeoutMs: this.#handshakeTimeoutMs },
      )
      if (!response || response.protocolVersion !== PROTOCOL_VERSION) {
        void this.close()
        throw new AgentLinkError(AGY_LINK_ERROR.INCOMPATIBLE_PROTOCOL,
          `ACP 协议版本不兼容：客户端仅支持 ${PROTOCOL_VERSION}，服务端未返回相同版本`)
      }
      this.#initialized = true
      this.#initializeResponse = response
      return response
    } catch (error) {
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT) {
        throw new AgentLinkError(AGY_LINK_ERROR.HANDSHAKE_TIMEOUT, `ACP initialize 握手超时（${this.#handshakeTimeoutMs}ms）`, { cause: error })
      }
      throw error
    }
  }

  /** 创建会话并保存会话 id。 */
  async newSession(request: NewSessionRequest, options?: AgentLinkRequestOptions): Promise<NewSessionResponse> {
    this.#requireInitialized('session/new')
    this.#assertMcpCapabilities(request.mcpServers)
    const response = await this.request<NewSessionResponse>('session/new', request, options)
    this.#boundSessionId = response.sessionId
    return response
  }

  /** 设置会话配置选项（configId/value 形状按 ACP v1 schema）。 */
  async setConfigOption(params: SetSessionConfigOptionRequest, options?: AgentLinkRequestOptions): Promise<SetSessionConfigOptionResponse> {
    this.#requireInitialized('session/set_config_option')
    return this.request<SetSessionConfigOptionResponse>('session/set_config_option', params, options)
  }

  /**
   * `_meta.antigravity.systemPrompt.append`：agent 愿意把客户端给的 system prompt
   * 追加进它自己的系统提示。声明为 true 时，适配器不再把 system 编成文本块塞进
   * prompt，而是随 `session/new` 的 `_meta` 交过去（实测 1.5.10 生效）。
   */
  supportsSystemPromptAppend(): boolean {
    const meta = this.#initializeResponse?.agentCapabilities?._meta as
      { antigravity?: { systemPrompt?: { append?: unknown } } } | null | undefined
    return meta?.antigravity?.systemPrompt?.append === true
  }

  /**
   * `sessionCapabilities.resume`：支持轻量恢复。与 `session/load` 的区别是
   * resume 不重放历史，客户端不必再屏蔽入站 update。
   */
  supportsResumeSession(): boolean {
    const caps = this.#initializeResponse?.agentCapabilities as
      { sessionCapabilities?: { resume?: unknown } } | null | undefined
    const resume = caps?.sessionCapabilities?.resume
    return resume !== undefined && resume !== null
  }

  /** 轻量恢复已有会话（仅当 agent 声明 `sessionCapabilities.resume` 时可用）。 */
  async resumeSession(request: ResumeSessionRequest, options?: AgentLinkRequestOptions): Promise<ResumeSessionResponse> {
    this.#requireInitialized('session/resume')
    if (!this.supportsResumeSession()) {
      throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'ACP 服务端未声明 session/resume，无法轻量恢复会话')
    }
    this.#assertMcpCapabilities(request.mcpServers)
    const response = await this.request<ResumeSessionResponse>('session/resume', request, options)
    this.#boundSessionId = request.sessionId
    return response
  }

  /**
   * `sessionCapabilities.fork`：`agy 1.5.23+` 支持标准 ACP `session/fork`，
   * 可将已有会话直接分叉成新的活跃会话，无需重放历史。
   */
  supportsForkSession(): boolean {
    const caps = this.#initializeResponse?.agentCapabilities as
      { sessionCapabilities?: { fork?: unknown } } | null | undefined
    const fork = caps?.sessionCapabilities?.fork
    return fork !== undefined && fork !== null
  }

  /** 分叉已有会话（仅当 agent 声明 `sessionCapabilities.fork` 时可用）。 */
  async forkSession(request: ForkSessionRequest, options?: AgentLinkRequestOptions): Promise<ForkSessionResponse> {
    this.#requireInitialized('session/fork')
    if (!this.supportsForkSession()) {
      throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'ACP 服务端未声明 session/fork，无法免重放分叉会话')
    }
    this.#assertMcpCapabilities(request.mcpServers)
    const response = await this.request<ForkSessionResponse>('session/fork', request, options)
    this.#boundSessionId = response.sessionId
    return response
  }

  /** 设置会话模式（default / accept-edits / auto / plan 由 agent 声明）。 */
  async setMode(request: SetSessionModeRequest, options?: AgentLinkRequestOptions): Promise<SetSessionModeResponse> {
    this.#requireInitialized('session/set_mode')
    return this.request<SetSessionModeResponse>('session/set_mode', request, options)
  }

  /** 关闭一个会话，释放 agent 侧状态；失败原样抛给调用方决定是否忽略。 */
  async closeSession(sessionId: string = this.#boundSessionId ?? '', options?: AgentLinkRequestOptions): Promise<void> {
    this.#requireInitialized('session/close')
    if (!sessionId) return
    await this.request('session/close', { sessionId }, options)
    if (this.#boundSessionId === sessionId) this.#boundSessionId = undefined
  }

  /** 发送一轮用户 prompt；响应只含 stopReason，流式内容走 session/update。 */
  async prompt(params: PromptRequest, options?: AgentLinkRequestOptions): Promise<PromptResponse> {
    this.#requireInitialized('session/prompt')
    const capabilities = this.#initializeResponse?.agentCapabilities?.promptCapabilities
    for (const content of params.prompt) {
      const unsupported = content.type === 'image' ? capabilities?.image !== true
        : content.type === 'audio' ? capabilities?.audio !== true
          : content.type === 'resource' ? capabilities?.embeddedContext !== true : false
      if (unsupported) throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY,
        `ACP 服务端未声明 ${content.type} 输入支持`)
    }
    return this.request<PromptResponse>('session/prompt', params, options)
  }

  /** 取消会话当前回合（通知，无响应）。 */
  async cancel(sessionId: string = this.#boundSessionId ?? ''): Promise<void> {
    const payload: CancelNotification = { sessionId }
    await this.notify('session/cancel', payload)
  }

  #requireInitialized(operation: string): void {
    if (!this.#initialized) {
      throw new AgentLinkError(AGY_LINK_ERROR.NOT_INITIALIZED, `调用 ${operation} 前必须先完成 initialize`)
    }
  }

  /**
   * 校验客户端拟挂载的 HTTP / SSE MCP Server 是否被对端明确拒绝。
   *
   * 只按**明确否定**（`false`）拒绝：`agy 1.5.26+` 在默认单进程模式的 `initialize` 中已正式声明
   * `mcpCapabilities.http: true`，但 `agy 1.5.21–1.5.25` 省略该字段仍支持 HTTP MCP；
   * 把「未声明」当「不支持」会破坏旧版兼容性，仅在服务端明确返回 `http: false` / `sse: false` 时拦截。
   */
  #assertMcpCapabilities(mcpServers: NewSessionRequest['mcpServers'] | undefined): void {
    const mcpCapabilities = this.#initializeResponse?.agentCapabilities?.mcpCapabilities
    for (const server of mcpServers ?? []) {
      if ('type' in server && server.type === 'http' && mcpCapabilities?.http === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'ACP 服务端声明不支持 HTTP MCP，无法安全接入 DSH 工具')
      }
      if ('type' in server && server.type === 'sse' && mcpCapabilities?.sse === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'ACP 服务端声明不支持 SSE MCP')
      }
    }
  }

  /**
   * 关闭链接：拒绝所有在途请求、关闭出站流、等待入站泵结束。幂等。
   */
  async close(): Promise<void> {
    this.#closePromise ??= this.#closeBounded()
    return this.#closePromise
  }

  async #closeBounded(): Promise<void> {
    this.#closed = true
    this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭'))
    const closing = Promise.allSettled([
      this.#reader?.cancel(),
      this.#writer ? this.#writer.close() : this.#stream.writable.close(),
      this.#pumpPromise,
    ])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([closing, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#closeTimeoutMs) })])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/**
 * ACP 单帧上限（字节）。
 *
 * 对端若吐出一条永远不换行的超长行（畸形输出、二进制垃圾、被劫持的 stdout），
 * SDK 的行缓冲没有上限，内存会一路涨到宿主被杀。这里设一个远大于任何合法
 * 消息的上限（对齐社区 magpie / agy bridge 的 64 MiB 口径），超限即按协议
 * 违规让链路失败——有界 + 可诊断，而不是静默无界增长。
 */
export const ACP_MAX_FRAME_BYTES = 64 * 1024 * 1024

/**
 * 按 `\n` 统计当前未完成帧的累计长度，超限时让流报错（调用方据此关闭链路）。
 * `limitBytes` 可注入：生产用 {@link ACP_MAX_FRAME_BYTES}，测试用小上限验证边界。
 */
export function boundedFrameStream(source: ReadableStream<Uint8Array>, limitBytes: number = ACP_MAX_FRAME_BYTES): ReadableStream<Uint8Array> {
  let pending = 0
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let frameStart = 0
      for (let index = 0; index < chunk.byteLength; index += 1) {
        if (chunk[index] !== 0x0a) continue
        if (pending + (index - frameStart) > limitBytes) {
          controller.error(new AgentLinkError(
            AGY_LINK_ERROR.PROTOCOL_VIOLATION,
            `ACP 单帧超过上限（>${String(limitBytes)} 字节），判定协议违规并关闭链路`,
          ))
          return
        }
        frameStart = index + 1
        pending = 0
      }
      pending += chunk.byteLength - frameStart
      if (pending > limitBytes) {
        controller.error(new AgentLinkError(
          AGY_LINK_ERROR.PROTOCOL_VIOLATION,
          `ACP 单帧超过上限（>${String(limitBytes)} 字节），判定协议违规并关闭链路`,
        ))
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

/** 把由 ctx.subprocess 启动的子进程 stdio 包装成 ACP JSON-RPC 双向流。 */
export function agentStreamFromSubprocess(handle: SubprocessHandle): Stream {
  if (!handle.stdin || !handle.stdout) {
    throw new AgentLinkError(AGY_LINK_ERROR.LAUNCH_FAILED, '子进程 stdio 不完整（需要 stdin/stdout 均为 pipe），无法建立 ACP 链路')
  }
  const stdinWeb = Writable.toWeb(handle.stdin) as WritableStream<Uint8Array>
  const stdoutWeb = boundedFrameStream(Readable.toWeb(handle.stdout) as ReadableStream<Uint8Array>)
  return ndJsonStream(stdinWeb, stdoutWeb)
}

/** 委托统一子进程环境构造（供 ACP server 使用）。 */
export function officialAgentEnv(options: {
  binaryDir: string
  tmpDir: string
  proxy?: ProxySettings | undefined
  otel?: OtelBridgeConfig | undefined
  homeDir?: string
  forceFileTokenStorage?: boolean
  disableAutoUpdate?: boolean
  parent?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  return buildSubprocessEnv(options)
}

/** 经 ctx.subprocess 启动官方 ACP server（本文件不触碰 child_process）。 */
export function launchAcpAgent(
  subprocess: SubprocessRuntime,
  options: {
    executable: string
    extraArgs?: readonly string[]
    cwd?: string
    tmpDir: string
    proxy?: ProxySettings | undefined
    /** 可选：本地 loopback OTel `/v1/traces` 接收配置。 */
    otel?: OtelBridgeConfig | undefined
    /** 隔离账号目录；系统账号省略。 */
    homeDir?: string
    /** 隔离账号开启文件凭据隔离，防止静默退回 OS 钥匙串。 */
    forceFileTokenStorage?: boolean
    signal?: AbortSignal
  },
): SubprocessHandle {
  const executable = options.executable
  const binaryDir = dirname(executable)
  // 官方 zip 带 sibling（如 localharness_external.exe）。cwd 必须是二进制目录，
  // 否则 Windows 上进程立刻退出，stdout EOF，上层只会看到「ACP 链路已关闭」。
  const cwd = options.cwd ?? binaryDir
  return subprocess.spawn({
    argv: [executable, ...(options.extraArgs ?? [])],
    cwd,
    env: officialAgentEnv({
      binaryDir,
      tmpDir: options.tmpDir,
      proxy: options.proxy,
      ...(options.otel ? { otel: options.otel } : {}),
      disableAutoUpdate: true,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.forceFileTokenStorage ? { forceFileTokenStorage: true } : {}),
    }),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
    graceMs: 5_000,
    signal: options.signal,
  })
}
