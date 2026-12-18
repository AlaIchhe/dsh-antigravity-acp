/**
 * 私有 loopback MCP 桥公共常量、类型契约与鉴权辅助。
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { AGY_BRIDGE_ERROR, type AgyBridgeErrorCode } from '../core/errors.js'
import { timingSafeTokenEqual } from '../core/guards.js'

export { AGY_BRIDGE_ERROR, type AgyBridgeErrorCode }

export const BRIDGE_MCP_SERVER_NAME = 'dsh-tools'
export const BRIDGE_AUTH_HEADER = 'authorization'
export const BRIDGE_SESSION_HEADER = 'mcp-session-id'

export function matchesBridgeToken(header: string | string[] | undefined, token: string): boolean {
  return timingSafeTokenEqual(`Bearer ${token}`, header)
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

export interface ScopeBridgeDiagnostic {
  readonly owner: string
  readonly valid: boolean
  readonly generation: number
  readonly toolsVersion: number
  readonly lastListedVersion: number | undefined
  readonly sessionCount: number
  readonly httpRequests: number
  readonly lastHttpStatus: number | undefined
  readonly lastHttpMethod: string | undefined
}

export interface McpToolBridgeOptions {
  port?: number
  token?: string
  otelBodyTimeoutMs?: number
  onToolsListed?: (diag: ToolsListedDiagnostic) => void
  onError?: (context: string, error: unknown) => void
}
