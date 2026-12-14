/**
 * 私有 loopback MCP 桥公共常量、类型契约与鉴权辅助。
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { timingSafeTokenEqual } from '../core/guards.js'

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

export interface McpToolBridgeOptions {
  port?: number
  token?: string
  otelBodyTimeoutMs?: number
  onToolsListed?: (diag: ToolsListedDiagnostic) => void
  onError?: (context: string, error: unknown) => void
}
