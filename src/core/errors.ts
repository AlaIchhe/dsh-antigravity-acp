/**
 * 统一错误码注册表与结构化错误基类。
 *
 * 集中收敛全仓 link / bridge / adapter / turn / routing / runtime 错误码，
 * 消除散落的裸字符串字面量与重复常量定义，全链路保留 `cause`。
 */
import { isRecord } from '../shared/guards.js'

export const AGY_LINK_ERROR = {
  PROTOCOL_VIOLATION: 'AGY_PROTOCOL_VIOLATION',
  LINK_CLOSED: 'AGY_LINK_CLOSED',
  HANDSHAKE_TIMEOUT: 'AGY_HANDSHAKE_TIMEOUT',
  REQUEST_TIMEOUT: 'AGY_REQUEST_TIMEOUT',
  REQUEST_ABORTED: 'AGY_REQUEST_ABORTED',
  PROMPT_TIMEOUT: 'AGY_PROMPT_TIMEOUT',
  SESSION_NOT_FOUND: 'AGY_SESSION_NOT_FOUND',
  AGENT_REFUSED: 'AGY_AGENT_REFUSED',
  AGENT_ERROR: 'AGY_AGENT_ERROR',
} as const

export type AgyLinkErrorCode = (typeof AGY_LINK_ERROR)[keyof typeof AGY_LINK_ERROR]

export const AGY_BRIDGE_ERROR = {
  BRIDGE_CLOSED: 'AGY_BRIDGE_CLOSED',
  INVALID_CALL_ID: 'AGY_INVALID_CALL_ID',
  SCOPE_MISSING: 'AGY_SCOPE_MISSING',
  CALL_NOT_FOUND: 'AGY_CALL_NOT_FOUND',
  TOOL_CALL_TIMEOUT: 'AGY_TOOL_CALL_TIMEOUT',
} as const

export type AgyBridgeErrorCode = (typeof AGY_BRIDGE_ERROR)[keyof typeof AGY_BRIDGE_ERROR]

export const AGY_ADAPTER_ERROR = {
  SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
  IMAGE_UNAVAILABLE: 'AGY_IMAGE_UNAVAILABLE',
} as const

export type AgyAdapterErrorCode = (typeof AGY_ADAPTER_ERROR)[keyof typeof AGY_ADAPTER_ERROR]

export const AGY_TURN_ERROR = {
  PROMPT_TIMEOUT: AGY_LINK_ERROR.PROMPT_TIMEOUT,
  ABORTED: 'ABORTED',
  REFUSED: AGY_LINK_ERROR.AGENT_REFUSED,
  STOP_REASON: 'AGY_STOP_REASON',
  PERMISSION_DENIED: 'AGY_PERMISSION_DENIED',
  MODEL_NOT_FOUND: 'AGY_MODEL_NOT_FOUND',
  RESOURCE_EXHAUSTED: 'AGY_RESOURCE_EXHAUSTED',
  QUOTA_EXHAUSTED: 'QUOTA',
  NO_PENDING_TOOL_CALL: 'AGY_NO_PENDING_TOOL_CALL',
  UNSUPPORTED_CONTENT: 'UNSUPPORTED_CONTENT',
  UNEXPECTED: 'AGY_UNEXPECTED',
} as const

export type AgyTurnErrorCode = (typeof AGY_TURN_ERROR)[keyof typeof AGY_TURN_ERROR]

export const AGY_ROUTING_ERROR = {
  EFFORT_UNSUPPORTED: 'AGY_EFFORT_UNSUPPORTED',
  MODEL_SELECTION_FAILED: 'AGY_MODEL_SELECTION_FAILED',
  MODEL_SELECTION_MISMATCH: 'AGY_MODEL_SELECTION_MISMATCH',
} as const

export type AgyRoutingErrorCode = (typeof AGY_ROUTING_ERROR)[keyof typeof AGY_ROUTING_ERROR]

export const AGY_RUNTIME_ERROR = {
  PROXY_INVALID: 'AGY_PROXY_INVALID',
  BINARY_MISSING: 'AGY_BINARY_MISSING',
  BINARY_INVALID: 'AGY_BINARY_INVALID',
  CLI_AUTH_REQUIRED: 'AGY_CLI_AUTH_REQUIRED',
  CLI_FAILED: 'AGY_CLI_FAILED',
  CLI_INSTALL_FAILED: 'AGY_CLI_INSTALL_FAILED',
  CLI_SETTINGS_ISOLATION_FAILED: 'AGY_CLI_SETTINGS_ISOLATION_FAILED',
} as const

export type AgyRuntimeErrorCode = (typeof AGY_RUNTIME_ERROR)[keyof typeof AGY_RUNTIME_ERROR]

export class AgyError<TCode extends string = string> extends Error {
  readonly code: TCode

  constructor(code: TCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
    this.code = code
  }
}

export class BridgeError extends AgyError<AgyBridgeErrorCode> {
  constructor(code: AgyBridgeErrorCode, message: string, options?: ErrorOptions) {
    super(code, message, options)
  }
}

export function readErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  const direct = error.code
  if (typeof direct === 'string' && direct.length > 0) return direct
  const failure = error.failure
  if (isRecord(failure) && typeof failure.code === 'string' && failure.code.length > 0) {
    return failure.code
  }
  return undefined
}
