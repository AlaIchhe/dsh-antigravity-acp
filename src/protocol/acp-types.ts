/**
 * ACP v1 协议层公共类型、错误模型与客户端元数据定义。
 *
 * 集中收敛 `@agentclientprotocol/sdk` 的类型导出、本包 `AGY_*` 协议错误码、
 * 入站回调契约、请求超时控制器、启动参数形状与缓存包版本读取，
 * 避免 `protocol` 子模块对 `bridge` 产生反向依赖。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { isRecord } from '../core/guards.js'
import type { SubprocessOtelEnvConfig } from '../runtime/process-env.js'
import type { ProxySettings } from '../runtime/proxy.js'

export type {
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
}
export { PROTOCOL_VERSION }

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

export type AgyLinkErrorCode = (typeof AGY_LINK_ERROR)[keyof typeof AGY_LINK_ERROR]

/** ACP / JSON-RPC 标准资源不存在错误码（`agy 1.5.20+` 对失效或跨应用会话返回 `-32002`）。 */
export const ACP_JSONRPC_RESOURCE_NOT_FOUND = -32002

/** JSON-RPC 2.0 错误对象线缆结构。 */
export interface JsonRpcErrorDetail {
  code: number
  message: string
  data?: unknown
}

/** JSON-RPC 2.0 响应帧宽容视图（供内部响应解析使用）。 */
export interface JsonRpcResponseWire {
  jsonrpc?: string
  id: JsonRpcId
  result?: unknown
  error?: unknown
}

/** 带 id 但缺少合法 result/error 字段的畸形帧视图。 */
export interface JsonRpcMalformedFrame {
  id?: JsonRpcId | null
}

export class AgentLinkError extends Error {
  /** AGY_* 机器错误码。 */
  public readonly code: string
  /** 对端返回的 JSON-RPC 错误细节（AGY_AGENT_REFUSED 时存在）。 */
  public readonly jsonRpc?: JsonRpcErrorDetail

  constructor(code: string, message: string, options?: { cause?: unknown; jsonRpc?: JsonRpcErrorDetail }) {
    super(message, options)
    this.name = 'AgentLinkError'
    this.code = code
    this.jsonRpc = options?.jsonRpc
  }
}

export function isResourceNotFoundError(error: unknown): boolean {
  return (
    error instanceof AgentLinkError &&
    error.code === AGY_LINK_ERROR.AGENT_REFUSED &&
    error.jsonRpc?.code === ACP_JSONRPC_RESOURCE_NOT_FOUND
  )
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
  onRequestPermission?(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> | RequestPermissionResponse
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

/** 官方 ACP server 环境变量构造选项（使用 `SubprocessOtelEnvConfig` 解耦 `bridge` 层）。 */
export interface OfficialAgentEnvOptions {
  binaryDir: string
  tmpDir: string
  proxy?: ProxySettings | undefined
  otel?: SubprocessOtelEnvConfig | undefined
  homeDir?: string
  forceFileTokenStorage?: boolean
  disableAutoUpdate?: boolean
  parent?: NodeJS.ProcessEnv
}

/** 经 `ctx.subprocess` 启动官方 ACP server 的选项。 */
export interface LaunchAcpAgentOptions {
  executable: string
  extraArgs?: readonly string[]
  cwd?: string
  tmpDir: string
  proxy?: ProxySettings | undefined
  /** 可选：本地 loopback OTel `/v1/traces` 接收配置。 */
  otel?: SubprocessOtelEnvConfig | undefined
  /** 隔离账号目录；系统账号省略。 */
  homeDir?: string
  /** 隔离账号开启文件凭据隔离，防止静默退回 OS 钥匙串（传入 `homeDir` 时已自动启用）。 */
  forceFileTokenStorage?: boolean
  signal?: AbortSignal
}

let cachedPackageVersion: string | undefined

/** 读本包 package.json 的版本（src 与 dist 到它的相对路径一致，结果缓存）；读不到不影响启动。 */
export function readPackageVersion(): string {
  if (cachedPackageVersion !== undefined) return cachedPackageVersion
  try {
    const file = fileURLToPath(new URL('../../package.json', import.meta.url))
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const version = isRecord(parsed) ? parsed.version : undefined
    cachedPackageVersion = typeof version === 'string' && version.length > 0 ? version : '0.0.0'
  } catch {
    cachedPackageVersion = '0.0.0'
  }
  return cachedPackageVersion
}

/** 官方 client 实现信息（initialize 上报）。 */
export const AGY_CLIENT_INFO: Implementation = {
  name: 'dsh-bundle-antigravity-acp',
  version: readPackageVersion(),
}

/** 向官方 agent 声明的 client 能力：一律关闭，工具全走私有 MCP 桥回到 DSH。 */
export const AGY_CLIENT_CAPABILITIES: ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
}

/**
 * 畸形帧的诊断预览：只用于定位，不进入模型上下文。
 *
 * 截断长度并压成单行，避免把一条超大/多行的坏消息整段写进日志。
 * 环形引用等序列化异常也在这里兜住。
 */
export function safeMessagePreview(message: unknown): string {
  try {
    return JSON.stringify(message).slice(0, 200)
  } catch {
    return '<无法序列化的消息>'
  }
}
