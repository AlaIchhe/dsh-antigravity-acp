/**
 * 路线 1（OTel `/v1/traces` 异步校准 + 跨 Turn 前缀增量对账）专项单元测试。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ReasoningEffortId,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { McpToolBridge } from '../src/bridge/mcp-bridge.js'
import type { OtelUsageSample } from '../src/bridge/otel-receiver.js'
import {
  buildOtelSubprocessEnv,
  matchesOtelToken,
  OTEL_AUTH_HEADER,
  OTEL_MAX_BODY_BYTES,
  OTEL_TRACES_PATH,
  parseOtlpTracesPayload,
} from '../src/bridge/otel-receiver.js'
import type { AgentLink } from '../src/protocol/agent-link.js'
import { buildSubprocessEnv } from '../src/runtime/process-env.js'
import { PERSISTED_CACHE_WARM_TTL_MS, SessionCoordinator } from '../src/session/session-coordinator.js'
import {
  ContinuationState,
  outputHash,
  prefixHash,
  ROUTE_FINGERPRINT_VERSION,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
} from '../src/session/session-reuse.js'
import { createFileSessionStore, readSessionMap } from '../src/session/session-store.js'
import { SessionUsageMemory, TurnUsageAccounting } from '../src/session/usage-accounting.js'

function makeOtlpPayload(
  spans: Array<{
    name?: string
    startTimeUnixNano?: string
    attributes: Array<{ key: string; value: Record<string, unknown> }>
  }>,
) {
  return {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: spans.map((sp) => ({
              name: sp.name ?? 'chat gemini-4-neon',
              ...(sp.startTimeUnixNano ? { startTimeUnixNano: sp.startTimeUnixNano } : {}),
              attributes: sp.attributes,
            })),
          },
        ],
      },
    ],
  }
}

function makeUsageSpan(params: {
  sessionId: string
  executionId?: string
  generatorIndex?: number
  responseId?: string
  input: number
  cacheRead: number
  cacheWrite?: number
  output: number
  thinking?: number
  startTimeMs?: number
}) {
  return {
    name: 'chat gemini-4-neon',
    ...(params.startTimeMs ? { startTimeUnixNano: String(BigInt(params.startTimeMs) * 1_000_000n) } : {}),
    attributes: [
      { key: 'event.name', value: { stringValue: 'antigravity.gen_ai.usage' } },
      { key: 'gen_ai.conversation.id', value: { stringValue: params.sessionId } },
      ...(params.executionId ? [{ key: 'antigravity.execution_id', value: { stringValue: params.executionId } }] : []),
      ...(params.generatorIndex !== undefined
        ? [{ key: 'antigravity.generator.index', value: { intValue: String(params.generatorIndex) } }]
        : []),
      ...(params.responseId ? [{ key: 'gen_ai.response.id', value: { stringValue: params.responseId } }] : []),
      { key: 'gen_ai.usage.input_tokens', value: { intValue: String(params.input) } },
      { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: String(params.cacheRead) } },
      { key: 'gen_ai.usage.cache_creation.input_tokens', value: { intValue: String(params.cacheWrite ?? 0) } },
      { key: 'gen_ai.usage.output_tokens', value: { intValue: String(params.output) } },
      ...(params.thinking !== undefined
        ? [{ key: 'antigravity.usage.thinking_output_tokens', value: { intValue: String(params.thinking) } }]
        : []),
    ],
  }
}

describe('OTel receiver & McpToolBridge /v1/traces integration', () => {
  const bridges: McpToolBridge[] = []

  afterEach(async () => {
    for (const b of bridges.splice(0)) await b.close()
  })

  it('parses OTLP JSON antigravity.gen_ai.usage spans and ignores non-usage spans', () => {
    const payload = makeOtlpPayload([
      {
        name: 'step CORTEX_STEP_TYPE_USER_INPUT',
        attributes: [
          { key: 'event.name', value: { stringValue: 'antigravity.step.completed' } },
          { key: 'gen_ai.conversation.id', value: { stringValue: 'sid-1' } },
        ],
      },
      makeUsageSpan({
        sessionId: 'sid-1',
        executionId: 'exec-1',
        generatorIndex: 2,
        responseId: 'resp-2',
        input: 2155,
        cacheRead: 8754,
        cacheWrite: 120,
        output: 75,
        thinking: 999, // clamped to outputTokens=75
        startTimeMs: 1_796_710_000_000,
      }),
    ])

    const parsed = parseOtlpTracesPayload(payload)
    expect(parsed).toEqual([
      {
        sessionId: 'sid-1',
        executionId: 'exec-1',
        generatorIndex: 2,
        responseId: 'resp-2',
        inputTokens: 2155,
        cacheReadTokens: 8754,
        cacheWriteTokens: 120,
        outputTokens: 75,
        reasoningTokens: 75,
        startTimeMs: 1_796_710_000_000,
      },
    ])
    expect(parseOtlpTracesPayload(null)).toEqual([])
    expect(parseOtlpTracesPayload({ resourceSpans: 'invalid' })).toEqual([])
  })

  it('builds OTel subprocess env vars with loopback http/json, logs disabled, and auth header', () => {
    const otel = { endpoint: 'http://127.0.0.1:45678', token: 'secret-tok' }
    const direct = buildOtelSubprocessEnv(otel)
    expect(direct.ANTIGRAVITY_OTEL_ENABLED).toBe('true')
    expect(direct.ANTIGRAVITY_OTEL_TRACES_EXPORTER).toBe('otlp')
    expect(direct.ANTIGRAVITY_OTEL_LOGS_EXPORTER).toBe('none')
    expect(direct.ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL).toBe('http/json')
    expect(direct.ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://127.0.0.1:45678')
    expect(direct.ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE).toBe('true')
    expect(direct.ANTIGRAVITY_OTEL_EXPORTER_OTLP_COMPRESSION).toBe('none')
    expect(direct.ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS).toBe(`${OTEL_AUTH_HEADER}=secret-tok`)

    const subEnv = buildSubprocessEnv({ otel })
    expect(subEnv.ANTIGRAVITY_OTEL_ENABLED).toBe('true')
    expect(subEnv.ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://127.0.0.1:45678')
    expect(matchesOtelToken('secret-tok', 'secret-tok')).toBe(true)
    expect(matchesOtelToken('wrong-tok', 'secret-tok')).toBe(false)
  })

  it('serves authenticated POST /v1/traces (plain JSON and gzip) without interfering with /mcp', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    await bridge.start()

    const otel = bridge.otelConfig
    expect(otel).toBeDefined()
    const received: OtelUsageSample[] = []
    const unsub = bridge.onOtelUsage((s) => received.push(s))

    const url = `${otel!.endpoint}${OTEL_TRACES_PATH}`
    const body = JSON.stringify(
      makeOtlpPayload([
        makeUsageSpan({
          sessionId: 's-live',
          executionId: 'e-1',
          generatorIndex: 0,
          input: 1000,
          cacheRead: 9000,
          output: 150,
          thinking: 80,
        }),
      ]),
    )

    // 405 on GET
    const getRes = await fetch(url, { method: 'GET' })
    expect(getRes.status).toBe(405)

    // 401 without token
    const unauthRes = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    expect(unauthRes.status).toBe(401)
    expect(received).toHaveLength(0)

    // 200 with valid token (plain JSON)
    const okRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [OTEL_AUTH_HEADER]: otel!.token },
      body,
    })
    expect(okRes.status).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0]?.cacheReadTokens).toBe(9000)

    // 200 with gzip payload
    const gzRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', [OTEL_AUTH_HEADER]: otel!.token },
      body: gzipSync(Buffer.from(body, 'utf8')),
    })
    expect(gzRes.status).toBe(200)
    expect(received).toHaveLength(2)

    // /mcp still rejects missing Bearer token with 401
    const mcpRes = await fetch(bridge.url!, { method: 'POST', body: '{}' })
    expect(mcpRes.status).toBe(401)

    unsub()
  })

  it('rejects unauthorized token (401), gzip bomb & oversized body (413), and slow/hung POST body (408) asynchronously', async () => {
    const bridge = new McpToolBridge({ otelBodyTimeoutMs: 2_000 })
    bridges.push(bridge)
    await bridge.start()

    const otel = bridge.otelConfig!
    const received: OtelUsageSample[] = []
    const unsub = bridge.onOtelUsage((s) => received.push(s))
    const url = `${otel.endpoint}${OTEL_TRACES_PATH}`

    // 1. Wrong token rejected with 401
    const wrongTokRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [OTEL_AUTH_HEADER]: 'wrong-token' },
      body: '{}',
    })
    expect(wrongTokRes.status).toBe(401)

    // 2. Gzip bomb (small compressed body, decompressed > OTEL_MAX_BODY_BYTES) rejected with 413
    const gzipBomb = gzipSync(Buffer.alloc(OTEL_MAX_BODY_BYTES + 128 * 1024))
    expect(gzipBomb.byteLength).toBeLessThan(64 * 1024)
    const bombRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        [OTEL_AUTH_HEADER]: otel.token,
      },
      body: gzipBomb,
    })
    expect(bombRes.status).toBe(413)

    // 3. Oversized raw body (> OTEL_MAX_BODY_BYTES) rejected with 413 via streaming chunked upload
    const oversizedStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(url)
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
            [OTEL_AUTH_HEADER]: otel.token,
          },
        },
        (res) => {
          res.resume()
          settle(() => resolve(res.statusCode ?? 0))
          req.destroy()
        },
      )
      req.on('error', (err) => {
        const code = (err as NodeJS.ErrnoException).code
        if (settled && (code === 'EPIPE' || code === 'ECONNRESET')) return
        settle(() => reject(err))
      })
      const chunk = Buffer.alloc(64 * 1024, 0x20)
      const totalChunks = Math.ceil((OTEL_MAX_BODY_BYTES + 64 * 1024) / chunk.byteLength)
      let sent = 0
      const pump = () => {
        while (!settled && !req.destroyed && sent < totalChunks) {
          sent += 1
          if (!req.write(chunk)) {
            req.once('drain', pump)
            return
          }
        }
        if (!settled && !req.destroyed) req.end()
      }
      pump()
    })
    expect(oversizedStatus).toBe(413)

    // 4. Slow/hung POST body times out cleanly with 408 without hanging server
    const slowBridge = new McpToolBridge({ otelBodyTimeoutMs: 80 })
    bridges.push(slowBridge)
    await slowBridge.start()
    const slowOtel = slowBridge.otelConfig!
    const slowUrl = `${slowOtel.endpoint}${OTEL_TRACES_PATH}`
    const slowStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(slowUrl)
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
            [OTEL_AUTH_HEADER]: slowOtel.token,
          },
        },
        (res) => {
          res.resume()
          settle(() => resolve(res.statusCode ?? 0))
          req.destroy()
        },
      )
      req.on('error', (err) => {
        if (settled && (err as NodeJS.ErrnoException).code === 'ECONNRESET') return
        settle(() => reject(err))
      })
      req.write('{"partial":')
      // Intentionally never call req.end() to simulate hung sender
    })
    expect(slowStatus).toBe(408)

    // 5. Malformed gzip is silently ignored (200 {}), and valid async gzipped OTel POST still succeeds afterwards
    const badGzRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        [OTEL_AUTH_HEADER]: otel.token,
      },
      body: Buffer.from('not-valid-gzip-bytes'),
    })
    expect(badGzRes.status).toBe(200)
    expect(received).toHaveLength(0)

    const validPayload = JSON.stringify(
      makeOtlpPayload([
        makeUsageSpan({
          sessionId: 's-async-gz',
          executionId: 'e-gz',
          generatorIndex: 0,
          input: 320,
          cacheRead: 1200,
          output: 64,
        }),
      ]),
    )
    const okGzRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        [OTEL_AUTH_HEADER]: otel.token,
      },
      body: gzipSync(Buffer.from(validPayload, 'utf8')),
    })
    expect(okGzRes.status).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0]?.sessionId).toBe('s-async-gz')
    expect(received[0]?.inputTokens).toBe(320)

    unsub()
  })
})

describe('TurnUsageAccounting & SessionUsageMemory (Route 1)', () => {
  it('reproduces 3-step live probe with zero total error when OTel arrives asynchronously between steps', () => {
    const memory = new SessionUsageMemory()
    const sid = 'ec3184f7-59c7-4d83-936b-24ffef832fbc'

    const acc = new TurnUsageAccounting({
      initialContextTokens: 0,
      isPriorExecution: (id) => memory.hasSeenExecution(sid, id),
      onContextObserved: (n) => memory.recordContextTokens(sid, n),
      onExecutionBound: (id) => memory.markExecutionSeen(sid, id),
    })

    // Step 0: cold start, OTel not arrived yet
    acc.noteObservedUsed(10_769)
    const s0 = acc.emitIntermediateStep()!
    expect(s0).toMatchObject({ inputTokens: 10_769, cacheReadTokens: 0, outputTokens: 0, totalTokens: 10_769 })

    // OTel for Step 0 arrives during tool execution
    expect(
      acc.noteOtelUsage({
        sessionId: sid,
        executionId: 'exec-1',
        generatorIndex: 0,
        responseId: 'r0',
        inputTokens: 10_568,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 201,
        reasoningTokens: 162,
      }),
    ).toBe(true)

    // Step 1: OTel for Step 1 not arrived yet, calibrated by Step 0 OTel
    acc.noteObservedUsed(10_875)
    const s1 = acc.emitIntermediateStep()!
    expect(s1.outputTokens).toBe(0)
    expect(s1.inputTokens + (s1.cacheReadTokens ?? 0)).toBe(10_875)
    expect(s1.cacheReadTokens).toBeGreaterThan(10_000)

    // OTel for Step 1 arrives before final step
    expect(
      acc.noteOtelUsage({
        sessionId: sid,
        executionId: 'exec-1',
        generatorIndex: 1,
        responseId: 'r1',
        inputTokens: 2_292,
        cacheReadTokens: 8_511,
        cacheWriteTokens: 0,
        outputTokens: 72,
        reasoningTokens: 33,
      }),
    ).toBe(true)

    // Step 2 (final): PromptResponse.usage arrives at 0ms
    acc.noteObservedUsed(10_984)
    const s2 = acc.reconcileFinalStep({
      inputTokens: 15_015,
      cachedReadTokens: 17_265,
      cachedWriteTokens: 0,
      outputTokens: 348,
      thoughtTokens: 237,
      totalTokens: 32_628,
    })!

    const totIn = s0.inputTokens + s1.inputTokens + s2.inputTokens
    const totCR = (s0.cacheReadTokens ?? 0) + (s1.cacheReadTokens ?? 0) + (s2.cacheReadTokens ?? 0)
    expect(totIn).toBe(15_015)
    expect(totCR).toBe(17_265)
    expect(s2.outputTokens).toBe(348)
    expect(s2.reasoningTokens).toBe(237)
    expect(memory.getContextTokens(sid)).toBe(10_984)
  })

  it('carries context watermark across reused turns (eliminating 0% on Turn 2+ Step 0) and resets on compaction', () => {
    const memory = new SessionUsageMemory()
    const sid = 'sess-reuse'
    memory.recordContextTokens(sid, 125_372)

    // Turn 4 Step 0: reused session starts warm (~97.8% hit, not 0%!)
    const turn4 = new TurnUsageAccounting({
      initialContextTokens: memory.getContextTokens(sid),
      onContextObserved: (n) => memory.recordContextTokens(sid, n),
    })
    turn4.noteObservedUsed(126_937)
    const t4s0 = turn4.emitIntermediateStep()!
    expect(t4s0.cacheReadTokens).toBe(125_372)
    expect(t4s0.inputTokens).toBe(1_565)
    expect(t4s0.totalTokens).toBe(126_937)

    // Compaction happens: context drops from 126,937 to 65,667 (< 85%) -> resets to cold
    turn4.noteObservedUsed(65_667)
    const t4s1 = turn4.emitIntermediateStep()!
    expect(t4s1.cacheReadTokens).toBe(0)
    expect(t4s1.inputTokens).toBe(65_667)
  })

  it('self-heals when upstream cache unexpectedly expires without double-compensating on subsequent steps', () => {
    const sid = 'sess-expiry'
    const acc = new TurnUsageAccounting({ initialContextTokens: 98_000 })

    // Step 0 optimistically assumes warm prefix cache (98k cr, 2k in)
    acc.noteObservedUsed(100_000)
    const s0 = acc.emitIntermediateStep()!
    expect(s0.cacheReadTokens).toBe(98_000)
    expect(s0.inputTokens).toBe(2_000)

    // OTel for Step 0 arrives: cache had actually expired (in=99k, cr=0, out=1k)!
    acc.noteOtelUsage({
      sessionId: sid,
      executionId: 'e-exp',
      generatorIndex: 0,
      responseId: 'r0',
      inputTokens: 99_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
    })

    // Step 1 (now warm again, real ~99k cr, 6k in): self-heals cumulative drift from Step 0
    acc.noteObservedUsed(105_000)
    const s1 = acc.emitIntermediateStep()!
    const cumInAfter1 = s0.inputTokens + s1.inputTokens
    const cumCRAfter1 = (s0.cacheReadTokens ?? 0) + (s1.cacheReadTokens ?? 0)
    const hitAfter1 = cumCRAfter1 / (cumInAfter1 + cumCRAfter1)
    // True cumulative through step 1: in ~ 105k, cr ~ 99k -> hit ~ 48.5%
    expect(hitAfter1).toBeGreaterThan(0.47)
    expect(hitAfter1).toBeLessThan(0.5)

    // Step 2 arrives BEFORE OTel[1]: must NOT double-compensate Step 0's drift!
    acc.noteObservedUsed(110_000)
    const s2 = acc.emitIntermediateStep()!
    expect(s2.cacheReadTokens).toBeGreaterThan(100_000)
    expect(s2.inputTokens).toBeLessThan(10_000)
  })

  it('propagates Claude cacheWriteTokens from async OTel and isolates late spans from prior turns', () => {
    const memory = new SessionUsageMemory()
    const sid = 'sess-claude'

    // Turn 1 binds exec-1
    const turn1 = new TurnUsageAccounting({
      turnStartedAtMs: 10_000,
      isPriorExecution: (id) => memory.hasSeenExecution(sid, id),
      onContextObserved: (n) => memory.recordContextTokens(sid, n),
      onExecutionBound: (id) => memory.markExecutionSeen(sid, id),
    })
    turn1.noteObservedUsed(50_000)
    const t1s0 = turn1.emitIntermediateStep()!
    turn1.noteOtelUsage({
      sessionId: sid,
      executionId: 'exec-1',
      generatorIndex: 0,
      responseId: 't1-r0',
      inputTokens: 5_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 44_500,
      outputTokens: 500,
      startTimeMs: 10_100,
    })
    turn1.noteObservedUsed(52_000)
    const t1s1 = turn1.emitIntermediateStep()!
    expect((t1s0.cacheWriteTokens ?? 0) + (t1s1.cacheWriteTokens ?? 0)).toBeGreaterThan(20_000)

    // Turn 2 starts at t=20_000
    const turn2 = new TurnUsageAccounting({
      initialContextTokens: memory.getContextTokens(sid),
      turnStartedAtMs: 20_000,
      isPriorExecution: (id) => memory.hasSeenExecution(sid, id),
      onContextObserved: (n) => memory.recordContextTokens(sid, n),
      onExecutionBound: (id) => memory.markExecutionSeen(sid, id),
    })

    // Late span from Turn 1 (exec-1) arrives during Turn 2 -> MUST be rejected by turn2
    const acceptedLate = turn2.noteOtelUsage({
      sessionId: sid,
      executionId: 'exec-1',
      generatorIndex: 2,
      responseId: 't1-r2',
      inputTokens: 1_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 0,
      outputTokens: 300,
      startTimeMs: 15_000,
    })
    expect(acceptedLate).toBe(false)

    // Genuine Turn 2 span (exec-2) -> accepted
    const acceptedNew = turn2.noteOtelUsage({
      sessionId: sid,
      executionId: 'exec-2',
      generatorIndex: 0,
      responseId: 't2-r0',
      inputTokens: 1_500,
      cacheReadTokens: 51_000,
      cacheWriteTokens: 0,
      outputTokens: 200,
      startTimeMs: 20_100,
    })
    expect(acceptedNew).toBe(true)
  })

  it('tracks an in-flight 15-step long turn within 1% of true 96%+ hit rate even before PromptResponse', () => {
    const acc = new TurnUsageAccounting({ initialContextTokens: 163_519 })
    // Simulated real Turn 5 progression (15 intermediate steps, no final step yet)
    const realSteps = [
      { in: 4425, cr: 163519, out: 4604 },
      { in: 6224, cr: 167945, out: 1816 },
      { in: 5372, cr: 174170, out: 2482 },
      { in: 3501, cr: 179543, out: 2050 },
      { in: 4931, cr: 183045, out: 1702 },
      { in: 6824, cr: 187977, out: 1117 },
      { in: 2553, cr: 194741, out: 820 },
      { in: 2324, cr: 197252, out: 717 },
      { in: 4008, cr: 199577, out: 1386 },
      { in: 4736, cr: 203586, out: 756 },
      { in: 2536, cr: 207957, out: 740 },
      { in: 2306, cr: 209079, out: 1430 },
      { in: 3832, cr: 209336, out: 1267 },
      { in: 4622, cr: 212881, out: 1177 },
      { in: 5992, cr: 217504, out: 2986 },
    ]

    let realIn = 0
    let realCR = 0
    let emitIn = 0
    let emitCR = 0

    for (let i = 0; i < realSteps.length; i += 1) {
      const st = realSteps[i]!
      realIn += st.in
      realCR += st.cr
      // Deliver previous step's OTel asynchronously before current step settles
      if (i > 0) {
        const prev = realSteps[i - 1]!
        acc.noteOtelUsage({
          sessionId: 'long-turn',
          executionId: 'exec-5',
          generatorIndex: i - 1,
          responseId: `resp-${i - 1}`,
          inputTokens: prev.in,
          cacheReadTokens: prev.cr,
          cacheWriteTokens: 0,
          outputTokens: prev.out,
        })
      }
      acc.noteObservedUsed(st.in + st.cr + st.out)
      const u = acc.emitIntermediateStep()!
      emitIn += u.inputTokens
      emitCR += u.cacheReadTokens ?? 0
    }

    const realRate = realCR / (realIn + realCR)
    const emitRate = emitCR / (emitIn + emitCR)
    expect(realRate).toBeGreaterThan(0.96)
    expect(Math.abs(emitRate - realRate)).toBeLessThan(0.01)
  })

  it('ContinuationState tolerates mid-turn reasoningEffort drift (cold catalog discovery) while rejecting model/system changes', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'call ping' }], source: { kind: 'user' } })
    const step1Opts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('medium'),
      system: 'sys-prompt',
      messages: [u1],
    }
    const cont = new ContinuationState(step1Opts)
    const call1 = {
      type: 'tool-call' as const,
      id: ToolCallId('dsh-tools-1'),
      name: 'mcp__probe__ping',
      arguments: '{"text":"a"}',
    }
    cont.emitted(call1)

    const nextMessages = [
      u1,
      createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }),
      createToolResultMessage({
        callId: ToolCallId('dsh-tools-1'),
        content: [{ type: 'text', text: 'pong:a' }],
        isError: false,
      }),
    ]

    // Cold-start catalog updates default effort from medium -> high between Step 1 and Step 2
    expect(
      cont.accepts(
        {
          ...step1Opts,
          reasoningEffort: ReasoningEffortId('high'),
          messages: nextMessages,
        },
        1,
      ),
    ).toBe(true)

    // Changing model or system mid-turn must still be rejected
    expect(
      cont.accepts(
        {
          ...step1Opts,
          model: 'claude-opus-5-5',
          reasoningEffort: ReasoningEffortId('high'),
          messages: nextMessages,
        },
        1,
      ),
    ).toBe(false)
    expect(
      cont.accepts(
        {
          ...step1Opts,
          system: 'changed-system',
          messages: nextMessages,
        },
        1,
      ),
    ).toBe(false)
  })

  it('persists lastContextTokens in sessions.json and restores it on resume/fork only within warm TTL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-persist-'))
    try {
      const store = createFileSessionStore(dir)
      const coordinator = new SessionCoordinator('/work', store)
      const fakeLink = {} as AgentLink
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
      const opts: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        messages: [u1],
      }

      const live = coordinator.registerNew({
        key: 'dsh-1::chat',
        sessionId: 'acp-sess-1',
        link: fakeLink,
        options: opts,
        systemViaMeta: true,
      })
      live.lastContextTokens = 20_429
      coordinator.advance(live, opts, [{ type: 'text', text: 'world' }], true, 'delivered')
      await store.flush()

      const disk = await readSessionMap(dir)
      expect(disk['dsh-1::chat']?.lastContextTokens).toBe(20_429)

      // Fresh resume within warm TTL restores lastContextTokens
      const coord2 = new SessionCoordinator('/work', store)
      const warmEntry = {
        sessionId: 'acp-sess-1',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash([{ type: 'text', text: 'world' }]),
        route: routeFingerprint(opts),
        routeBase: routeBaseFingerprint(opts),
        routeSystem: routeSystemFingerprint(opts),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        updatedAt: Date.now() - 30_000,
        lastContextTokens: 20_429,
      }
      const resumedWarm = coord2.registerResumed({
        key: 'dsh-1::chat',
        entry: warmEntry,
        link: fakeLink,
        usesTools: true,
      })
      expect(resumedWarm.lastContextTokens).toBe(20_429)

      // Fork from warm entry also inherits lastContextTokens
      const forkedWarm = coord2.registerForked({
        key: 'dsh-fork::chat',
        sessionId: 'acp-fork-1',
        parentEntry: warmEntry,
        link: fakeLink,
        usesTools: true,
        route: warmEntry.route,
        routeBase: warmEntry.routeBase,
        routeSystem: warmEntry.routeSystem,
      })
      expect(forkedWarm.lastContextTokens).toBe(20_429)

      // Stale entry (> PERSISTED_CACHE_WARM_TTL_MS) must NOT assume warm cache
      const resumedStale = coord2.registerResumed({
        key: 'dsh-stale::chat',
        entry: { ...warmEntry, updatedAt: Date.now() - PERSISTED_CACHE_WARM_TTL_MS - 60_000 },
        link: fakeLink,
        usesTools: true,
      })
      expect(resumedStale.lastContextTokens).toBeUndefined()

      await store.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Batch 2 P2 #15: rejects late single-step (generatorIndex=0) OTel span from prior turn before turnStartedAtMs without hijacking executionId', () => {
    const bound: string[] = []
    const now = Date.now()
    const accounting = new TurnUsageAccounting({
      initialContextTokens: 12_000,
      turnStartedAtMs: now,
      onExecutionBound: (id) => bound.push(id),
    })

    // 前轮单步晚到 span（generatorIndex === 0，startTimeMs 早于本轮启动 5s）必须被拒绝，不能劫持 #executionId
    expect(
      accounting.noteOtelUsage({
        sessionId: 'sid-1',
        executionId: 'exec-prior-1',
        generatorIndex: 0,
        responseId: 'resp-prior',
        startTimeMs: now - 5_000,
        inputTokens: 1_000,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 0,
      }),
    ).toBe(false)
    expect(bound).toEqual([])

    // 本轮真实 span（exec-curr-2）仍能正常绑定并计入
    expect(
      accounting.noteOtelUsage({
        sessionId: 'sid-1',
        executionId: 'exec-curr-2',
        generatorIndex: 0,
        responseId: 'resp-curr',
        startTimeMs: now + 100,
        inputTokens: 200,
        outputTokens: 80,
        reasoningTokens: 20,
        cacheReadTokens: 12_000,
        cacheWriteTokens: 0,
      }),
    ).toBe(true)
    expect(bound).toEqual(['exec-curr-2'])
  })

  it('auto-calibrates non-zero generatorIndex base offset (e.g. resumed session starting at index 2) without breaking 0-based out-of-order arrival', () => {
    // 1. Non-zero starting generatorIndex (2, 3, 4) in a resumed session
    const observedContexts: number[] = []
    const resumed = new TurnUsageAccounting({
      initialContextTokens: 20_000,
      onContextObserved: (n) => observedContexts.push(n),
    })

    // Step 0 emits before OTel arrives (optimistic prefix estimate)
    resumed.noteObservedUsed(22_000)
    const s0 = resumed.emitIntermediateStep()!
    expect(s0.cacheReadTokens).toBe(20_000)

    // OTel for Step 0 arrives with generatorIndex=2 (actual: cache expired, 100% input)
    expect(
      resumed.noteOtelUsage({
        sessionId: 'sid-offset',
        executionId: 'exec-offset',
        generatorIndex: 2,
        responseId: 'r-2',
        inputTokens: 21_500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
      }),
    ).toBe(true)

    // Step 1 arrives with generatorIndex=3: step 0's true OTel (index 2) self-heals cumulative cache hit rate!
    resumed.noteObservedUsed(24_000)
    const s1 = resumed.emitIntermediateStep()!
    const cumIn = s0.inputTokens + s1.inputTokens
    const cumCR = (s0.cacheReadTokens ?? 0) + (s1.cacheReadTokens ?? 0)
    // True through step 1: step0=(21.5k in, 0 cr) + step1=(~2.5k in, 21.5k cr) => ~50% hit, NOT 90%+
    expect(cumCR / (cumIn + cumCR)).toBeLessThan(0.55)

    // Final step OTel arrives with generatorIndex=4 and updates nextContext accurately
    expect(
      resumed.noteOtelUsage({
        sessionId: 'sid-offset',
        executionId: 'exec-offset',
        generatorIndex: 4,
        responseId: 'r-4',
        inputTokens: 1_200,
        cacheReadTokens: 24_000,
        cacheWriteTokens: 0,
        outputTokens: 400,
      }),
    ).toBe(true)
    resumed.reconcileFinalStep({
      inputTokens: 25_000,
      cachedReadTokens: 45_500,
      cachedWriteTokens: 0,
      outputTokens: 1_100,
      totalTokens: 71_600,
    })
    expect(observedContexts.at(-1)).toBe(25_200)

    // 2. 0-based out-of-order arrival: step 1 arrives before step 0 -> must NOT falsely shift offset to 1
    const ooo = new TurnUsageAccounting({ initialContextTokens: 10_000 })
    ooo.noteObservedUsed(11_000)
    ooo.emitIntermediateStep() // emittedSteps = 1
    ooo.noteObservedUsed(12_000) // hasFreshObservation = true -> maxExpectedStepIdx = 1
    expect(
      ooo.noteOtelUsage({
        sessionId: 'sid-ooo',
        executionId: 'exec-ooo',
        generatorIndex: 1,
        responseId: 'ooo-1',
        inputTokens: 1_500,
        cacheReadTokens: 10_500,
        cacheWriteTokens: 0,
        outputTokens: 200,
      }),
    ).toBe(true)
    // Step 1 matches generatorIndex=1 directly (not offset-shifted)
    const oooS1 = ooo.emitIntermediateStep()!
    expect(oooS1.cacheReadTokens).toBe(10_500)
    expect(oooS1.inputTokens).toBe(1_500)
  })
})
