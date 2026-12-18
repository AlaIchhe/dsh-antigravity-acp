import { gzipSync } from 'node:zlib'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeParkedCall, OtelUsageSample } from '../src/bridge/mcp-bridge.js'
import { AGY_BRIDGE_ERROR, McpToolBridge } from '../src/bridge/mcp-bridge.js'
import { OTEL_AUTH_HEADER, OTEL_MAX_BODY_BYTES, OTEL_TRACES_PATH } from '../src/bridge/otel-receiver.js'
import {
  BRIDGE_ROUTER_TOOL_NAME,
  MCP_TOOL_OVERHEAD_BYTES,
  MCP_TOOLS_HARD_BUDGET_BYTES,
  MCP_TOOLS_SAFE_BUDGET_BYTES,
  planExposedTools,
  renderToolSignature,
  renderToolSignatures,
} from '../src/bridge/tool-args.js'
import { parsePermissionHandoff } from '../src/session/permission.js'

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

    await vi.waitFor(() => {
      expect(parkedA).toHaveLength(1)
      expect(parkedB).toHaveLength(1)
    })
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
          sandbox_permissions: {
            type: 'string',
            enum: ['workspace-write', 'danger-full-access'],
            description: longProse,
          },
        },
        required: ['description', 'command'],
      },
    }
    // 小规模工具集不应被裁剪
    expect(planExposedTools([READ_TOOL, bashLike], { allowOverflowRouter: false }).exposed).toEqual([
      READ_TOOL,
      bashLike,
    ])

    // 1. 55 工具（Issue #8 规模）：全部一等直出、不触发路由，总估算字节（含 agy 每工具 340 B 注入开销）严格 <= 40 KB
    const medium55: ToolSchema[] = [
      bashLike,
      ...Array.from({ length: 54 }, (_, idx) => ({
        name: `tool_${idx}`,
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
    const plan55 = planExposedTools(medium55)
    expect(plan55.routedNames).toEqual([])
    expect(plan55.exposed).toHaveLength(55)
    expect(plan55.estimatedAgyBytes).toBeLessThanOrEqual(MCP_TOOLS_SAFE_BUDGET_BYTES)

    // 2. 150 工具（远超 agy 64 KiB 物理上限）：自动激活溢出路由 dsh_call_tool，
    //    核心工具 bash 保持一等直出且结构字段完整，长尾工具经 dsh_call_tool 透明解包路由到真实 DSH 工具名
    const oversized: ToolSchema[] = [
      bashLike,
      ...Array.from({ length: 149 }, (_, idx) => ({
        name: idx < 60 ? `mcp__jadx__tool_${idx}` : `extra_tool_${idx}`,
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
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(MCP_TOOLS_HARD_BUDGET_BYTES)

    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound(oversized, 'conv-E::chat')
    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-E::chat', (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-E::chat'))
    const listed = await client.listTools()
    const plan = bridge.exposedToolsPlan('conv-E::chat')
    expect(plan.routedNames.length).toBeGreaterThan(0)
    expect(plan.estimatedAgyBytes).toBeLessThanOrEqual(MCP_TOOLS_SAFE_BUDGET_BYTES + MCP_TOOL_OVERHEAD_BYTES)
    expect(listed.tools.some((t) => t.name === BRIDGE_ROUTER_TOOL_NAME)).toBe(true)

    const listedBash = listed.tools.find((t) => t.name === 'bash')
    expect(listedBash).toBeDefined()
    expect((listedBash as { _meta?: Record<string, unknown> })._meta).toEqual({ 'antigravity/alwaysLoad': true })
    const props = (
      listedBash!.inputSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[] }
    ).properties
    expect(Object.keys(props ?? {})).toEqual(['description', 'command', 'sandbox_permissions'])
    expect(props?.sandbox_permissions?.enum).toEqual(['workspace-write', 'danger-full-access'])
    expect((listedBash!.inputSchema as { required?: string[] }).required).toEqual(['description', 'command'])

    // 签名块必须明确标注哪些工具走 dsh_call_tool
    const signatures = renderToolSignatures(oversized)!
    const firstRouted = plan.routedNames[0]!
    expect(signatures).toContain(`[via ${BRIDGE_ROUTER_TOOL_NAME}]`)
    expect(signatures).toContain(`- ${firstRouted}(target: string) [via ${BRIDGE_ROUTER_TOOL_NAME}]`)
    expect(signatures).not.toContain(
      `- bash(description: string, command: string, sandbox_permissions?: "workspace-write"|"danger-full-access") [via ${BRIDGE_ROUTER_TOOL_NAME}]`,
    )

    // 权限识别层必须放行 mcp_dsh-tools_dsh_call_tool
    const handoff = parsePermissionHandoff(
      {
        sessionId: 'sess-router',
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
        toolCall: {
          toolCallId: 'tc-1',
          name: `mcp_dsh-tools_${BRIDGE_ROUTER_TOOL_NAME}`,
          title: `Run mcp_dsh-tools_${BRIDGE_ROUTER_TOOL_NAME}`,
          rawInput: { name: firstRouted, arguments: { target: 'hello' } },
        },
      },
      {
        sessionId: 'sess-router',
        serverName: 'dsh-tools',
        tools: bridge.exposedToolSchemas('conv-E::chat'),
      },
    )
    expect(handoff?.name).toBe(BRIDGE_ROUTER_TOOL_NAME)

    // 通过 dsh_call_tool 调用溢出工具：支持剥离误带前缀、缺参拦截、以及透明解包还原真实工具名
    const missingArgRes = await client.callTool({
      name: BRIDGE_ROUTER_TOOL_NAME,
      arguments: { name: firstRouted, arguments: {} },
    })
    expect(missingArgRes.isError).toBe(true)
    expect(JSON.stringify(missingArgRes.content)).toContain('缺少必填参数 target')

    const routedCall = client.callTool({
      name: BRIDGE_ROUTER_TOOL_NAME,
      arguments: { name: `mcp_dsh-tools_${firstRouted}`, arguments: { target: 'ok-val' } },
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(parked).toHaveLength(1)
    expect(parked[0]!.name).toBe(firstRouted)
    expect(JSON.parse(parked[0]!.arguments)).toEqual({ target: 'ok-val' })
    await bridge.deliverResults([{ callId: parked[0]!.callId, text: 'routed-ok', isError: false }])
    const routedRes = await routedCall
    expect(routedRes.isError).not.toBe(true)
    expect(JSON.stringify(routedRes.content)).toContain('routed-ok')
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
        properties: {
          arg: { type: 'string', description: `Detailed deferred param ${idx}: ${'details '.repeat(15)}` },
        },
      },
    }))
    const all = [coreTool, ...deferredTools]
    const rawBytes = Buffer.byteLength(JSON.stringify(all), 'utf8')
    const coreBytes = Buffer.byteLength(JSON.stringify([coreTool]), 'utf8')
    // 选一个足够容纳完整 coreTool + 压缩后的 deferredTools、但小于 rawBytes 的预算
    const targetBudget = Math.max(25_000, Math.floor((rawBytes + coreBytes) / 2))
    const compacted = planExposedTools(all, {
      maxBytes: targetBudget,
      perToolOverheadBytes: 0,
      allowOverflowRouter: false,
    }).exposed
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

  it('renders JSON Schema constraints in signatures and serves full uncompressed schemas locally via dsh_call_tool(describe)', async () => {
    const constrained: ToolSchema = {
      name: 'memory_image',
      description: '读取记忆图片。格式：image 必须填完整占位符 [图片 <id> <mime> <宽>×<高> <字节>字节]。',
      parameters: {
        type: 'object',
        properties: {
          image: {
            type: 'string',
            minLength: 8,
            maxLength: 200,
            pattern: '^\\[图片 .+\\]$',
            description: '占位符：必须与上下文一致，例如 [图片 img1 image/png 100×100 123字节]',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            description: '最多返回条数',
          },
          tags: {
            type: 'array',
            items: { type: 'string', format: 'uri' },
            minItems: 1,
            maxItems: 5,
          },
        },
        required: ['image'],
      },
    }

    const sig = renderToolSignature(constrained)
    expect(sig).toContain('image: string(len 8..200, /^\\[图片 .+\\]$/)')
    expect(sig).toContain('limit?: integer(1..8)')
    expect(sig).toContain('tags?: string(uri)[](1..5)')

    // 1. 溢出路由场景：dsh_call_tool({ name, describe: true }) 本地即时返回完整未压缩 schema，绝不 park
    const oversized: ToolSchema[] = [
      constrained,
      ...Array.from({ length: 149 }, (_, idx) => ({
        name: `mcp__world__tool_${idx}`,
        description: `World tool ${idx}: ${'verbose docs '.repeat(20)}`,
        parameters: {
          type: 'object',
          properties: { q: { type: 'string', description: `Query ${idx}: ${'details '.repeat(20)}` } },
          required: ['q'],
        },
      })),
    ]
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    bridge.beginRound(oversized, 'conv-schema-router')
    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-schema-router', (call) => parked.push(call))
    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-schema-router'))

    const descRes = await client.callTool({
      name: BRIDGE_ROUTER_TOOL_NAME,
      arguments: { name: 'memory_image', describe: true },
    })
    expect(descRes.isError).not.toBe(true)
    const descText = (descRes.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n')
    expect(descText).toContain('[图片 <id> <mime> <宽>×<高> <字节>字节]')
    expect(descText).toContain('"maximum": 8')
    expect(parked).toHaveLength(0)

    // 缺参报错同步带出缺失参数的原始说明
    const missingRes = await client.callTool({
      name: BRIDGE_ROUTER_TOOL_NAME,
      arguments: { name: 'memory_image', arguments: {} },
    })
    expect(missingRes.isError).toBe(true)
    expect(JSON.stringify(missingRes.content)).toContain('占位符：必须与上下文一致')
    expect(parked).toHaveLength(0)
  })

  it('Issue #17: generates cross-instance unique callIds across bridge rebuilds/restarts within provider length limits', async () => {
    const bridge1 = new McpToolBridge()
    const bridge2 = new McpToolBridge()
    bridges.push(bridge1, bridge2)
    await Promise.all([bridge1.start(), bridge2.start()])

    bridge1.beginRound([READ_TOOL], 'conv-restart::chat')
    bridge2.beginRound([READ_TOOL], 'conv-restart::chat')

    const ids1: string[] = []
    const ids2: string[] = []
    bridge1.onParked('conv-restart::chat', (call) => {
      ids1.push(call.callId)
      void bridge1.deliverResults([{ callId: call.callId, text: 'ok1', isError: false }])
    })
    bridge2.onParked('conv-restart::chat', (call) => {
      ids2.push(call.callId)
      void bridge2.deliverResults([{ callId: call.callId, text: 'ok2', isError: false }])
    })

    const client1 = await connectClient(bridge1.url!, bridge1.tokenFor('conv-restart::chat'))
    const client2 = await connectClient(bridge2.url!, bridge2.tokenFor('conv-restart::chat'))

    await client1.callTool({ name: 'read_note', arguments: { file_path: '1.txt' } })
    await client1.callTool({ name: 'read_note', arguments: { file_path: '2.txt' } })
    await client2.callTool({ name: 'read_note', arguments: { file_path: '3.txt' } })

    expect(ids1).toHaveLength(2)
    expect(ids2).toHaveLength(1)
    expect(ids1[0]).not.toBe(ids1[1])
    expect(ids1[0]).not.toBe(ids2[0])
    expect(ids1[1]).not.toBe(ids2[0])
    for (const id of [...ids1, ...ids2]) {
      expect(id).toMatch(/^dsh-tools-[0-9a-f]{12}-\d+$/)
      expect(id.length).toBeLessThanOrEqual(40)
    }
  })

  it('Issue #19: disables Node default 5-minute HTTP requestTimeout on loopback MCP server', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()
    expect(bridge.requestTimeout).toBe(0)
  })

  it('rejects /v1/traces gzip bombs exceeding OTEL_MAX_BODY_BYTES without crashing or disrupting /mcp', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    const otel = bridge.otelConfig!
    const received: OtelUsageSample[] = []
    bridge.onOtelUsage((sample) => received.push(sample))

    // 构造压缩后仅数 KB、解压后超过 OTEL_MAX_BODY_BYTES (2 MiB) 的全零 gzip 炸弹
    const bomb = gzipSync(Buffer.alloc(OTEL_MAX_BODY_BYTES + 256 * 1024))
    expect(bomb.byteLength).toBeLessThan(64 * 1024)

    const tracesUrl = `${otel.endpoint}${OTEL_TRACES_PATH}`
    const bombRes = await fetch(tracesUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        [OTEL_AUTH_HEADER]: otel.token,
      },
      body: bomb,
    })
    expect(bombRes.status).toBe(413)
    const bombBody = await bombRes.text()
    expect(bombBody).toBe('')
    expect(received).toHaveLength(0)

    // 拦截炸弹后，正常 /v1/traces 与 /mcp 服务必须持续可用
    const validPayload = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  attributes: [
                    { key: 'event.name', value: { stringValue: 'antigravity.gen_ai.usage' } },
                    { key: 'gen_ai.conversation.id', value: { stringValue: 'sess-after-bomb' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: '120' } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: '45' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    const okTraceRes = await fetch(tracesUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        [OTEL_AUTH_HEADER]: otel.token,
      },
      body: gzipSync(Buffer.from(validPayload, 'utf8')),
    })
    expect(okTraceRes.status).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0]?.sessionId).toBe('sess-after-bomb')

    bridge.beginRound([READ_TOOL], 'conv-after-bomb')
    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-after-bomb'))
    const listed = await client.listTools()
    expect(listed.tools.map((t) => t.name)).toContain('read_note')
  })

  it('P2 #6: rejects zombie channel re-insertion on generation/validity race and awaits deferred closes in close()', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    bridge.beginRound([READ_TOOL], 'conv-zombie')
    const staleToken = bridge.tokenFor('conv-zombie')

    // 在首条 POST /mcp handleRequest 执行期间轮换 scope 代次，模拟 onsessioninitialized 晚到竞态
    let rotatedDuringInit = false
    let closeCount = 0
    const origHandleRequest = StreamableHTTPServerTransport.prototype.handleRequest
    const origClose = StreamableHTTPServerTransport.prototype.close
    const handleSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementation(function (
      this: StreamableHTTPServerTransport,
      ...args
    ) {
      if (!rotatedDuringInit) {
        rotatedDuringInit = true
        bridge.beginRound([READ_TOOL], 'conv-zombie')
      }
      return origHandleRequest.apply(this, args)
    })
    const closeSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close').mockImplementation(async function (
      this: StreamableHTTPServerTransport,
    ) {
      closeCount += 1
      return origClose.apply(this)
    })

    try {
      const initResp = await fetch(bridge.url!, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${staleToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'zombie-client', version: '1.0.0' },
          },
        }),
      })
      const zombieSessionId = initResp.headers.get('mcp-session-id')
      await initResp.text().catch(() => undefined)
      expect(rotatedDuringInit).toBe(true)
      expect(closeCount).toBeGreaterThanOrEqual(1)

      // 若 SDK 返回了 sessionId，用最新 token + 该僵尸 sessionId 访问必须返回 404（绝未回插到 scope.sessions）
      if (zombieSessionId) {
        const probe = await fetch(bridge.url!, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bridge.tokenFor('conv-zombie')}`,
            'mcp-session-id': zombieSessionId,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        })
        expect(probe.status).toBe(404)
        expect(await probe.text()).toContain(AGY_BRIDGE_ERROR.UNKNOWN_SESSION)
      }
    } finally {
      handleSpy.mockRestore()
      closeSpy.mockRestore()
    }

    // 场景 2：#closeScopeChannels 通过 setImmediate 排队的延迟关闭必须在 bridge.close() 中被取消并 await 完成
    const bridge2 = new McpToolBridge()
    bridges.push(bridge2)
    await bridge2.start()
    bridge2.beginRound([READ_TOOL], 'conv-defer')
    await connectClient(bridge2.url!, bridge2.tokenFor('conv-defer'))

    let deferredCloseCompleted = false
    const slowCloseSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close').mockImplementation(async function (
      this: StreamableHTTPServerTransport,
    ) {
      await new Promise((r) => setTimeout(r, 35))
      const res = await origClose.apply(this)
      deferredCloseCompleted = true
      return res
    })
    try {
      // beginRound 触发 #closeScopeChannels（经 setImmediate 排队），同一 tick 内立刻 close()
      bridge2.beginRound([READ_TOOL], 'conv-defer')
      expect(deferredCloseCompleted).toBe(false)
      await bridge2.close()
      expect(deferredCloseCompleted).toBe(true)
    } finally {
      slowCloseSpy.mockRestore()
    }
  })

  it('P2 #7: keeps deliverResults atomic across batch errors and retries tools/list_changed notification after failure', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    const SECOND_TOOL: ToolSchema = {
      name: 'write_note',
      description: 'Write a note',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }

    bridge.beginRound([READ_TOOL], 'conv-atomic')
    const parked: BridgeParkedCall[] = []
    bridge.onParked('conv-atomic', (call) => parked.push(call))

    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-atomic'))
    let listChangedCount = 0
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount += 1
    })
    await client.listTools()

    // 1. 批内原子性：存在无效 callId 或重复 callId 时整批抛错且不摘除/不 settle 任何合法调用
    const p1 = client.callTool({ name: 'read_note', arguments: { file_path: '1.txt' } })
    const p2 = client.callTool({ name: 'read_note', arguments: { file_path: '2.txt' } })
    await vi.waitFor(() => expect(parked).toHaveLength(2))
    const [call1, call2] = parked as [BridgeParkedCall, BridgeParkedCall]

    await expect(
      bridge.deliverResults([
        { callId: call1.callId, text: 'ok1', isError: false },
        { callId: 'dsh-tools-missing-999', text: 'bad', isError: false },
      ]),
    ).rejects.toThrow(AGY_BRIDGE_ERROR.UNKNOWN_TOOL)
    expect(bridge.hasPending(call1.callId)).toBe(true)
    expect(bridge.hasPending(call2.callId)).toBe(true)

    await expect(
      bridge.deliverResults([
        { callId: call1.callId, text: 'ok1', isError: false },
        { callId: call1.callId, text: 'dup', isError: false },
      ]),
    ).rejects.toThrow(AGY_BRIDGE_ERROR.UNKNOWN_TOOL)
    expect(bridge.hasPending(call1.callId)).toBe(true)

    // 2. 通知版本推进：首次 sendNotification 失败时不推进 lastNotifiedVersion，下次调用重试成功后再推进
    bridge.publishTools([READ_TOOL, SECOND_TOOL], 'conv-atomic')

    let notifyAttempts = 0
    const origSend = StreamableHTTPServerTransport.prototype.send
    const sendSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, 'send').mockImplementation(async function (
      this: StreamableHTTPServerTransport,
      message,
      options,
    ) {
      if ('method' in message && message.method === 'notifications/tools/list_changed') {
        notifyAttempts += 1
        if (notifyAttempts === 1) {
          throw new Error('transient sse notification failure')
        }
      }
      return origSend.call(this, message, options)
    })

    try {
      // 交付 call1：第 1 次通知失败，但 call1 仍正常完成，且 lastNotifiedVersion 未推进
      await bridge.deliverResults([{ callId: call1.callId, text: 'ok1', isError: false }])
      const r1 = await p1
      expect(JSON.stringify(r1.content)).toContain('ok1')
      expect(notifyAttempts).toBe(1)
      expect(listChangedCount).toBe(0)

      // 交付 call2：自动重试第 2 次通知并成功，推进 lastNotifiedVersion
      await bridge.deliverResults([{ callId: call2.callId, text: 'ok2', isError: false }])
      const r2 = await p2
      expect(JSON.stringify(r2.content)).toContain('ok2')
      await vi.waitFor(() => expect(listChangedCount).toBe(1))
      expect(notifyAttempts).toBe(2)

      // 第 3 次调用同一版本不再重复推送通知
      const p3 = client.callTool({ name: 'read_note', arguments: { file_path: '3.txt' } })
      await vi.waitFor(() => expect(parked).toHaveLength(3))
      await bridge.deliverResults([{ callId: parked[2]!.callId, text: 'ok3', isError: false }])
      await p3
      expect(notifyAttempts).toBe(2)
    } finally {
      sendSpy.mockRestore()
    }
  })

  it('supports Symbol.asyncDispose and settles parked calls cleanly on concurrent close() and releaseScope()', async () => {
    // 1. await using (Symbol.asyncDispose) closes bridge and clears listening state
    let disposedBridge: McpToolBridge | undefined
    {
      await using bridge = new McpToolBridge()
      disposedBridge = bridge
      await bridge.start()
      expect(bridge.listening).toBe(true)
      expect(bridge.url).toBeTruthy()
      expect(bridge.otelConfig).toBeDefined()
    }
    expect(disposedBridge.listening).toBe(false)
    expect(disposedBridge.url).toBeUndefined()
    expect(disposedBridge.otelConfig).toBeUndefined()

    // 2. Concurrent parkCall + releaseScope() settles released owner's call with error without affecting other scopes
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    bridge.beginRound([READ_TOOL], 'conv-release-A')
    bridge.beginRound([READ_TOOL], 'conv-release-B')

    const parkedA: BridgeParkedCall[] = []
    const parkedB: BridgeParkedCall[] = []
    bridge.onParked('conv-release-A', (call) => parkedA.push(call))
    bridge.onParked('conv-release-B', (call) => parkedB.push(call))

    const clientA = await connectClient(bridge.url!, bridge.tokenFor('conv-release-A'))
    const clientB = await connectClient(bridge.url!, bridge.tokenFor('conv-release-B'))

    const callA = clientA.callTool({ name: 'read_note', arguments: { file_path: 'a.txt' } })
    const callB = clientB.callTool({ name: 'read_note', arguments: { file_path: 'b.txt' } })

    await vi.waitFor(() => {
      expect(parkedA).toHaveLength(1)
      expect(parkedB).toHaveLength(1)
    })

    bridge.releaseScope('conv-release-A')
    expect(bridge.hasScope('conv-release-A')).toBe(false)
    expect(bridge.hasPending(parkedA[0]!.callId)).toBe(false)

    const settledA = await callA
    expect(settledA.isError).toBe(true)
    expect(JSON.stringify(settledA.content)).toContain('对话作用域已释放')

    // conv-release-B remains healthy and deliverable
    expect(bridge.hasPending(parkedB[0]!.callId)).toBe(true)
    await bridge.deliverResults([{ callId: parkedB[0]!.callId, text: 'ok-B', isError: false }])
    const settledB = await callB
    expect(settledB.isError).not.toBe(true)
    expect(JSON.stringify(settledB.content)).toContain('ok-B')

    // 3. Re-entrant releaseScope() synchronously inside onParked listener settles immediately with zero hanging promise
    bridge.beginRound([READ_TOOL], 'conv-reentrant')
    let reentrantCallId: string | undefined
    bridge.onParked('conv-reentrant', (call) => {
      reentrantCallId = call.callId
      bridge.releaseScope('conv-reentrant')
    })
    const clientReentrant = await connectClient(bridge.url!, bridge.tokenFor('conv-reentrant'))
    const reentrantRes = await clientReentrant.callTool({
      name: 'read_note',
      arguments: { file_path: 'reentrant.txt' },
    })
    expect(reentrantCallId).toBeTruthy()
    expect(bridge.hasPending(reentrantCallId!)).toBe(false)
    expect(reentrantRes.isError).toBe(true)

    // 4. Concurrent parkCall + close() settles parked call cleanly (zero hanging promises)
    const closingBridge = new McpToolBridge()
    bridges.push(closingBridge)
    await closingBridge.start()
    closingBridge.beginRound([READ_TOOL], 'conv-close-race')
    const parkedClose: BridgeParkedCall[] = []
    closingBridge.onParked('conv-close-race', (call) => parkedClose.push(call))
    const clientClose = await connectClient(closingBridge.url!, closingBridge.tokenFor('conv-close-race'))

    const closeCall = clientClose.callTool({ name: 'read_note', arguments: { file_path: 'closing.txt' } })
    await vi.waitFor(() => expect(parkedClose).toHaveLength(1))

    await closingBridge.close()
    expect(closingBridge.hasPending(parkedClose[0]!.callId)).toBe(false)
    const closeRes = await closeCall
    expect(closeRes.isError).toBe(true)
    expect(JSON.stringify(closeRes.content)).toContain(AGY_BRIDGE_ERROR.CLOSED)

    // 5. Re-entrant close() synchronously inside onParked listener settles cleanly with zero hanging promise
    const reentrantCloseBridge = new McpToolBridge()
    bridges.push(reentrantCloseBridge)
    await reentrantCloseBridge.start()
    reentrantCloseBridge.beginRound([READ_TOOL], 'conv-close-reentrant')
    let reentrantCloseTask: Promise<void> | undefined
    reentrantCloseBridge.onParked('conv-close-reentrant', () => {
      reentrantCloseTask = reentrantCloseBridge.close()
    })
    const clientReentrantClose = await connectClient(
      reentrantCloseBridge.url!,
      reentrantCloseBridge.tokenFor('conv-close-reentrant'),
    )
    const reentrantCloseRes = await clientReentrantClose.callTool({
      name: 'read_note',
      arguments: { file_path: 'reentrant-close.txt' },
    })
    await reentrantCloseTask
    expect(reentrantCloseRes.isError).toBe(true)
    expect(JSON.stringify(reentrantCloseRes.content)).toContain(AGY_BRIDGE_ERROR.CLOSED)
  })

  it('tracks hasListedCurrentTools and scopeDiagnostics accurately and emits diagnostic errors on 401/404', async () => {
    const errors: Array<{ context: string; detail: string }> = []
    const bridge = new McpToolBridge({
      onError: (context, error) => {
        errors.push({ context, detail: error instanceof Error ? error.message : String(error) })
      },
    })
    bridges.push(bridge)
    await bridge.start()

    bridge.beginRound([READ_TOOL], 'conv-diag')
    expect(bridge.hasListedCurrentTools('conv-diag')).toBe(false)
    expect(bridge.scopeDiagnostics('conv-diag')).toMatchObject({
      owner: 'conv-diag',
      valid: true,
      lastListedVersion: undefined,
      httpRequests: 0,
      sessionCount: 0,
    })

    // 1. Unauthorized request triggers 401 diagnostic callback
    const unauthRes = await fetch(bridge.url!, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(unauthRes.status).toBe(401)
    expect(errors.some((e) => e.context.includes('401'))).toBe(true)

    // 2. Unknown session on valid token triggers 404 diagnostic callback and records scope HTTP status
    const unknownSessRes = await fetch(bridge.url!, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridge.tokenFor('conv-diag')}`,
        'mcp-session-id': 'non-existent-session',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(unknownSessRes.status).toBe(404)
    expect(errors.some((e) => e.context.includes('404'))).toBe(true)
    expect(bridge.scopeDiagnostics('conv-diag')).toMatchObject({
      httpRequests: 1,
      lastHttpMethod: 'POST',
      lastHttpStatus: 404,
    })

    // 3. Connect and list tools -> hasListedCurrentTools flips to true
    const client = await connectClient(bridge.url!, bridge.tokenFor('conv-diag'))
    expect(bridge.hasListedCurrentTools('conv-diag')).toBe(false)
    const listed = await client.listTools()
    expect(listed.tools.some((t) => t.name === 'read_note')).toBe(true)
    expect(bridge.hasListedCurrentTools('conv-diag')).toBe(true)
    const readyDiag = bridge.scopeDiagnostics('conv-diag')
    expect(readyDiag?.lastListedVersion).toBe(readyDiag?.toolsVersion)
    expect(readyDiag?.sessionCount).toBe(1)

    // 4. Next beginRound resets listing state and HTTP counters
    bridge.beginRound([READ_TOOL], 'conv-diag')
    expect(bridge.hasListedCurrentTools('conv-diag')).toBe(false)
    expect(bridge.scopeDiagnostics('conv-diag')).toMatchObject({
      lastListedVersion: undefined,
      httpRequests: 0,
    })
  })
})
