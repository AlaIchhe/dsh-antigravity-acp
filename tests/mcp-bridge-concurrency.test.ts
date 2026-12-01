import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { AGY_BRIDGE_ERROR, McpToolBridge } from '../src/bridge/mcp-bridge.js'
import type { BridgeParkedCall } from '../src/bridge/mcp-bridge.js'
import { compactToolSchemas, MCP_TOOLS_SAFE_BUDGET_BYTES } from '../src/session/tool-args.js'

const READ_TOOL: ToolSchema = {
  name: 'read_note',
  description: 'Read a note by path',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string' } },
    required: ['file_path'],
  },
}

const bridges: McpToolBridge[] = []
const clients: Client[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined)
  for (const bridge of bridges.splice(0)) await bridge.close().catch(() => undefined)
})

async function connectClient(url: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  await client.connect(transport)
  clients.push(client)
  return client
}

describe('Plan A concurrent multi-scope McpToolBridge', () => {
  it('supports two conversations running concurrent tool calls and deliveries without interference', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    bridge.beginRound([READ_TOOL], 'conv-A::chat')
    bridge.beginRound([READ_TOOL], 'conv-B::chat')

    const parkedA: BridgeParkedCall[] = []
    const parkedB: BridgeParkedCall[] = []
    bridge.onParked('conv-A::chat', (call) => parkedA.push(call))
    bridge.onParked('conv-B::chat', (call) => parkedB.push(call))

    const clientA = await connectClient(bridge.url!, bridge.tokenFor('conv-A::chat'))
    const clientB = await connectClient(bridge.url!, bridge.tokenFor('conv-B::chat'))

    // 同时发起两个对话的工具调用
    const callA = clientA.callTool({ name: 'read_note', arguments: { file_path: 'a.txt' } })
    const callB = clientB.callTool({ name: 'read_note', arguments: { file_path: 'b.txt' } })

    await new Promise((r) => setTimeout(r, 30))
    expect(parkedA).toHaveLength(1)
    expect(parkedB).toHaveLength(1)
    expect(parkedA[0]!.arguments).toContain('a.txt')
    expect(parkedB[0]!.arguments).toContain('b.txt')

    // 取消 conv-A 不应影响 conv-B 的待回喂调用
    bridge.resetPending('A cancelled', 'conv-A::chat')
    const resA = await callA
    expect(resA.isError).toBe(true)
    expect(bridge.hasPending(parkedB[0]!.callId)).toBe(true)

    await bridge.deliverResults([{ callId: parkedB[0]!.callId, text: 'content-of-b', isError: false }])
    const resB = await callB
    expect(resB.isError).not.toBe(true)
    expect(JSON.stringify(resB.content)).toContain('content-of-b')
  })

  it('rejects calls missing required arguments immediately without parking', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound([READ_TOOL], 'conv-C::chat')

    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-C::chat', (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-C::chat'))
    const result = await client.callTool({ name: 'read_note', arguments: {} })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain(AGY_BRIDGE_ERROR.INVALID_ARGUMENTS)
    expect(parked).toHaveLength(0)
  })

  it('deduplicates concurrent start() calls and closes channels on invalidateScope()', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await Promise.all([bridge.start(), bridge.start(), bridge.start()])
    expect(bridge.listening).toBe(true)
    const boundUrl = bridge.url
    expect(boundUrl).toBeTruthy()
    await bridge.start()
    expect(bridge.url).toBe(boundUrl)

    bridge.beginRound([READ_TOOL], 'conv-D::chat')
    const client = await connectClient(boundUrl!, bridge.tokenFor('conv-D::chat'))
    bridge.invalidateScope('conv-D::chat', 'session invalidated')
    expect(bridge.hasScope('conv-D::chat')).toBe(false)
    await expect(client.callTool({ name: 'read_note', arguments: { file_path: 'x.txt' } })).rejects.toThrow()
  })

  it('compacts oversized MCP tool lists within safe budget while preserving schema structure and description params', async () => {
    const longProse = 'Detailed instructions for executing commands safely. '.repeat(25)
    const bashLike: ToolSchema = {
      name: 'bash',
      description: longProse,
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: longProse },
          command: { type: 'string', description: longProse },
          sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: longProse },
        },
        required: ['description', 'command'],
      },
    }
    // 小规模工具集不应被裁剪
    expect(compactToolSchemas([READ_TOOL, bashLike])).toEqual([READ_TOOL, bashLike])

    // 超出预算的大规模工具集（模拟 110 个工具，总字节 > 100 KB）应被压缩到安全预算内
    const oversized: ToolSchema[] = [
      bashLike,
      ...Array.from({ length: 109 }, (_, idx) => ({
        name: `extra_tool_${idx}`,
        description: `Tool ${idx}: ${'verbose description text '.repeat(18)}`,
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: `Target parameter ${idx}: ${'details '.repeat(20)}` },
          },
          required: ['target'],
        },
      })),
    ]
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(MCP_TOOLS_SAFE_BUDGET_BYTES)

    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound(oversized, 'conv-E::chat')

    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-E::chat'))
    const listed = await client.listTools()
    expect(listed.tools).toHaveLength(110)
    expect(Buffer.byteLength(JSON.stringify(listed.tools), 'utf8')).toBeLessThanOrEqual(MCP_TOOLS_SAFE_BUDGET_BYTES)

    const listedBash = listed.tools.find((t) => t.name === 'bash')
    expect(listedBash).toBeDefined()
    const props = (listedBash!.inputSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] }).properties
    expect(Object.keys(props ?? {})).toEqual(['description', 'command', 'sandbox_permissions'])
    expect(props?.sandbox_permissions?.enum).toEqual(['workspace-write', 'danger-full-access'])
    expect((listedBash!.inputSchema as { required?: string[] }).required).toEqual(['description', 'command'])
  })

  it('compacts deferLoading tools before touching core tool descriptions', () => {
    const coreTool: ToolSchema = {
      name: 'bash',
      description: 'Core shell execution tool with full instructions that must stay readable.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: 'Exact shell command to execute' } },
        required: ['command'],
      },
    }
    const deferredTools: ToolSchema[] = Array.from({ length: 40 }, (_, idx) => ({
      deferLoading: true as const,
      name: `deferred_plugin_${idx}`,
      description: `Verbose deferred tool ${idx}: ${'long plugin documentation text '.repeat(15)}`,
      parameters: {
        type: 'object',
        properties: { arg: { type: 'string', description: `Detailed deferred param ${idx}: ${'details '.repeat(15)}` } },
      },
    }))
    const all = [coreTool, ...deferredTools]
    const rawBytes = Buffer.byteLength(JSON.stringify(all), 'utf8')
    const coreBytes = Buffer.byteLength(JSON.stringify([coreTool]), 'utf8')
    // 选一个足够容纳完整 coreTool + 压缩后的 deferredTools、但小于 rawBytes 的预算
    const targetBudget = Math.max(25_000, Math.floor((rawBytes + coreBytes) / 2))
    const compacted = compactToolSchemas(all, { maxBytes: targetBudget, perToolOverheadBytes: 0 })
    const compactedCore = compacted.find((t) => t.name === 'bash')
    const compactedDeferred = compacted.find((t) => t.name === 'deferred_plugin_0')
    expect(compactedCore).toEqual(coreTool)
    expect(compactedDeferred!.description.length).toBeLessThan(deferredTools[0]!.description.length)
  })

  it('emits inline notifications/tools/list_changed on active tools/call stream when tools change mid-turn', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    const owner = 'conv-dynamic::chat'
    bridge.beginRound([READ_TOOL], owner)
    const parked: BridgeParkedCall[] = []
    bridge.onParked(owner, (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor(owner))
    let listChangedCount = 0
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount += 1
    })

    const initial = await client.listTools()
    expect(initial.tools.map((t) => t.name)).toEqual(['read_note'])

    const inFlight = client.callTool({ name: 'read_note', arguments: { file_path: 'doc.md' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(parked).toHaveLength(1)

    // 工具未变更时不推送 list_changed
    bridge.publishTools([READ_TOOL], owner)
    // 模拟加载 skill 后动态新增工具
    const dynamicTool: ToolSchema = {
      name: 'office_render',
      description: 'Render office document',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }
    bridge.publishTools([READ_TOOL, dynamicTool], owner)

    await bridge.deliverResults([{ callId: parked[0]!.callId, text: 'loaded', isError: false }])
    const callRes = await inFlight
    expect(callRes.isError).not.toBe(true)
    expect(listChangedCount).toBe(1)

    const updated = await client.listTools()
    expect(updated.tools.map((t) => t.name)).toEqual(['read_note', 'office_render'])
  })
})
