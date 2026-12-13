/**
 * 会话核心逻辑、持久化及 adapter / PromptTurn 回归测试。
 * adapter 回归使用受控 AgentLink 与本地 MCP 桥，不启动官方 agy 或访问凭据。
 *
 * 所有涉及真实 ACP 进程、MCP 桥、工具续轮、取消宽限、多账号切换与并发的端到端测试
 * 均在 `tests/real-session-core.test.ts` 中使用本机真实 `agy acp` 与真实凭据运行。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions as LlmGenerateOptions, RequestMessage, StreamChunk, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'

type GenerateOptions = LlmGenerateOptions<string>
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { AGY_LINK_ERROR, AgentLinkError } from '../src/protocol/agent-link.js'
import type { AgentLink, AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter, buildSessionMeta, classifyTurnOutcome } from '../src/session/adapter.js'
import { CatalogStore, defaultContextWindowFor } from '../src/session/catalog-store.js'
import { findModelSelector, findThoughtLevelSelector, normalizeEffort } from '../src/session/model-router.js'
import { describePermissionRequest, parsePermissionHandoff } from '../src/session/permission.js'
import { SessionCoordinator, evaluateCompactionForkSource, evaluateRecordContinuity } from '../src/session/session-coordinator.js'
import {
  ContinuationState,
  DSH_TOOL_RESULT_PRUNE_MARKER,
  ROUTE_FINGERPRINT_VERSION,
  coreMessages,
  corePrefixHash,
  coreSkeletonPrefixHash,
  developerMessageDigests,
  hasMatchingLateToolResults,
  historyMessageMatches,
  incrementalMessages,
  outputHash,
  prefixHash,
  prefixMatches,
  rotateContinuation,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
} from '../src/session/session-reuse.js'
import { createFileSessionStore, pruneSessionMap, readSessionMap } from '../src/session/session-store.js'
import type { SessionMapEntry } from '../src/session/session-store.js'
import {
  COMPACTION_SCOPE_CLOSE,
  COMPACTION_SCOPE_OPEN,
  MID_TURN_EVENTS_CLOSE,
  MID_TURN_EVENTS_OPEN,
  buildCompactionDeltaPrompt,
  fitMessagesToBudget,
  buildFullPrompt,
  buildMidTurnHostContent,
  currentRequestBlock,
  encodeMessage,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
  latestUserRequest,
} from '../src/session/transcript.js'
import { parsePromptTranscript } from './helpers/transcript-parser.js'
import { AGY_TURN_ERROR, PromptTurn, describeUpstreamErrorNotice } from '../src/session/turn-runner.js'
import { TurnUsageAccounting } from '../src/session/usage-accounting.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function seedSessionMap(dir: string, entries: Record<string, SessionMapEntry>): Promise<void> {
  const store = createFileSessionStore(dir)
  for (const [key, value] of Object.entries(entries)) store.set(key, value)
  await store.close()
}

function configOptionsFor(
  modelId: string,
  effort: 'low' | 'medium' | 'high' | 'xhigh',
  efforts: Array<{ value: string; name: string }> = [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
): SessionConfigOption[] {
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: modelId,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      ],
    },
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      currentValue: effort,
      options: efforts,
    },
  ]
}

describe('v1.0 session core invariants and adapter regressions', () => {
  it('session-store persists routeVersion, routeBase, and accountId strictly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-smap-'))
    dirs.push(dir)
    const msg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const entry = {
      sessionId: 'acp-sess-1',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([msg]),
      outputHash: outputHash([{ type: 'text', text: 'hi' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'acc_work_1',
      updatedAt: Date.now(),
    }
    await seedSessionMap(dir, { 'dsh-1::chat': entry })
    const reloaded = await readSessionMap(dir)
    expect(reloaded['dsh-1::chat']?.routeVersion).toBe(ROUTE_FINGERPRINT_VERSION)
    expect(reloaded['dsh-1::chat']?.routeBase).toBe(entry.routeBase)
    expect(reloaded['dsh-1::chat']?.accountId).toBe('acc_work_1')

    // 非法 routeBase 或空白 accountId 必须被拒收（不静默接受脏数据）
    await seedSessionMap(dir, { 'dsh-bad-rb::chat': { ...entry, routeBase: 'not-a-hash' } })
    await seedSessionMap(dir, { 'dsh-bad-acc::chat': { ...entry, accountId: '   ' } })
    const checked = await readSessionMap(dir)
    expect(checked['dsh-bad-rb::chat']).toBeUndefined()
    expect(checked['dsh-bad-acc::chat']).toBeUndefined()
  })

  it('ContinuationState ignores dynamic tool additions mid-turn and rotateContinuation advances ledger', () => {
    const toolA: ToolSchema = { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }
    const toolB: ToolSchema = { name: 'bcdp_click', description: 'click', parameters: { type: 'object', properties: {} } }
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'open page' }], source: { kind: 'user' } })
    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [u1],
      tools: [toolA],
    }
    const host = { continuation: new ContinuationState(baseOpts) }
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-1'), name: 'read', arguments: '{}' }
    host.continuation.emitted(call1)

    const step2Opts: GenerateOptions = {
      ...baseOpts,
      tools: [toolA, toolB],
      messages: [
        u1,
        createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }),
        createToolResultMessage({ callId: ToolCallId('dsh-tools-1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
      ],
    }
    expect(host.continuation.accepts(step2Opts, 1)).toBe(true)

    // 轮换账本后，第二段工具调用同样可通过 accepts()
    rotateContinuation(host, step2Opts)
    const call2 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-2'), name: 'bcdp_click', arguments: '{}' }
    host.continuation.emitted(call2)
    const step3Opts: GenerateOptions = {
      ...step2Opts,
      messages: [
        ...step2Opts.messages,
        createAssistantMessage({ content: [call2], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }),
        createToolResultMessage({ callId: ToolCallId('dsh-tools-2'), content: [{ type: 'text', text: 'clicked' }], isError: false }),
      ],
    }
    expect(host.continuation.accepts(step3Opts, 1)).toBe(true)
  })

  it('tolerates host in-place system-role message refresh during tool continuation and across turns without cold replay', () => {
    const sysV1 = createSystemMessage('Enabled engines: exa, tavily, wechat.')
    const sysV2 = createSystemMessage('Enabled engines: exa, firecrawl, tavily.')
    const sysAppended = createSystemMessage('Updated system notice.')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run test' }], source: { kind: 'user' } })
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-sys-1'), name: 'wait_agent', arguments: '{}' }
    const a1 = createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr1 = createToolResultMessage({ callId: ToolCallId('dsh-tools-sys-1'), content: [{ type: 'text', text: '{"timedOut":true}' }], isError: false })

    // 1. 工具续轮中途宿主原地替换 messages[0]（surfaceOp: replace）：必须继续接受，不得强杀会话
    const step1Opts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [sysV1, u1],
    }
    const cont = new ContinuationState(step1Opts)
    cont.emitted(call1)
    expect(cont.accepts({ ...step1Opts, messages: [sysV2, u1, a1, tr1] }, 1)).toBe(true)
    // 宿主在工具续轮尾部追加新的 system 消息同样不得打断续轮
    expect(cont.accepts({ ...step1Opts, messages: [sysV2, u1, a1, tr1, sysAppended] }, 1)).toBe(true)
    // 但若删掉 system 槽位或改写用户消息，仍必须拒绝
    expect(cont.accepts({ ...step1Opts, messages: [u1, a1, tr1] }, 1)).toBe(false)
    const tamperedU1 = createUserMessage({ content: [{ type: 'text', text: 'other' }], source: { kind: 'user' } })
    expect(cont.accepts({ ...step1Opts, messages: [sysV2, tamperedU1, a1, tr1] }, 1)).toBe(false)

    // 2. 跨回合复用：原地刷新 role='system' 不改变 prefixHash，不得误触发 reset-fresh 全量冷重放
    const reply1 = createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })
    const sent = [sysV1, u1]
    const sentHash = prefixHash(sent)
    expect(prefixMatches([sysV2, u1, reply1, u2], sent.length, sentHash)).toBe(true)

    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
    const record = {
      sessionId: 'acp-sys-refresh',
      cwd: '/work',
      sentCount: sent.length,
      sentHash,
      outputHash: outputHash(reply1.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }
    expect(evaluateRecordContinuity(record, { ...base, messages: [sysV2, u1, reply1, u2] }, '/work', 'primary'))
      .toEqual({ ok: true, needsConfigUpdate: false })
  })

  it('evaluateRecordContinuity allows in-place effort/model switch without replay, resets on account/cwd/inFlight/compaction, rejects system change', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } })
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'SYS' }
    const effort = (id: string) => ReasoningEffortId(id)
    const record = {
      sessionId: 'acp-e',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash(a1.content),
      route: routeFingerprint({ ...base, reasoningEffort: effort('high') }),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }

    // 1. 仅思考档位变化 → 允许原位复用/resume（免重放），标 needsConfigUpdate: true
    expect(evaluateRecordContinuity(record, { ...base, reasoningEffort: effort('low'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toEqual({ ok: true, needsConfigUpdate: true })
    // 2. 切换账号 → reset-fresh（不跨账号 resume）
    expect(evaluateRecordContinuity(record, { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'acc_2'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 3. 同 provider 切换模型（system 不变）→ 允许原位复用/resume（免重放），标 needsConfigUpdate: true
    expect(evaluateRecordContinuity(record, { ...base, model: 'claude-sonnet-5-5', reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toEqual({ ok: true, needsConfigUpdate: true })
    // 4. 换系统提示 → unrecoverable
    expect(evaluateRecordContinuity(record, { ...base, system: 'OTHER', reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })
    // 5. 旧映射同时缺少 routeBase / routeSystem 时保持保守语义
    const legacy = { ...record } as Record<string, unknown>
    delete legacy.routeBase
    delete legacy.routeSystem
    expect(evaluateRecordContinuity(legacy as never, { ...base, reasoningEffort: effort('low'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })
    // 6. 工作目录变化 → reset-fresh（换启动目录后不判死老会话）
    expect(evaluateRecordContinuity(record, { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/other-work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 7. 上一轮在途中断（inFlight: true）→ reset-fresh（不复用脏会话也不判死）
    expect(evaluateRecordContinuity({ ...record, inFlight: true }, { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 8. 上下文压缩（/compact）使消息条数 ≤ sentCount 且含 compact-checkpoint → reset-fresh（不得误判死）
    const compactedRecord = { ...record, sentCount: 413 }
    const checkpoint = createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'compact-checkpoint' } as never,
    }) as RequestMessage
    expect(evaluateRecordContinuity(compactedRecord, { ...base, reasoningEffort: effort('high'), messages: [checkpoint, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 无 compact-checkpoint 且条数未增长仍保持 unrecoverable
    expect(evaluateRecordContinuity(compactedRecord, { ...base, reasoningEffort: effort('high'), messages: [u1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })

    // 9. 新增消息包含未匹配的工具结果（如长挂起审批/ask_user_question 期间上游 ACP 回合提前结束，Issue #19）→ reset-fresh 而非永久锁死
    const aTool = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('dsh-tools-abc123def456-1'), name: 'ask_user_question', arguments: '{}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const toolRes = createToolResultMessage({
      callId: ToolCallId('dsh-tools-abc123def456-1'),
      content: [{ type: 'text', text: '选择方案 B' }],
      isError: false,
    })
    const toolRecord = { ...record, outputHash: outputHash(aTool.content) }
    expect(evaluateRecordContinuity(toolRecord, { ...base, reasoningEffort: effort('high'), messages: [u1, aTool, toolRes] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
  })

  it('resets only complete output-anchored late results, preserving replay and developer retirement', async () => {
    const user = createUserMessage({ content: [{ type: 'text', text: 'run long tools' }], source: { kind: 'user' } })
    const hostNotice = createUserMessage({ content: [{ type: 'text', text: 'host notification' }], source: { kind: 'time-context' } as never })
    const developer = createDeveloperMessage({ content: [{ type: 'text', text: 'retirable context' }], source: { kind: 'system-prompt' } })
    const base: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [developer, user] }
    const calls: ToolCallBlock[] = ['late-a', 'late-b'].map((id) => ({
      type: 'tool-call', id: ToolCallId(id), name: 'long_tool', arguments: '{}',
    }))
    const assistant = (content: ContentBlock[]) => createAssistantMessage({ content, source: { provider: base.provider, model: base.model } })
    const result = (id: string) => createToolResultMessage({ callId: ToolCallId(id), content: [{ type: 'text', text: `completed:${id}` }], isError: false })
    const record: SessionMapEntry = {
      sessionId: 'old-acp', cwd: '/work', sentCount: base.messages.length, sentHash: prefixHash(base.messages),
      coreSentCount: coreMessages(base.messages).length, coreSentHash: corePrefixHash(base.messages),
      sentDeveloperDigests: developerMessageDigests(base.messages), outputHash: outputHash(calls),
      route: routeFingerprint(base), routeBase: routeBaseFingerprint(base), routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION, updatedAt: Date.now(),
    }
    const fresh = [assistant([calls[0]!]), assistant([calls[1]!]), result('late-b'), result('late-a')]
    for (const prefix of [base.messages, [user]]) {
      const options = { ...base, messages: [...prefix, ...fresh] }
      expect(evaluateRecordContinuity(record, options, '/work')).toMatchObject({ kind: 'reset-fresh' })
      const replay = parsePromptTranscript(await buildFullPrompt(undefined, options.messages, [], { supported: false }))
      expect(replay.entries).toEqual(options.messages.map((m) => m.role === 'tool'
        ? { role: m.role, content: m.content, toolCallId: m.toolCallId, isError: false }
        : { role: m.role, content: m.content }))
    }
    // 注入的 system/developer 消息不改变调用所属轮次。
    expect(evaluateRecordContinuity(record, { ...base, messages: [...base.messages, fresh[0]!, fresh[1]!, developer, ...fresh.slice(2)] }, '/work'))
      .toMatchObject({ kind: 'reset-fresh' })
    expect(evaluateRecordContinuity(record, { ...base, messages: [...base.messages, fresh[0]!, fresh[1]!, fresh[2]!, hostNotice, fresh[3]!] }, '/work'))
      .toMatchObject({ kind: 'reset-fresh' })

    // 合法宿主上下文可前置或穿插于输出片段；按 assistant 内容顺序锚定输出。
    const notices = [createSystemMessage('dynamic system'), developer, ...['time-context', 'agent-message', 'subagent-settled'].map((kind) =>
      createUserMessage({ content: [{ type: 'text', text: `notice:${kind}` }], source: { kind } as never }))]
    for (const notice of notices) {
      for (const messages of [[notice, ...fresh], [fresh[0]!, notice, ...fresh.slice(1)],
        [fresh[0]!, fresh[1]!, fresh[2]!, notice, fresh[3]!]]) {
        expect(evaluateRecordContinuity(record, { ...base, messages: [...base.messages, ...messages] }, '/work'))
          .toMatchObject({ kind: 'reset-fresh' })
      }
    }
    for (const kind of [undefined, 'user', 'schedule', 'im', 'webhook']) {
      const request = { role: 'user', content: [{ type: 'text', text: `request:${kind}` }],
        ...(kind === undefined ? {} : { source: { kind } }) } as RequestMessage
      for (const messages of [[assistant(calls), request, result('late-a'), result('late-b')],
        [fresh[0]!, request, ...fresh.slice(1)], [request, ...fresh],
        [...fresh, request, assistant([{ type: 'text', text: 'new response' }])]]) {
        expect(evaluateRecordContinuity(record, { ...base, messages: [...base.messages, ...messages] }, '/work'), `cross ${kind} request`)
          .toMatchObject({ kind: 'unrecoverable' })
      }
      // 完成本批结果之后的新请求允许存在，但不再接收 assistant/tool。
      expect(evaluateRecordContinuity(record, { ...base, messages: [...base.messages, ...fresh, request] }, '/work'))
        .toMatchObject({ kind: 'reset-fresh' })
    }

    const invalid: Array<[string, RequestMessage[], string | undefined]> = [
      ['orphan', [assistant(calls), result('orphan')], record.outputHash],
      ['duplicate result', [assistant(calls), result('late-a'), result('late-a'), result('late-b')], record.outputHash],
      ['missing result', [assistant(calls), result('late-a')], record.outputHash],
      ['cross user turn', [assistant(calls), user, result('late-a'), result('late-b')], record.outputHash],
      ['cross assistant turn', [assistant(calls), result('late-a'), assistant([{ type: 'text', text: 'later turn' }]), result('late-b')], record.outputHash],
      ['assistant after complete results', [...fresh, assistant([{ type: 'text', text: 'later turn' }])], record.outputHash],
      ['results before output', [result('late-a'), assistant(calls), result('late-b')], record.outputHash],
      ['changed output', [assistant([{ ...calls[0]!, arguments: '{"changed":true}' }, calls[1]!]), result('late-a'), result('late-b')], record.outputHash],
      ['missing output hash', fresh, undefined],
      ['duplicate call', [assistant([calls[0]!, calls[0]!]), result('late-a')], outputHash([calls[0]!, calls[0]!])],
      ['no call', [assistant([{ type: 'text', text: 'done' }]), result('late-a')], outputHash([{ type: 'text', text: 'done' }])],
      ['empty call ID', [assistant([{ ...calls[0]!, id: ToolCallId('') }]), result('')], outputHash([{ ...calls[0]!, id: ToolCallId('') }])],
    ]
    for (const [label, messages, hash] of invalid) {
      expect(evaluateRecordContinuity({ ...record, outputHash: hash }, { ...base, messages: [...base.messages, ...messages] }, '/work'), label)
        .toMatchObject({ kind: 'unrecoverable' })
    }
    // 前缀中的旧调用不能为本轮孤立结果提供匹配。
    const prior = [...base.messages, assistant([calls[0]!]), result('late-a'), user]
    expect(evaluateRecordContinuity({ ...record, sentCount: prior.length, sentHash: prefixHash(prior), outputHash: outputHash([calls[1]!]) }, {
      ...base, messages: [...prior, assistant([calls[1]!]), result('late-a')],
    }, '/work')).toMatchObject({ kind: 'unrecoverable' })
    expect(evaluateRecordContinuity(record, { ...base, system: 'changed system', messages: [...base.messages, ...fresh] }, '/work'))
      .toMatchObject({ kind: 'unrecoverable' })
    // 已取消回合仍跳过残余工具结果，继续发送新的用户输入。
    expect(evaluateRecordContinuity({ ...record, cancelled: true }, {
      ...base, messages: [...base.messages, assistant(calls), result('orphan'),
        createUserMessage({ content: [{ type: 'text', text: 'continue after cancel' }], source: { kind: 'user' } })],
    }, '/work')).toMatchObject({ ok: true })

    const latestResult = createToolResultMessage({ callId: calls[1]!.id, content: [{ type: 'text', text: 'latest-result-'.repeat(1000) }], isError: false })
    const budgeted = parsePromptTranscript(await buildFullPrompt(undefined, [...base.messages, assistant(calls), result('late-a'), latestResult], [], {
      supported: false, byteBudget: 1000,
    }))
    expect(budgeted.entries.at(-1)).toEqual({ role: 'tool', toolCallId: calls[1]!.id, content: latestResult.content, isError: false })

    // 内存与磁盘使用相同决策；拒绝时保留映射，合法迟到结果改为写入 resetPending 磁盘占位（防止重建失败后重启锁死，Issue #23）。
    for (const inMemory of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'agy-late-record-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      store.set('late::chat', record)
      const coordinator = new SessionCoordinator('/work', store)
      if (inMemory) coordinator.registerResumed({ key: 'late::chat', entry: record, link: { closed: false } as AgentLink, usesTools: true })
      const decide = (messages: RequestMessage[]) => coordinator.decide({
        key: 'late::chat', options: { ...base, messages: [...base.messages, ...messages] },
        hasPriorHistory: true, resumeEnabled: true, hasValidBridgeScope: () => true,
      })
      try {
        expect(await decide([assistant(calls), result('orphan')])).toMatchObject({ kind: 'unrecoverable' })
        expect(await store.get('late::chat')).toMatchObject({ sessionId: 'old-acp' })
        expect(await decide(fresh)).toMatchObject({ kind: 'reset-fresh' })
        expect(coordinator.getLive('late::chat')).toBeUndefined()
        expect(await store.get('late::chat')).toMatchObject({ sessionId: 'old-acp', resetPending: true })
      } finally {
        await store.close()
      }
    }
  })

  it.each([undefined, 'user', 'schedule', 'im', 'webhook'])('preserves the entire latest tool batch over budget (request source=%s)', async (kind) => {
    const request = { role: 'user', content: [{ type: 'text', text: `current-request:${kind}` }],
      ...(kind === undefined ? {} : { source: { kind } }) } as RequestMessage
    const assistant = (content: ContentBlock[]) => createAssistantMessage({ content, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const calls: ToolCallBlock[] = ['old', 'current-a', 'current-b'].map((id) => ({
      type: 'tool-call', id: ToolCallId(id), name: 'read', arguments: '{}',
    }))
    const results = calls.map((call) => createToolResultMessage({ callId: call.id,
      content: [{ type: 'text', text: `${call.id}:` + 'x'.repeat(100 * 1024) }], isError: false }))
    const notices = ['time-context', 'agent-message', 'subagent-settled'].map((source) =>
      createUserMessage({ content: [{ type: 'text', text: `notice:${source}` }], source: { kind: source } as never }))
    const messages = [request, assistant([calls[0]!]), results[0]!, assistant(calls.slice(1)),
      notices[0]!, results[1]!, notices[1]!, results[2]!, notices[2]!]
    let report: unknown
    const prompt = await buildFullPrompt(undefined, messages, [], {
      supported: false, byteBudget: 1000, onBudget: (value) => { report = value },
    })
    const entries = parsePromptTranscript(prompt).entries
    for (const result of results.slice(1)) {
      expect(entries.find((entry) => entry.role === 'tool' && entry.toolCallId === result.toolCallId))
        .toEqual({ role: 'tool', toolCallId: result.toolCallId, content: result.content, isError: false })
    }
    expect(JSON.stringify(entries)).not.toContain('old:' + 'x'.repeat(100))
    expect(report).toMatchObject({ elidedToolResults: 1 })
    expect(latestUserRequest(messages)).toBe(request)
    expect(prompt.at(-1)).toEqual(currentRequestBlock(messages))
    expect(currentRequestBlock(messages)).toMatchObject({ type: 'text', text: expect.stringContaining(`current-request:${kind}`) })

    // 最终文字 assistant 已消费本批结果，不能再把它们当成待续轮输出保护。
    const finished = [...messages, assistant([{ type: 'text', text: 'final answer' }]), notices[0]!]
    const finishedPrompt = await buildFullPrompt(undefined, finished, [], {
      supported: false, byteBudget: 1000, onBudget: (value) => { report = value },
    })
    expect(report).toMatchObject({ elidedToolResults: 3 })
    expect(JSON.stringify(finishedPrompt)).not.toContain('x'.repeat(100))
    expect(finishedPrompt.at(-1)).toEqual(currentRequestBlock(finished))

    // 新请求前的工具历史仍可裁剪，不能因曾经是最新一批而永久保留。
    const newer = createUserMessage({ content: [{ type: 'text', text: 'new request' }], source: { kind: 'user' } })
    const historical = await buildFullPrompt(undefined, [...messages, newer], [], { supported: false, byteBudget: 1000 })
    expect(JSON.stringify(historical)).not.toContain('x'.repeat(100))
    expect(historical.at(-1)).toEqual(currentRequestBlock([newer]))
  })

  it.each([[true, false, false], [false, false, false], [true, true, false], [true, false, true]])('replays a late MCP result (or plain follow-up) without reusing diverged session and revokes the old scope (tools=%s, prior cancellation=%s, plain followup=%s)', async (withTools, cancelFirst, plainFollowup) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-late-adapter-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const clients: Client[] = []
    const prompts: Array<Parameters<AgentLink['prompt']>[0]> = []
    let handlers!: AgentLinkHandlers
    let settlePrompt!: (response: { stopReason: 'end_turn' }) => void
    const pendingPrompt = new Promise<{ stopReason: 'end_turn' }>((resolve) => { settlePrompt = resolve })
    let pendingCall: Promise<unknown> | undefined
    let pendingSettled = false
    let oldEndpoint!: { url: string; headers: Record<string, string> }
    let newCount = 0
    let cancelled = 0
    let resumed = 0
    let recycled = 0
    const abort = new AbortController()
    let settleCancelled!: (response: { stopReason: 'cancelled' }) => void
    const cancelledPrompt = new Promise<{ stopReason: 'cancelled' }>((resolve) => { settleCancelled = resolve })
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
        newCount += 1
        if (newCount === 1) {
          const server = params.mcpServers[0]!
          if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
          oldEndpoint = { url: server.url, headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) }
          const client = new Client({ name: 'late-result-test', version: '1' })
          clients.push(client)
          await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
          }))
        }
        if (newCount === 2) expect(params.mcpServers).toHaveLength(withTools ? 1 : 0)
        return { sessionId: `late-acp-${newCount}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
        if (cancelFirst && !abort.signal.aborted) {
          // 真实 PromptTurn 先进入在途取消，随后由 cancel 回包结束旧 prompt。
          queueMicrotask(() => abort.abort())
          return cancelledPrompt
        }
        prompts.push(params)
        if (prompts.length === 1) {
          // MCP 挂起并交付 DSH 后，由测试单独结束 prompt，模拟上游超时后继续结束。
          pendingCall = clients[0]!.callTool({ name: 'long_tool', arguments: {} }).catch((error: unknown) => error)
            .finally(() => { pendingSettled = true })
          return pendingPrompt
        }
        handlers.onSessionUpdate?.({ sessionId: params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' },
        } })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
      resumeSession: async () => { resumed += 1; throw new Error('must not resume expired prompt') },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => { cancelled += 1; settleCancelled({ stopReason: 'cancelled' }) },
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work', catalog: new CatalogStore({ cacheDir: dir }), sessionStore: store,
      getLink: async (h) => { handlers = h; return link },
      recycleLink: async () => { recycled += 1 },
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    let base: GenerateOptions = {
      provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'late-dsh' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run long tool' }], source: { kind: 'user' } })],
      tools: [{ name: 'long_tool', description: 'long tool', parameters: { type: 'object', properties: {} } }],
    }
    const run = async (options: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      const finishes: string[] = []
      for await (const chunk of adapter.stream(options)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
      }
      return { blocks, finishes }
    }
    try {
      if (cancelFirst) {
        const initial = await run({ ...base, signal: abort.signal })
        expect(initial.finishes).toEqual(['aborted'])
        await new Promise<void>((resolve) => setImmediate(resolve))
        await store.flush()
        expect((await readSessionMap(dir))['late-dsh::chat']).toMatchObject({ cancelled: true })
        expect((await readSessionMap(dir))['late-dsh::chat']).not.toHaveProperty('inFlight')
        base = { ...base, messages: [...base.messages, createUserMessage({ content: [{ type: 'text', text: 'try the tool again' }], source: { kind: 'user' } })] }
      }
      const first = await run(base)
      expect(first.finishes).toEqual(['tool-calls'])
      const call = first.blocks.find((block) => block.type === 'tool-call')!
      expect(call).toBeDefined()
      expect(adapter.busy).toBe(true)
      expect((await readSessionMap(dir))['late-dsh::chat']).toMatchObject({ inFlight: true })
      settlePrompt({ stopReason: 'end_turn' })
      await new Promise<void>((resolve) => setImmediate(resolve))
      // 工具挂起期间上游提前结束 prompt：已分叉的旧会话必须立刻回收 TurnRegistry/桥挂起项，且绝不能清除磁盘 inFlight。
      expect(adapter.busy).toBe(false)
      expect(adapter.isLinkBusy(link)).toBe(false)
      await expect.poll(() => pendingSettled).toBe(true)
      await store.flush()
      const persisted = (await readSessionMap(dir))['late-dsh::chat']!
      expect(persisted).toMatchObject({ inFlight: true })
      const assistantMsg = createAssistantMessage({ content: first.blocks, source: { provider: base.provider, model: base.model } })
      const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'late result: full successful output' }], isError: false })
      const plainUser = createUserMessage({ content: [{ type: 'text', text: 'switch topic without tool result' }], source: { kind: 'user' } })
      const next = {
        ...base,
        tools: withTools ? base.tools : [],
        messages: plainFollowup ? [...base.messages, assistantMsg, plainUser] : [...base.messages, assistantMsg, result],
      }
      // 重载后磁盘上的 inFlight: true 同样保证不会误复用已分叉的 late-acp-1，统一走 reset-fresh。
      const reloaded = createFileSessionStore(dir)
      const coordinator = new SessionCoordinator('/work', reloaded)
      try {
        expect(await coordinator.decide({
          key: 'late-dsh::chat', options: next,
          hasPriorHistory: true, resumeEnabled: true, hasValidBridgeScope: () => true,
        })).toMatchObject({ kind: 'reset-fresh' })
      } finally {
        await reloaded.close()
      }
      const second = await run(next)
      const obsolete = await fetch(oldEndpoint.url, {
        method: 'POST', headers: { ...oldEndpoint.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'long_tool', arguments: {} } }),
      })
      expect(obsolete.status).toBe(401)
      await obsolete.body?.cancel()
      await expect(clients[0]!.listTools()).rejects.toThrow()
      expect(second.finishes).toEqual(['stop'])
      expect(newCount).toBe(2)
      expect(resumed).toBe(0)
      expect(cancelled).toBe(cancelFirst ? 1 : 0)
      expect(recycled).toBe(0)
      expect(prompts.map((p) => p.sessionId)).toEqual(['late-acp-1', 'late-acp-2'])
      expect(parsePromptTranscript(prompts[1]!.prompt).entries).toEqual([
        ...base.messages.map((message) => ({ role: message.role, content: message.content })),
        { role: 'assistant', content: first.blocks },
        plainFollowup
          ? { role: 'user', content: plainUser.content }
          : { role: 'tool', toolCallId: call.id, content: result.content, isError: false },
      ])
      expect(adapter.busy).toBe(false)
      expect(adapter.isLinkBusy(link)).toBe(false)
      expect(await store.get('late-dsh::chat')).toMatchObject({ sessionId: 'late-acp-2', sentCount: next.messages.length, sentHash: prefixHash(next.messages) })
      // 重建后继续按原有增量语义复用；旧 turn 不应再占用 session 索引。
      await run({ ...next, messages: [...next.messages, createAssistantMessage({ content: second.blocks, source: { provider: base.provider, model: base.model } }),
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })] })
      expect(newCount).toBe(2)
      expect(parsePromptTranscript(prompts[2]!.prompt).entries).toEqual([{ role: 'user', content: [{ type: 'text', text: 'continue' }] }])
      expect(adapter.busy).toBe(false)
    } finally {
      settlePrompt({ stopReason: 'end_turn' })
      await adapter.dispose()
      await Promise.all(clients.map((client) => client.close()))
      await pendingCall
      await store.close()
    }
  })

  it('clears cancellation only at a new prompt boundary, not when a queued tool finish is consumed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-cancel-race-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coordinator = new SessionCoordinator('/work', store)
    const options: GenerateOptions = {
      provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: 'cancel-race' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run tools' }], source: { kind: 'user' } })],
    }
    const live = coordinator.registerNew({
      key: 'cancel-race::chat', sessionId: 'cancel-race-acp', link: { closed: false } as AgentLink,
      options, systemViaMeta: true,
    })
    try {
      live.cancelled = true // 上一轮遗留状态必须在新 prompt 开始时清除。
      await coordinator.markInFlightBeforePrompt(live)
      expect(live.cancelled).toBeUndefined()

      // 本轮 finish 已排队但尚未 advance 时发生取消，后续交付不得覆盖本轮取消。
      coordinator.markCancelled(live.sessionId, false)
      const calls: ToolCallBlock[] = ['call-a', 'call-b'].map((id) => ({ type: 'tool-call', id: ToolCallId(id), name: 'read', arguments: '{}' }))
      coordinator.advance(live, options, calls, false, 'delivered')
      expect(live.cancelled).toBe(true)

      const messages = [
        ...options.messages,
        createAssistantMessage({ content: calls, source: { provider: options.provider, model: options.model } }),
        createToolResultMessage({ callId: calls[0]!.id, content: [{ type: 'text', text: 'partial residual result' }], isError: false }),
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ]
      expect(evaluateRecordContinuity(live, { ...options, messages }, '/work')).toMatchObject({ ok: true })

      // 取消回包先 settle 的交错也不能由排队中的 delivered 清除本轮取消。
      await coordinator.markInFlightBeforePrompt(live)
      expect(live.cancelled).toBeUndefined()
      coordinator.markCancelled(live.sessionId, true)
      coordinator.advance(live, options, calls, true, 'delivered')
      expect(live.cancelled).toBe(true)
     } finally {
      await store.close()
    }
  })

  it('keeps inFlight when prompt settlement races ahead of the consumer advance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-settle-race-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    let handlers!: AgentLinkHandlers
    let promptCount = 0
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async () => ({ sessionId: 'settle-race-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
        promptCount += 1
        handlers.onSessionUpdate?.({ sessionId: params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: promptCount === 1 ? 'first' : 'second' },
        } })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work', catalog: new CatalogStore({ cacheDir: dir }), sessionStore: store,
      getLink: async (h) => { handlers = h; return link },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    const base: GenerateOptions = {
      provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'settle-race-dsh' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'first request' }], source: { kind: 'user' } })],
      tools: [],
    }
    const run = async (options: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(options)) if (chunk.type === 'block-end') blocks.push(chunk.block)
      return blocks
    }
    try {
      const firstBlocks = await run(base)
      const second = {
        ...base,
        messages: [...base.messages,
          createAssistantMessage({ content: firstBlocks, source: { provider: base.provider, model: base.model } }),
          createUserMessage({ content: [{ type: 'text', text: 'second request' }], source: { kind: 'user' } })],
      }
      const stream = adapter.stream(second)[Symbol.asyncIterator]()
      const firstChunk = await stream.next()
      expect(firstChunk.done).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await store.flush()
      expect((await readSessionMap(dir))['settle-race-dsh::chat']).toMatchObject({
        sentCount: base.messages.length, sentHash: prefixHash(base.messages), outputHash: outputHash(firstBlocks), inFlight: true,
      })

      const secondBlocks: ContentBlock[] = []
      for (let chunk = await stream.next(); !chunk.done; chunk = await stream.next()) {
        if (chunk.value.type === 'block-end') secondBlocks.push(chunk.value.block)
      }
      await store.flush()
      expect((await readSessionMap(dir))['settle-race-dsh::chat']).toMatchObject({
        sentCount: second.messages.length, sentHash: prefixHash(second.messages), outputHash: outputHash(secondBlocks),
      })
      expect((await readSessionMap(dir))['settle-race-dsh::chat']).not.toHaveProperty('inFlight')
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('keeps inFlight through a later continuation until that step advances', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-continuation-settle-race-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const client = new Client({ name: 'continuation-settle-race', version: '1' })
    let handlers!: AgentLinkHandlers
    let settlePrompt!: (response: { stopReason: 'end_turn' }) => void
    const pendingPrompt = new Promise<{ stopReason: 'end_turn' }>((resolve) => { settlePrompt = resolve })
    let pendingCall: Promise<unknown> | undefined
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
        const server = params.mcpServers[0]!
        if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
        }))
        return { sessionId: 'continuation-settle-race-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
        pendingCall = client.callTool({ name: 'read', arguments: {} }).then((result) => {
          handlers.onSessionUpdate?.({ sessionId: params.sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continuation output' },
          } })
          settlePrompt({ stopReason: 'end_turn' })
          return result
        }).catch((error: unknown) => error)
        return pendingPrompt
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work', catalog: new CatalogStore({ cacheDir: dir }), sessionStore: store,
      getLink: async (h) => { handlers = h; return link },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    const base: GenerateOptions = {
      provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'continuation-settle-race-dsh' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run tool' }], source: { kind: 'user' } })],
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    }
    try {
      const firstBlocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(base)) if (chunk.type === 'block-end') firstBlocks.push(chunk.block)
      const call = firstBlocks.find((block) => block.type === 'tool-call')
      expect(call).toBeDefined()
      const result = createToolResultMessage({ callId: call!.id, content: [{ type: 'text', text: 'tool output' }], isError: false })
      const next = {
        ...base,
        messages: [...base.messages,
          createAssistantMessage({ content: firstBlocks, source: { provider: base.provider, model: base.model } }), result],
      }
      const stream = adapter.stream(next)[Symbol.asyncIterator]()
      expect((await stream.next()).done).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await store.flush()
      expect((await readSessionMap(dir))['continuation-settle-race-dsh::chat']).toMatchObject({
        sentCount: base.messages.length, sentHash: prefixHash(base.messages), inFlight: true,
      })

      const secondBlocks: ContentBlock[] = []
      for (let chunk = await stream.next(); !chunk.done; chunk = await stream.next()) {
        if (chunk.value.type === 'block-end') secondBlocks.push(chunk.value.block)
      }
      await store.flush()
      expect((await readSessionMap(dir))['continuation-settle-race-dsh::chat']).toMatchObject({
        sentCount: next.messages.length, sentHash: prefixHash(next.messages), outputHash: outputHash(secondBlocks),
      })
      expect((await readSessionMap(dir))['continuation-settle-race-dsh::chat']).not.toHaveProperty('inFlight')
    } finally {
      settlePrompt({ stopReason: 'end_turn' })
      await adapter.dispose()
      await client.close()
      await pendingCall
      await store.close()
    }
  })

  it('persists the advanced cancelled snapshot when cancellation confirmation arrives after cleanup and advance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-delayed-cancel-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const client = new Client({ name: 'delayed-cancel', version: '1' })
    const abort = new AbortController()
    let handlers!: AgentLinkHandlers
    let settleCancelled!: (response: { stopReason: 'cancelled' }) => void
    const cancelledPrompt = new Promise<{ stopReason: 'cancelled' }>((resolve) => { settleCancelled = resolve })
    let pendingCall: Promise<unknown> | undefined
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
        const server = params.mcpServers[0]!
        if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
        }))
        return { sessionId: 'delayed-cancel-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      prompt: () => {
        pendingCall = client.callTool({ name: 'read', arguments: {} }).catch((error: unknown) => error)
        return cancelledPrompt
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined, // 确认由测试在 finish advance 后补发。
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work', catalog: new CatalogStore({ cacheDir: dir }), sessionStore: store,
      getLink: async (h) => { handlers = h; return link },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0, cancelGraceMs: 30_000 }),
    })
    const base: GenerateOptions = {
      provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'delayed-cancel-dsh' as GenerateOptions['sessionId'], signal: abort.signal,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run tool' }], source: { kind: 'user' } })],
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    }
    try {
      const stream = adapter.stream(base)[Symbol.asyncIterator]()
      let toolBlock: ToolCallBlock | undefined
      while (!toolBlock) {
        const chunk = await stream.next()
        expect(chunk.done).toBe(false)
        if (chunk.value.type === 'block-end' && chunk.value.block.type === 'tool-call') toolBlock = chunk.value.block
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      abort.abort()
      await new Promise<void>((resolve) => setImmediate(resolve))

      const finish = await stream.next()
      expect(finish.done).toBe(false)
      expect(finish.value.type).toBe('finish')
      if (finish.value.type === 'finish') expect(finish.value.reason.kind).toBe('tool-calls')
      settleCancelled({ stopReason: 'cancelled' })
      await new Promise<void>((resolve) => setImmediate(resolve))
      await store.flush()
      const persisted = (await readSessionMap(dir))['delayed-cancel-dsh::chat']!
      expect(persisted).toMatchObject({
        sentCount: base.messages.length, sentHash: prefixHash(base.messages), outputHash: outputHash([toolBlock]), cancelled: true,
      })
      expect(persisted).not.toHaveProperty('inFlight')

      const reloaded = createFileSessionStore(dir)
      const coordinator = new SessionCoordinator('/work', reloaded)
      const messages = [...base.messages,
        createAssistantMessage({ content: [toolBlock], source: { provider: base.provider, model: base.model } }),
        createToolResultMessage({ callId: toolBlock.id, content: [{ type: 'text', text: 'residual' }], isError: false }),
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })]
      expect(await coordinator.decide({
        key: 'delayed-cancel-dsh::chat', options: { ...base, messages }, hasPriorHistory: true,
        resumeEnabled: true, hasValidBridgeScope: () => true,
      })).toMatchObject({ kind: 'resume' })
      await reloaded.close()
    } finally {
      settleCancelled({ stopReason: 'cancelled' })
      await adapter.dispose()
      await client.close()
      await pendingCall
      await store.close()
    }
  })

  it.each([undefined, 'user', 'schedule', 'im', 'webhook', 'time-context', 'agent-message', 'subagent-settled'])('routes active tool continuation consistently with request source=%s', async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-active-source-'))
    dirs.push(dir)
    let handlers!: AgentLinkHandlers
    let settlePrompt!: (response: { stopReason: 'end_turn' | 'cancelled' }) => void
    const pendingPrompt = new Promise<{ stopReason: 'end_turn' | 'cancelled' }>((resolve) => { settlePrompt = resolve })
    let promptCount = 0
    let cancelCount = 0
    const client = new Client({ name: 'source-test', version: '1' })
    let pendingCall: Promise<unknown> | undefined
    const deliveries: unknown[] = []
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
        const server = params.mcpServers[0]!
        if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
        }))
        return { sessionId: 'source-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
        promptCount += 1
        if (promptCount === 1) {
          pendingCall = client.callTool({ name: 'read', arguments: {} }).then((result) => {
            deliveries.push(result)
            handlers.onSessionUpdate?.({ sessionId: params.sessionId, update: {
              sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tool received' },
            } })
            settlePrompt({ stopReason: 'end_turn' })
          }).catch((error: unknown) => error)
          return pendingPrompt
        }
        handlers.onSessionUpdate?.({ sessionId: params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'new request' },
        } })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
      cancel: async () => { cancelCount += 1; settlePrompt({ stopReason: 'cancelled' }) },
      closeSession: async () => ({}),
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work', catalog: new CatalogStore({ cacheDir: dir }),
      getLink: async (h) => { handlers = h; return link },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    const base: GenerateOptions = {
      provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'source-dsh' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'read' }], source: { kind: 'user' } })],
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    }
    const run = async (options: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      const finishes: string[] = []
      for await (const chunk of adapter.stream(options)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
      }
      return { blocks, finishes }
    }
    try {
      const first = await run(base)
      expect(first.finishes).toEqual(['tool-calls'])
      const call = first.blocks.find((block) => block.type === 'tool-call')!
      const assistant = createAssistantMessage({ content: first.blocks, source: { provider: base.provider, model: base.model } })
      const event: RequestMessage = kind === undefined
        ? { role: 'user', content: [{ type: 'text', text: 'new event' }] }
        : createUserMessage({ content: [{ type: 'text', text: 'new event' }], source: { kind } as never })
      const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'ok' }], isError: false })
      const next = { ...base, messages: [...base.messages, assistant, event, result] }
      const direct = kind === undefined || ['user', 'schedule', 'im', 'webhook'].includes(kind)
      expect(latestUserRequest(next.messages)).toBe(direct ? event : base.messages[0])
      expect(hasMatchingLateToolResults([assistant, event, result], outputHash(first.blocks))).toBe(!direct)
      const second = await run(next)
      expect(second.finishes).toEqual(['stop'])
      expect(cancelCount).toBe(direct ? 1 : 0)
      expect(promptCount).toBe(direct ? 2 : 1)
      await pendingCall
      expect(deliveries).toHaveLength(1)
      expect(deliveries[0]).toMatchObject({ isError: direct })
      if (!direct) expect(JSON.stringify(deliveries)).toContain('new event')
    } finally {
      settlePrompt({ stopReason: 'end_turn' })
      await adapter.dispose()
      await client.close()
      await pendingCall
    }
  })

  it('drops failed brand-new or consecutively failing ACP sessions without stranding retry as unrecoverable', async () => {
    // 1. classifyTurnOutcome 判定不变量
    expect(classifyTurnOutcome('error', true, { reused: false, consecutiveErrors: 0 })).toBe('failed')
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 0 })).toBe('cancelled')
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 1 })).toBe('failed')
    expect(classifyTurnOutcome('error', false, { reused: true, consecutiveErrors: 0 })).toBe('failed')
    expect(classifyTurnOutcome('aborted', true, { reused: false, consecutiveErrors: 0 })).toBe('cancelled')
    expect(classifyTurnOutcome('stop', true, { reused: false, consecutiveErrors: 0 })).toBe('delivered')

    // 2. 新建会话首轮即 429 失败：不得落盘保留毒丸会话，且下一次重试允许干净 reset-fresh
    const dir = mkdtempSync(join(tmpdir(), 'agy-coord-retry-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
    const opts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, u2] }
    const dummyLink = { closed: false } as never
    const live = coord.registerNew({
      key: 'sess-1::chat',
      sessionId: 'poison-acp-session',
      link: dummyLink,
      options: opts,
      systemViaMeta: false,
    })

    // 首轮失败 → 丢弃映射并标记允许干净重试
    coord.advance(live, opts, [], true, 'failed', { allowFreshRetry: true })
    await store.flush()
    expect(coord.getLive('sess-1::chat')).toBeUndefined()
    expect((await readSessionMap(dir))['sess-1::chat']).toBeUndefined()

    // 下一轮带历史发「继续」→ 走 reset-fresh（而非报「没有可用的会话映射」）
    const retryDecision = await coord.decide({
      key: 'sess-1::chat',
      options: opts,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })
    expect(retryDecision).toMatchObject({ kind: 'reset-fresh' })

    // 一次性标记消耗后，若真的没有映射则仍保持保守的 unrecoverable
    const missingDecision = await coord.decide({
      key: 'sess-1::chat',
      options: opts,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })
    expect(missingDecision).toMatchObject({ kind: 'unrecoverable' })
  })

  it('CatalogStore isolates thought_level per model, unions CLI family tiers, ignores non-authoritative currentValue, and omits tierless models', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-'))
    dirs.push(cacheDir)

    const store = new CatalogStore({
      cacheDir,
      loadCliModels: async () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', tiers: ['low', 'medium', 'high'] },
        { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', tiers: [] },
      ],
    })
    await store.refreshCliModels(true)

    // 聊天会话在 Hydrogen 上选了 xhigh
    store.observeConfigOptions(
      configOptionsFor('gemini-4-hydrogen', 'xhigh', [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ]),
      { authoritative: true },
    )

    // Hydrogen 拿到 xhigh 且 defaultEffort=xhigh
    const hydrogen = await store.resolveModel('antigravity-acp', 'gemini-4-hydrogen')
    expect(hydrogen.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(hydrogen.reasoning?.defaultEffort?.toString()).toBe('xhigh')

    // Claude Sonnet 5.5 绝不能被 Hydrogen 的 xhigh 污染！
    const claude = await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
    expect(claude.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high'])
    expect(claude.reasoning?.defaultEffort?.toString()).toBe('medium')

    // 无档位模型 Orchestrator 必须省略 reasoning
    const orchestrator = await store.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
    expect(orchestrator.reasoning).toBeUndefined()

    // 后台标题请求在 Hydrogen 上用了 low（authoritative: false）：绝不能覆盖 Hydrogen 的 xhigh
    store.observeConfigOptions(
      configOptionsFor('gemini-4-hydrogen', 'low', [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ]),
      { authoritative: false },
    )
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-hydrogen')).reasoning?.defaultEffort?.toString()).toBe('xhigh')

    // 从磁盘重新加载缓存后，分模型 thought_level 同样恢复
    await new Promise((r) => setTimeout(r, 30))
    const reloaded = new CatalogStore({ cacheDir })
    expect((await reloaded.resolveModel('antigravity-acp', 'gemini-4-hydrogen')).reasoning?.defaultEffort?.toString()).toBe('xhigh')
  })

  it('CatalogStore coalesces concurrent first-time model resolutions into a single agy models run', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-'))
    dirs.push(cacheDir)

    const makeGate = () => {
      let resolve!: () => void
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }

    let runs = 0
    let entered = makeGate()
    let gate: ReturnType<typeof makeGate> | undefined = makeGate()
    const store = new CatalogStore({
      cacheDir,
      loadCliModels: async () => {
        runs += 1
        entered.resolve()
        if (gate) await gate.promise
        return [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', tiers: ['low', 'medium', 'high'] },
        ]
      },
    })

    // DSH 的 buildModelCatalog 会对目录里每个模型并发 resolveModel
    const pending = Array.from({ length: 32 }, () => store.resolveModel('antigravity-acp', 'gemini-4-neon'))
    await entered.promise
    expect(runs).toBe(1)
    gate.resolve()
    await Promise.all(pending)
    expect(runs).toBe(1)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).reasoning?.efforts.length).toBe(3)
    expect(runs).toBe(1)

    // 并发 force 刷新同样只跑一次；完成后可再次刷新
    entered = makeGate()
    gate = makeGate()
    const forced = Promise.all([store.refreshCliModels(true), store.refreshCliModels(true)])
    await entered.promise
    expect(runs).toBe(2)
    gate.resolve()
    await forced
    expect(runs).toBe(2)

    entered = makeGate()
    gate = undefined
    await store.refreshCliModels(true)
    expect(runs).toBe(3)
  })

  it('CatalogStore clears in-flight refresh on failure and discards stale results across clearCliModels()', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-race-'))
    dirs.push(cacheDir)

    type CliRow = { id: string; name: string; tiers: string[] }
    const makeGate = () => {
      let resolve!: () => void
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }
    const makeDeferred = <T>() => {
      let resolve!: (value: T) => void
      let reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    let runs = 0
    let changedCount = 0
    const gates = [makeDeferred<CliRow[]>(), makeDeferred<CliRow[]>(), makeDeferred<CliRow[]>()]
    const entered = [makeGate(), makeGate(), makeGate()]

    const store = new CatalogStore({
      cacheDir,
      onCatalogChanged: () => { changedCount += 1 },
      loadCliModels: async () => {
        const idx = runs
        runs += 1
        entered[idx]!.resolve()
        return await gates[idx]!.promise
      },
    })

    // 1. 首次并发刷新失败后应清空在途状态，不阻断后续重试
    const failedBatch = Promise.all([
      store.resolveModel('antigravity-acp', 'model-a'),
      store.resolveModel('antigravity-acp', 'model-a'),
    ])
    await entered[0]!.promise
    expect(runs).toBe(1)
    gates[0]!.reject(new Error('agy cli unavailable'))
    await failedBatch
    expect(runs).toBe(1)
    expect(changedCount).toBe(0)

    // 2. 在途刷新期间切账号/改路径触发 clearCliModels()：应立即允许新一轮加载，
    //    旧结果晚到时必须丢弃，且不得清掉新刷新的在途句柄
    const staleRun = store.resolveModel('antigravity-acp', 'model-a')
    await entered[1]!.promise
    expect(runs).toBe(2)

    store.clearCliModels()

    const freshRun1 = store.resolveModel('antigravity-acp', 'model-b')
    await entered[2]!.promise
    expect(runs).toBe(3)

    // 旧刷新先返回：应被世代守卫丢弃，不写状态、不触发 onCatalogChanged
    gates[1]!.resolve([{ id: 'model-a', name: 'Stale A', tiers: ['low', 'medium', 'high', 'xhigh'] }])
    await staleRun
    expect(changedCount).toBe(0)

    // 旧刷新退出后，新刷新仍处于单飞状态，后续并发调用应复用第 3 次而非拉起第 4 次
    const freshRun2 = store.resolveModel('antigravity-acp', 'model-b')
    gates[2]!.resolve([{ id: 'model-b', name: 'Fresh B', tiers: ['low', 'high'] }])
    const [resolved1, resolved2] = await Promise.all([freshRun1, freshRun2])
    expect(runs).toBe(3)
    expect(changedCount).toBe(1)
    expect(resolved1.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect(resolved2.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect((await store.listAllModels('antigravity-acp')).map((m) => m.id)).toEqual(['model-b'])
  })

  it('CatalogStore returns conservative fallback contextWindow before observation without polluting cache, caps reported window at 512K, and preserves raw observed values on disk', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-ctx-'))
    dirs.push(cacheDir)

    expect(defaultContextWindowFor('gemini-4-neon')).toBe(512_000)
    expect(defaultContextWindowFor('claude-sonnet-5-5')).toBe(200_000)
    expect(defaultContextWindowFor('gpt-oss-120b-medium')).toBe(128_000)

    const store = new CatalogStore({ cacheDir })
    store.observeConfigOptions(configOptionsFor('gemini-4-neon', 'high'), { authoritative: true })

    // 未跑过真实回合前，resolveModel 提供家族保守兜底（Gemini 已对齐 agy acp 512K 红线），不拉高 200K/128K 模型
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(512_000)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(200_000)
    expect((await store.resolveModel('antigravity-acp', 'gpt-oss-120b-medium')).context?.contextWindow).toBe(128_000)

    // 兜底值不得写入 catalog.json 伪装为实测值
    await store.flush()
    const savedBefore = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(savedBefore.models.find((m) => m.id === 'claude-sonnet-5-5')?.contextWindow).toBeUndefined()

    // 上游标称 1M 在对外上报时封顶为 512,000（Issue #22），但 catalog.json 保留原始观测值；<= 512K 的观测值原样透传
    store.noteContextWindow('gemini-4-neon', 1_048_576)
    store.noteContextWindow('claude-sonnet-5-5', 400_000)
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(512_000)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(400_000)
    await store.flush()
    const savedAfter = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(savedAfter.models.find((m) => m.id === 'gemini-4-neon')?.contextWindow).toBe(1_048_576)
    const reloaded = new CatalogStore({ cacheDir })
    expect((await reloaded.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(512_000)
    expect((await reloaded.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(400_000)
  })

  it('usage accounting, upstream error notice detection, and model-router pure helpers work accurately', () => {
    const acc = new TurnUsageAccounting()
    acc.noteObservedUsed(12_000)
    const step1 = acc.emitIntermediateStep()
    expect(step1?.outputTokens).toBe(0)
    expect(step1?.totalTokens).toBe(12_000)
    acc.noteObservedUsed(13_000)
    const final = acc.reconcileFinalStep({
      inputTokens: 15_000,
      cachedReadTokens: 10_000,
      cachedWriteTokens: 0,
      outputTokens: 320,
      thoughtTokens: 120,
      totalTokens: 25_320,
    })
    expect(final?.outputTokens).toBe(320)
    expect(final?.reasoningTokens).toBe(120)
    expect(final!.inputTokens + (final!.cacheReadTokens ?? 0) + (final!.cacheWriteTokens ?? 0) + final!.outputTokens).toBe(final!.totalTokens)

    expect(describeUpstreamErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): quota', false)).toContain('HTTP 429')
    expect(describeUpstreamErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): quota', true)).toBeUndefined()
    expect(describeUpstreamErrorNotice('⚠ 5-hour usage limit reached', false)).toContain('5 小时滚动额度上限')

    // 同一次 LLM 调用若拆成多批工具派发（无新 usage_update），emitIntermediateStep 不重复累加；
    // 末步差额若因累积扣减归零或低于实测水位下限，按整轮真实缓存比例锚定到 observedUsed，不把 DSH 上下文环清成 0%。
    const accMulti = new TurnUsageAccounting()
    accMulti.noteObservedUsed(266_562)
    expect(accMulti.emitIntermediateStep()?.totalTokens).toBe(266_562)
    expect(accMulti.emitIntermediateStep()).toBeUndefined()
    accMulti.noteObservedUsed(283_846)
    expect(accMulti.emitIntermediateStep()?.totalTokens).toBe(283_846)
    const anchored = accMulti.reconcileFinalStep({
      inputTokens: 180_000,
      cachedReadTokens: 120_000,
      cachedWriteTokens: 0,
      outputTokens: 5_264,
      thoughtTokens: 4_000,
      totalTokens: 305_264,
    })
    expect(anchored).toBeDefined()
    expect(anchored!.inputTokens + (anchored!.cacheReadTokens ?? 0) + (anchored!.cacheWriteTokens ?? 0)).toBe(283_846)
    expect(anchored!.cacheReadTokens).toBeGreaterThan(100_000)
    expect(anchored!.outputTokens).toBe(5_264)
    expect(anchored!.reasoningTokens).toBe(4_000)
    expect(anchored!.totalTokens).toBe(283_846 + 5_264)

    const opts = configOptionsFor('gemini-4-neon', 'high')
    expect(findModelSelector(opts)?.currentValue).toBe('gemini-4-neon')
    expect(findThoughtLevelSelector(opts)?.currentValue).toBe('high')
    expect(normalizeEffort(ReasoningEffortId('HIGH'))).toBe('high')
  })

  it('releaseConversation preserves persisted mapping by default (live→cold) and only deletes on explicit deletePersisted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-release-'))
    dirs.push(dir)
    const msg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const entry = {
      sessionId: 'acp-sess-live',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([msg]),
      outputHash: outputHash([{ type: 'text', text: 'hi' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    await seedSessionMap(dir, { 'dsh-keep::chat': entry })

    const sessionStore = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async () => { throw new Error('unused') },
      recycleLink: async () => {},
      sessionStore,
      readSettings: () => ({ resumeSessions: true }),
    })

    // 默认（对应 DSH session/disposed）：不得删除持久化映射
    adapter.releaseConversation('dsh-keep')
    await sessionStore.flush()
    expect((await readSessionMap(dir))['dsh-keep::chat']?.sessionId).toBe('acp-sess-live')

    // 显式要求彻底删除时才从磁盘移除
    adapter.releaseConversation('dsh-keep', { deletePersisted: true })
    await sessionStore.flush()
    expect((await readSessionMap(dir))['dsh-keep::chat']).toBeUndefined()

    await adapter.dispose()
    await sessionStore.close()
  })

  it('handles cross-provider switch, seeded/forked sessions, inFlight crash recovery, SessionStore pre-load delete, and prepareCall idle timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-audit-fixes-'))
    dirs.push(dir)

    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const foreignA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'from deepseek' }],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const agyA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'from agy' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })

    // 1. 跨 provider 切入 Antigravity：hasPriorConversation=true，但 hasPriorProviderConversation=false
    expect(hasPriorConversation([u1, foreignA1, u2])).toBe(true)
    expect(hasPriorProviderConversation([u1, foreignA1, u2], 'antigravity-acp')).toBe(false)
    expect(hasPriorProviderConversation([u1, agyA1, u2], 'antigravity-acp')).toBe(true)

    // 2. 分叉/种子会话（isSeededSession=true）首轮无映射时走 reset-fresh（含 resumeEnabled=false）
    const store1 = createFileSessionStore(dir)
    const coord1 = new SessionCoordinator('/work', store1)
    const agyOpts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, agyA1, u2] }
    expect(await coord1.decide({
      key: 'fork-child::chat',
      options: agyOpts,
      hasPriorHistory: true,
      isSeededSession: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'reset-fresh' })
    expect(await coord1.decide({
      key: 'fork-child::chat',
      options: agyOpts,
      hasPriorHistory: true,
      isSeededSession: true,
      resumeEnabled: false,
      hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'reset-fresh' })

    // 3. markInFlightBeforePrompt：prompt 在途发生重启后，新进程读到 inFlight=true 走 reset-fresh 而非无映射
    const dummyLink = { closed: false } as never
    const live = coord1.registerNew({
      key: 'crash-midturn::chat',
      sessionId: 'acp-inflight-1',
      link: dummyLink,
      options: agyOpts,
      systemViaMeta: false,
    })
    await coord1.markInFlightBeforePrompt(live)
    const savedInFlight = (await readSessionMap(dir))['crash-midturn::chat']
    expect(savedInFlight?.inFlight).toBe(true)

    const restartedStore = createFileSessionStore(dir)
    const restartedCoord = new SessionCoordinator('/work', restartedStore)
    expect(await restartedCoord.decide({
      key: 'crash-midturn::chat',
      options: agyOpts,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'reset-fresh' })

    // 4. SessionStore.#ensureLoaded() 不得复活首次加载前已 delete() 的旧键
    const entryKeep = {
      sessionId: 'acp-keep',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash([{ type: 'text', text: 'ok' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeSystem: routeSystemFingerprint({ provider: 'antigravity-acp', system: '' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    const dirPreDelete = mkdtempSync(join(tmpdir(), 'agy-predelete-'))
    dirs.push(dirPreDelete)
    await seedSessionMap(dirPreDelete, { 'stale::chat': entryKeep, 'alive::chat': entryKeep })
    const freshStore = createFileSessionStore(dirPreDelete)
    // 在首次 get() / #ensureLoaded() 之前就 delete('stale::chat')
    freshStore.delete('stale::chat')
    expect(await freshStore.get('stale::chat')).toBeUndefined()
    expect((await freshStore.get('alive::chat'))?.sessionId).toBe('acp-keep')
    await freshStore.flush()
    expect((await readSessionMap(dirPreDelete))['stale::chat']).toBeUndefined()
    expect((await readSessionMap(dirPreDelete))['alive::chat']?.sessionId).toBe('acp-keep')
    await freshStore.close()

    // 5. prepareCall 冷启动链路后必须启动空闲回收计时器，即使从未调用 stream()
    let recycled = false
    const fakeLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
    } as never
    const catalog = new CatalogStore({ cacheDir: dir })
    const idleAdapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async () => fakeLink,
      recycleLink: async () => { recycled = true },
      canReadImages: () => true,
      readSettings: () => ({ idleRecycleMs: 30 }),
    })
    await idleAdapter.prepareCall('antigravity-acp', 'gemini-4-neon')
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(recycled).toBe(true)

    await idleAdapter.dispose()
    await store1.close()
    await restartedStore.close()
  })

  it('issue #6: switch-back without mapping resets only for explicit foreign last reply; cold replay respects byte budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue6-'))
    dirs.push(dir)
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const agyA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'from agy' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const foreignA2 = createAssistantMessage({
      content: [{ type: 'text', text: 'from deepseek' }],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const plainA = { ...agyA1, content: [{ type: 'text', text: 'unknown source' }], source: undefined } as unknown as RequestMessage
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'switch' }], source: { kind: 'user' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'back to gemini' }], source: { kind: 'user' } })

    expect(lastAssistantFromOtherProvider([u1, agyA1, u2, foreignA2, u3], 'antigravity-acp')).toBe(true)
    expect(lastAssistantFromOtherProvider([u1, foreignA2, u2, agyA1, u3], 'antigravity-acp')).toBe(false)
    expect(lastAssistantFromOtherProvider([u1, agyA1, u2, plainA, u3], 'antigravity-acp')).toBe(false)

    const coord = new SessionCoordinator('/work', createFileSessionStore(dir))
    const options: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, agyA1, u2, foreignA2, u3] }
    const base = { key: 'switch-back::chat', options, hasPriorHistory: true, hasValidBridgeScope: () => true }
    expect(await coord.decide({ ...base, resumeEnabled: true, lastAssistantForeign: true })).toMatchObject({ kind: 'reset-fresh' })
    expect(await coord.decide({ ...base, resumeEnabled: true, lastAssistantForeign: false })).toMatchObject({ kind: 'unrecoverable' })
    expect(await coord.decide({ ...base, resumeEnabled: false, lastAssistantForeign: true })).toMatchObject({ kind: 'unrecoverable' })

    // 字节预算：短对话不裁剪
    const imageOpts = { supported: false }
    const short = await buildFullPrompt('sys', [u1, agyA1, u3], [], { ...imageOpts, byteBudget: 10_000 })
    expect(parsePromptTranscript(short).entries).toHaveLength(3)

    // 长历史：大段旧工具输出被显式标记省略，两条助手回复与当前请求保留
    const big = 'x'.repeat(40_000)
    const callA = createAssistantMessage({
      content: [{ type: 'text', text: 'calling tool' }, { type: 'tool-call', id: ToolCallId('t1'), name: 'read', input: {} } as never],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const toolR = createToolResultMessage({ callId: ToolCallId('t1'), content: [{ type: 'text', text: big }], isError: false })
    const history = [u1, agyA1, u2, callA, toolR, foreignA2, u3]
    let report: unknown
    const blocks = await buildFullPrompt('sys', history, [], { ...imageOpts, byteBudget: 20_000, onBudget: (r) => { report = r } })
    const texts = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : []))
    const joined = texts.join('')
    expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(20_000)
    expect(joined).toContain('已省略这条较早的工具结果')
    expect(joined).toContain('from agy')
    expect(joined).toContain('from deepseek')
    expect(texts.at(-1)).toContain('back to gemini')
    expect(report).toMatchObject({ elidedToolResults: 1, droppedMessages: 0 })

    // 仍超出时整条省略最早消息并插入说明，当前请求不丢
    const longA = createAssistantMessage({ content: [{ type: 'text', text: 'y'.repeat(30_000) }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const trimmed = await buildFullPrompt('sys', [u1, longA, u2, foreignA2, u3], [], { ...imageOpts, byteBudget: 5_000 })
    const trimmedText = trimmed.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    expect(trimmedText).toContain('条更早的对话消息')
    expect(trimmedText).not.toContain('y'.repeat(100))
    expect(trimmedText).toContain('from deepseek')
    expect(trimmedText).toContain('back to gemini')
  })

  it('prunes sessions.json by maxEntries/TTL and serializes CatalogStore cache writes after disk load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-prune-cat-'))
    dirs.push(dir)
    const now = Date.now()
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const mkEntry = (id: string, updatedAt: number) => ({
      sessionId: id,
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash([{ type: 'text', text: 'ok' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeSystem: routeSystemFingerprint({ provider: 'antigravity-acp', system: '' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt,
    })

    const pruned = pruneSessionMap(
      {
        expired: mkEntry('s-old', now - 40 * 86_400_000),
        newest: mkEntry('s-new', now),
        mid: mkEntry('s-mid', now - 1_000),
        older: mkEntry('s-older', now - 2_000),
      },
      { maxEntries: 2, ttlMs: 30 * 86_400_000, now },
    )
    expect(Object.keys(pruned)).toEqual(['newest', 'mid'])

    // CatalogStore: 预写磁盘缓存含模型 A 窗口，再新建实例在未显式 load 前写入模型 B 窗口，两者应共存不互相覆盖
    const cat1 = new CatalogStore({ cacheDir: dir })
    cat1.observeConfigOptions(configOptionsFor('gemini-4-neon', 'high'))
    cat1.noteContextWindow('gemini-4-neon', 500_000)
    await cat1.flush()

    const cat2 = new CatalogStore({ cacheDir: dir })
    cat2.noteContextWindow('claude-sonnet-5-5', 250_000)
    await cat2.flush()

    const cat3 = new CatalogStore({ cacheDir: dir })
    expect((await cat3.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(500_000)
    expect((await cat3.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(250_000)
  })

  it('parsePermissionHandoff accepts agy 1.5+ mcp_<server>[_<hash>]_<tool> bridge requests and rejects native or foreign tools', () => {
    const tools: ToolSchema[] = [
      {
        name: 'glob',
        description: 'find files',
        parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
      },
      {
        name: 'working_directory',
        description: 'get cwd',
        parameters: { type: 'object', properties: {} },
      },
    ]
    const ctx = { sessionId: 'sess-1', serverName: 'dsh-tools', tools }
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]

    // agy 1.5.18 单会话直连格式（无 _meta，无 ?）
    const directReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-1',
        name: 'mcp_dsh-tools_glob',
        kind: 'other' as const,
        title: 'Run mcp_dsh-tools_glob',
        rawInput: { pattern: '*.ts', toolSummary: 'Find TS files' },
      },
      options,
    }
    expect(parsePermissionHandoff(directReq, ctx)).toEqual({
      name: 'glob',
      arguments: JSON.stringify({ pattern: '*.ts', toolSummary: 'Find TS files' }),
    })
    expect(describePermissionRequest(directReq, { ...ctx, toolNames: ['glob', 'working_directory'] }).programmaticName)
      .toBe('bridge-mcp')

    // agy 1.5.18 多会话哈希后缀格式（mcp_dsh-tools_<8hex>_<tool>）
    const hashedReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-2',
        name: 'mcp_dsh-tools_c3f49ada_working_directory',
        kind: 'other' as const,
        title: 'Run mcp_dsh-tools_c3f49ada_working_directory',
        rawInput: {},
      },
      options,
    }
    expect(parsePermissionHandoff(hashedReq, ctx)).toEqual({
      name: 'working_directory',
      arguments: '{}',
    })

    // 无 name 字段但 title 为标准桥前缀时也可识别
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-3',
        kind: 'other' as const,
        title: 'Run mcp_dsh-tools_ee5cdb32_glob',
        rawInput: { pattern: '**/*.md' },
      },
      options,
    }, ctx)).toEqual({
      name: 'glob',
      arguments: JSON.stringify({ pattern: '**/*.md' }),
    })

    // 已清理旧版 wrapped MCP（is_mcp_tool_call / call_mcp_tool）后必须拒绝
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-3b',
        name: 'call_mcp_tool',
        kind: 'other' as const,
        title: 'Run glob?',
        _meta: { is_mcp_tool_call: true, mcp: { server: 'dsh-tools_ee5cdb32', tool: 'glob' } },
        rawInput: { arguments: { pattern: '**/*.md' } },
      },
      options,
    }, ctx)).toBeUndefined()

    // 必须继续拒绝：原生工具、未知 MCP server、未声明的工具名、错误会话
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-4', name: 'run_command', kind: 'execute', title: 'Run run_command', rawInput: { cmd: 'ls' } },
      options,
    }, ctx)).toBeUndefined()
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-5', name: 'mcp_other-server_glob', kind: 'other', title: 'Run mcp_other-server_glob', rawInput: {} },
      options,
    }, ctx)).toBeUndefined()
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-6', name: 'mcp_dsh-tools_evil_tool', kind: 'other', title: 'Run mcp_dsh-tools_evil_tool', rawInput: {} },
      options,
    }, ctx)).toBeUndefined()
    expect(parsePermissionHandoff({
      sessionId: 'other-sess',
      toolCall: { toolCallId: 'call-7', name: 'mcp_dsh-tools_glob', kind: 'other', title: 'Run mcp_dsh-tools_glob', rawInput: {} },
      options,
    }, ctx)).toBeUndefined()
  })

  it('hot-switches effort and model in-place on live reuse and cross-process resume without replay or defaultEffort pollution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-inplace-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    const EFFORTS_NEON = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra High' },
    ]
    const EFFORTS_CLAUDE = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ]
    const makeOpts = (model: string, effort: string) => [
      {
        id: 'model',
        name: 'Model',
        type: 'select' as const,
        category: 'model' as const,
        currentValue: model,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        type: 'select' as const,
        category: 'thought_level' as const,
        currentValue: effort,
        options: model === 'claude-opus-5-5' ? EFFORTS_CLAUDE : EFFORTS_NEON,
      },
    ]

    let currentModel = 'gemini-4-neon'
    let currentEffort = 'high' // agent server default
    let newSessionCalls = 0
    let resumeSessionCalls = 0
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const promptPayloads: Array<{ sessionId: string; text: string }> = []
    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined

    const makeMockLink = () => ({
      closed: false,
      initializeResponse: {
        agentCapabilities: {
          promptCapabilities: { image: false },
          sessionCapabilities: { resume: {} },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async () => {
        newSessionCalls += 1
        currentModel = 'gemini-4-neon'
        currentEffort = 'high'
        return { sessionId: `acp-sess-${newSessionCalls}`, configOptions: makeOpts(currentModel, currentEffort) }
      },
      resumeSession: async (params: { sessionId: string }) => {
        resumeSessionCalls += 1
        return { sessionId: params.sessionId, configOptions: makeOpts(currentModel, currentEffort) }
      },
      setConfigOption: async (params: { sessionId: string; configId: string; value: string }) => {
        setConfigCalls.push(params)
        if (params.configId === 'model') currentModel = params.value
        if (params.configId === 'thought_level') currentEffort = params.value
        return { configOptions: makeOpts(currentModel, currentEffort) }
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = params.prompt.map((b) => b.text ?? '').join('\n')
        promptPayloads.push({ sessionId: params.sessionId, text })
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `reply:${currentModel}:${currentEffort}` },
          },
        })
        return { stopReason: 'end_turn' as const }
      },
    })

    const link1 = makeMockLink()
    let activeLink = link1
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (handlers) => {
        handlersRef = handlers as { onSessionUpdate: (n: unknown) => void }
        return activeLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
      }
      return blocks
    }

    const sid = 'dsh-inplace-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn-1' }], source: { kind: 'user' } })
    // Turn 1: gemini-4-neon + medium（显式覆写为 medium，不应把全局 defaultEffort 从 high 改写成 medium！）
    const b1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('medium'),
      sessionId: sid,
      messages: [u1],
    })
    expect(newSessionCalls).toBe(1)
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe('high')

    // Turn 2: 思考档位 medium → high（live 原位切换，零 newSession、零冷重放）
    const a1 = createAssistantMessage({ content: b1, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn-2' }], source: { kind: 'user' } })
    const b2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2],
    })
    expect(newSessionCalls).toBe(1)
    expect(promptPayloads[1]?.sessionId).toBe('acp-sess-1')
    expect(promptPayloads[1]?.text).not.toContain('<dsh-conversation-history>')
    expect(promptPayloads[1]?.text).toContain('turn-2')
    expect(setConfigCalls).toContainEqual({ sessionId: 'acp-sess-1', configId: 'thought_level', value: 'high' })

    // Turn 3: 模型切到 claude-opus-5-5 + low（live 原位跨家族切换，零 newSession、零冷重放，也不污染全局 defaultEffort）
    const a2 = createAssistantMessage({ content: b2, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn-3' }], source: { kind: 'user' } })
    const b3 = await run({
      provider: 'antigravity-acp',
      model: 'claude-opus-5-5',
      reasoningEffort: ReasoningEffortId('low'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3],
    })
    expect(newSessionCalls).toBe(1)
    expect(promptPayloads[2]?.sessionId).toBe('acp-sess-1')
    expect(promptPayloads[2]?.text).not.toContain('<dsh-conversation-history>')
    expect(promptPayloads[2]?.text).toContain('turn-3')
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe('high')

    // Turn 4: 尝试给 claude-opus-5-5 设不支持的 xhigh → 抛 AGY_EFFORT_UNSUPPORTED，但保留原会话与准确状态
    const a3 = createAssistantMessage({ content: b3, source: { provider: 'antigravity-acp', model: 'claude-opus-5-5' } })
    const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn-4' }], source: { kind: 'user' } })
    await expect(run({
      provider: 'antigravity-acp',
      model: 'claude-opus-5-5',
      reasoningEffort: ReasoningEffortId('xhigh'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3, a3, u4],
    })).rejects.toThrow(/xhigh/)

    // Turn 5: 模拟进程重启 / 空闲回收（清内存，仅保留 sessions.json），切回 gemini-4-neon + xhigh → 走 session/resume 原位切换，零冷重放！
    await store.flush()
    adapter.releaseConversation(String(sid))
    activeLink = makeMockLink()
    const b4 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('xhigh'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3, a3, u4],
    })
    expect(newSessionCalls).toBe(1)
    expect(resumeSessionCalls).toBe(1)
    expect(promptPayloads[3]?.sessionId).toBe('acp-sess-1')
    expect(promptPayloads[3]?.text).not.toContain('<dsh-conversation-history>')
    expect(promptPayloads[3]?.text).toContain('turn-4')
    expect((b4[0] as { text?: string })?.text).toBe('reply:gemini-4-neon:xhigh')
    // 全局 defaultEffort 仍为 high，未被 xhigh 污染
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe('high')

    // sessions.json 已落盘为新 route（gemini-4-neon + xhigh）
    await store.flush()
    const persisted = await store.get(`${String(sid)}::chat`)
    expect(persisted?.route).toBe(routeFingerprint({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('xhigh'),
      system: undefined,
    }))

    await adapter.dispose()
    await store.close()
  })

  it('keeps DSH role=system messages in USER_INPUT (avoiding upstream 429) while routing explicit options.system to _meta.antigravity.systemPrompt.append', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-sysmeta-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    const sys1 = createSystemMessage('You are an AI agent powered by DeepSeek Harness.')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello world' }], source: { kind: 'user' } })
    const sampleTool: ToolSchema = {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    }

    // 1. 纯函数校验：普通对话（options.system=undefined，前导 role='system'）留在 USER_INPUT
    //    且纯文本 system 消息直接以无转义多行正文输出，保留原文一字不改
    const multiSys: RequestMessage = {
      ...sys1,
      content: [
        { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
        { type: 'text', text: 'Line 1 with "quotes"\nLine 2 with \\backslash' },
      ],
    }
    const normalBlocks = await buildFullPrompt(undefined, [multiSys, u1], [sampleTool], {
      supported: false,
    })
    const normalText = normalBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(normalText).toContain('<dsh-tool-policy>')
    expect(normalText).toContain('<dsh-tool-signatures>')
    expect(normalText).toContain('read(file_path: string)')
    expect(normalText).toContain(
      '<dsh-message role="system">\nYou are an AI agent powered by DeepSeek Harness.\n\nLine 1 with "quotes"\nLine 2 with \\backslash\n</dsh-message>',
    )
    expect(normalText).not.toContain('[{"type":"text","text":"You are an AI agent')
    expect(normalText).toContain('hello world')

    // 逆解析校验：纯文本多行 system、形似 JSON 数组正文、以及含闭合标签回退 JSON 均精确往返
    const parsedNormal = parsePromptTranscript(normalBlocks)
    expect(parsedNormal.entries[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.\n\nLine 1 with "quotes"\nLine 2 with \\backslash' }],
    })
    const arrayLikeSys = createSystemMessage('[1, 2, 3]')
    expect(parsePromptTranscript([{ type: 'text', text: encodeMessage(arrayLikeSys) }]).entries).toEqual([
      { role: 'system', content: [{ type: 'text', text: '[1, 2, 3]' }] },
    ])
    const tagSys = createSystemMessage('keep </dsh-message> literal')
    const encodedTagSys = encodeMessage(tagSys)
    expect(encodedTagSys).toContain('[{"type":"text"')
    expect(parsePromptTranscript([{ type: 'text', text: encodedTagSys }]).entries).toEqual([
      { role: 'system', content: [{ type: 'text', text: 'keep </dsh-message> literal' }] },
    ])

    // 显式 options.system 走 systemPrompt.append 时，adapter 传 undefined 给 buildFullPrompt，省略 <dsh-system>
    const oneShotBlocks = await buildFullPrompt(undefined, [u1], [], {
      supported: false,
    })
    const oneShotText = oneShotBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(oneShotText).not.toContain('<dsh-system>')
    expect(oneShotText).toContain('hello world')

    // 2. Adapter 端到端校验：确认常规对话与一次性请求的 session/new _meta 与 prompt 内容
    const capturedNewMeta: unknown[] = []
    const capturedPrompts: string[] = []
    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined
    let sessionSeq = 0

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: {
          promptCapabilities: { image: false },
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async (params: { _meta?: unknown }) => {
        capturedNewMeta.push(params._meta)
        sessionSeq += 1
        return {
          sessionId: `acp-sys-${sessionSeq}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
          models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
              { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
              { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
              { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
            ],
          },
        }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        capturedPrompts.push(params.prompt.map((b) => b.text ?? '').join('\n'))
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        })
        return { stopReason: 'end_turn' as const }
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (handlers) => {
        handlersRef = handlers as { onSessionUpdate: (n: unknown) => void }
        return mockLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    // 2a. 常规 DSH 对话：不得把 role=system 或 tool-policy 塞进 _meta.antigravity.systemPrompt.append
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-sys-1' as GenerateOptions['sessionId'],
      messages: [sys1, u1],
    })) {
      // drain
    }

    const normalMeta = capturedNewMeta[0] as Record<string, unknown>
    expect(normalMeta?.disableBuiltInTools).toBe(true)
    expect(normalMeta?.antigravity).toBeUndefined()
    expect(capturedPrompts[0]).toContain('You are an AI agent powered by DeepSeek Harness.')
    expect(capturedPrompts[0]).toContain('<dsh-tool-policy>')
    expect(capturedPrompts[0]).toContain('hello world')

    // 2b. 显式 options.system 一次性请求（如 session-title）：仍走 _meta.antigravity.systemPrompt.append
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      purpose: 'session-title',
      system: 'Summarize title only.',
      messages: [u1],
    })) {
      // drain
    }

    const oneShotMeta = capturedNewMeta[1] as Record<string, unknown>
    expect(oneShotMeta?.disableBuiltInTools).toBe(true)
    const oneShotAgyMeta = oneShotMeta?.antigravity as Record<string, unknown>
    expect(oneShotAgyMeta?.enabledTools).toBeUndefined()
    expect(oneShotAgyMeta?.eagerMcpServers).toBeUndefined()
    expect((oneShotAgyMeta?.systemPrompt as { append?: string } | undefined)?.append).toBe('Summarize title only.')
    expect(capturedPrompts[1]).not.toContain('Summarize title only.')
    expect(capturedPrompts[1]).toContain('hello world')

    // 同时验证 session/new 的 models.availableModels 已被 CatalogStore 直接吸收（无需 CLI）
    const neon = await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')
    const claude = await catalog.resolveModel('antigravity-acp', 'claude-opus-5-5')
    const orch = await catalog.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
    expect(neon.reasoning?.efforts.map((e) => e.id.toString())).toContain('xhigh')
    expect(claude.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect(orch.reasoning).toBeUndefined()

    await catalog.flush()
    // 重建 CatalogStore 从 catalog.json 恢复 acpFamilyTiers，且不触发 loadCliModels
    let cliCalls = 0
    const reloaded = new CatalogStore({
      cacheDir: dir,
      loadCliModels: async () => {
        cliCalls += 1
        return []
      },
    })
    const claudeReloaded = await reloaded.resolveModel('antigravity-acp', 'claude-opus-5-5')
    expect(claudeReloaded.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect(cliCalls).toBe(0)

    await adapter.dispose()
    await store.close()
  })

  it('reuses/resumes in-place when host plugins bulk-retire historical developer snapshots (Issue #9) and preserves mapping on unrecoverable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue9-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)

    const dev = (text: string) => createDeveloperMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'runtime', text }] } as never,
    }) as RequestMessage
    const usr = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const timeCtx = (text: string) => createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'time-context' } as never,
    }) as RequestMessage
    const asst = (text: string) => createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })

    const sys = createSystemMessage('DSH system prompt')
    const d1 = dev('SNAPSHOT v1')
    const d2 = dev('SNAPSHOT v2')
    const d3 = dev('SNAPSHOT v3')
    const d4 = dev('SNAPSHOT v4')
    const u1 = usr('round 1')
    const a1 = asst('reply 1')
    const u2 = usr('round 2')
    const a2 = asst('reply 2')
    const u3 = usr('round 3')
    const a3 = asst('reply 3')
    const u4 = usr('round 4')
    const a4 = asst('reply 4')
    const d5 = dev('SNAPSHOT v5')
    const t5 = timeCtx('Time sampled round 5')
    const u5 = usr('round 5')

    // 第 4 轮结束时已发送 12 条消息（含 4 条 developer 快照，且最后一条为 d4 在 u4 之后）
    const sentRound4 = [sys, d1, u1, a1, d2, u2, a2, d3, u3, a3, u4, d4]
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
    const dummyLink = { closed: false } as never

    const live = coord.registerNew({
      key: 'sess-issue9::chat',
      sessionId: 'acp-issue9',
      link: dummyLink,
      options: { ...base, messages: sentRound4 },
      systemViaMeta: false,
      accountId: 'primary',
      accountRevision: 1,
    })
    coord.advance(live, { ...base, messages: sentRound4 }, a4.content, true, 'delivered')
    await store.flush()

    // 1. 精确复现 Issue #9：dsh-mnemon 批量退休 d1..d4（-4），末尾加 a4 + d5 + u5（+3），
    //    总长度从 12 缩减到 11（<= sentCount），必须原位 reuse（免冷重放），而非 unrecoverable！
    const retiredShrink = [sys, u1, a1, u2, a2, u3, a3, u4, a4, d5, u5]
    expect(retiredShrink.length).toBeLessThan(sentRound4.length)
    const dReuseShrink = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredShrink },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dReuseShrink.kind).toBe('reuse')
    if (dReuseShrink.kind === 'reuse') {
      expect(dReuseShrink.deltaStartIndex).toBe(8)
      expect(incrementalMessages(retiredShrink, dReuseShrink.deltaStartIndex!)).toEqual([d5, u5])
    }

    // 2. 净长度刚好相等（-4 + 4 = 12 === sentCount）：同样原位 reuse 且增量精准为 [d5, t5, u5]
    const retiredEqual = [sys, u1, a1, u2, a2, u3, a3, u4, a4, d5, t5, u5]
    expect(retiredEqual.length).toBe(sentRound4.length)
    const dReuseEqual = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredEqual },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dReuseEqual.kind).toBe('reuse')
    if (dReuseEqual.kind === 'reuse') {
      expect(dReuseEqual.deltaStartIndex).toBe(8)
      expect(incrementalMessages(retiredEqual, dReuseEqual.deltaStartIndex!)).toEqual([d5, t5, u5])
    }

    // 3. 部分退休边界（只退 d1..d3，保留紧邻 u4 之后的 d4）：游标必须越过 d4，不重复发送 d4
    const partialRetired = [sys, u1, a1, u2, a2, u3, a3, u4, d4, a4, d5, u5]
    const dReusePartial = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: partialRetired },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dReusePartial.kind).toBe('reuse')
    if (dReusePartial.kind === 'reuse') {
      expect(dReusePartial.deltaStartIndex).toBe(9)
      expect(incrementalMessages(partialRetired, dReusePartial.deltaStartIndex!)).toEqual([d5, u5])
    }

    // 4. 跨进程重启后从磁盘 sessions.json 恢复：coreSentCount/coreSentHash/sentDeveloperDigests 完整保留，直接走 resume！
    const coordReloaded = new SessionCoordinator('/work', createFileSessionStore(dir))
    const dResume = await coordReloaded.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredShrink },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dResume.kind).toBe('resume')
    if (dResume.kind === 'resume') {
      expect(dResume.deltaStartIndex).toBe(8)
      expect(dResume.entry.coreSentCount).toBe(coreMessages(sentRound4).length)
      expect(dResume.entry.coreSentHash).toBe(corePrefixHash(sentRound4))
      expect(dResume.entry.sentDeveloperDigests).toEqual(developerMessageDigests(sentRound4))
    }

    // 5. 若历史 developer 被原地改写（非纯退休）或历史中间新插内容：安全降级到 reset-fresh，不得静默忽略
    const mutatedMid = [sys, dev('MUTATED v1'), u1, a1, u2, a2, u3, a3, u4, a4, d5, u5]
    const checkMutated = evaluateRecordContinuity(live, { ...base, messages: mutatedMid }, '/work', 'primary')
    expect(checkMutated).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 6. 存量旧 sessions.json（尚无 coreSentCount/coreSentHash）遭遇批量退休且 length <= sentCount：
    //    尾部能匹配到上轮 outputHash 且带新输入 → 平滑 reset-fresh，绝不误判 unrecoverable
    const legacyRecord = {
      sessionId: 'acp-legacy-issue9',
      cwd: '/work',
      sentCount: sentRound4.length,
      sentHash: prefixHash(sentRound4),
      outputHash: outputHash(a4.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }
    expect(evaluateRecordContinuity(legacyRecord, { ...base, messages: retiredShrink }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 截断回退到早期轮次（不含 a4 的 outputHash）仍保持 unrecoverable
    expect(evaluateRecordContinuity(legacyRecord, { ...base, messages: [sys, u1, a1, u5] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })

    // 7. 遇到真正的 unrecoverable（重发完全相同的旧前缀）时，不得销毁原本有效的内存与磁盘映射，后续正常请求仍可复用！
    const dupDecision = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: sentRound4 },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dupDecision).toMatchObject({ kind: 'unrecoverable' })
    expect(coord.getLive('sess-issue9::chat')).toBe(live)
    await store.flush()
    expect((await readSessionMap(dir))['sess-issue9::chat']?.sessionId).toBe('acp-issue9')
    // 随后正常发新一轮，依然顺利原位 reuse（绝无「没有可用的会话映射」连锁死锁）
    const recoveredDecision = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredEqual },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(recoveredDecision.kind).toBe('reuse')

    await store.close()
  })

  it('ContinuationState tolerates developer snapshot additions and bulk retirements during tool continuation without aborting', () => {
    const dev = (text: string) => createDeveloperMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'runtime', text }] } as never,
    }) as RequestMessage
    const sys = createSystemMessage('DSH system prompt')
    const d1 = dev('SNAP 1')
    const d2 = dev('SNAP 2')
    const d3 = dev('SNAP 3')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'inspect workspace' }], source: { kind: 'user' } })
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-dev-1'), name: 'read', arguments: '{}' }
    const a1 = createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr1 = createToolResultMessage({ callId: ToolCallId('dsh-tools-dev-1'), content: [{ type: 'text', text: 'ok' }], isError: false })

    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [sys, d1, d2, u1],
    }
    const cont = new ContinuationState(baseOpts)
    cont.emitted(call1)

    // 1. 工具等待期间在尾部或 assistant 后追加新的 developer 快照：必须接受
    expect(cont.accepts({ ...baseOpts, messages: [sys, d1, d2, u1, a1, tr1, d3] }, 1)).toBe(true)
    expect(cont.accepts({ ...baseOpts, messages: [sys, d1, d2, u1, d3, a1, tr1] }, 1)).toBe(true)

    // 2. 工具等待期间批量退休历史 d1、d2 并在尾部追加 d3：双指针必须对齐放行
    expect(cont.accepts({ ...baseOpts, messages: [sys, u1, a1, tr1, d3] }, 1)).toBe(true)

    // 3. 历史中间篡改或插入未见过的 developer 消息、或删掉 system/user：仍必须严格拒绝
    expect(cont.accepts({ ...baseOpts, messages: [sys, dev('TAMPERED'), u1, a1, tr1] }, 1)).toBe(false)
    expect(cont.accepts({ ...baseOpts, messages: [u1, a1, tr1] }, 1)).toBe(false)
  })

  it('collects between-step and trailing mid-turn host messages (Issue #10) without swallowing subagent-settled or duplicating across steps', async () => {
    const sys1 = createSystemMessage('System v1')
    const sys2 = createSystemMessage('System v2 refreshed in-place')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'wait for subagent' }], source: { kind: 'user' } })
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-wait-1'), name: 'wait_agent', arguments: '{}' }
    const a1 = createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr1 = createToolResultMessage({ callId: ToolCallId('dsh-tools-wait-1'), content: [{ type: 'text', text: '{"timedOut":false}' }], isError: false })

    const devBetween = createDeveloperMessage({
      content: [{ type: 'text', text: 'NEW MEMORY SNAPSHOT' }],
      source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'runtime', text: 'NEW MEMORY SNAPSHOT' }] } as never,
    }) as RequestMessage
    const settled = createUserMessage({
      content: [{ type: 'text', text: 'Subagent worker-1 finished. Secret=SUBAGENT-42' }],
      source: { kind: 'subagent-settled' } as never,
    }) as RequestMessage
    const jobDone = createUserMessage({
      content: [{ type: 'text', text: 'Background job finished.' }],
      source: { kind: 'tool-jobs' } as never,
    }) as RequestMessage

    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [sys1, u1],
    }
    const host = { continuation: new ContinuationState(baseOpts) }
    host.continuation.emitted(call1)

    // 1. 原地刷新 system 槽位 + 步间夹带 devBetween + 尾部追加 subagent-settled & tool-jobs：
    //    必须精准收集 [devBetween, settled, jobDone]，且不把原地刷新的 sys2 重复算进新增事件
    const step2Opts: GenerateOptions = {
      ...baseOpts,
      messages: [sys2, u1, devBetween, a1, tr1, settled, jobDone],
    }
    expect(host.continuation.accepts(step2Opts, 1)).toBe(true)
    const collected1 = host.continuation.collectMidTurnHostMessages(step2Opts, 1)
    expect(collected1).toEqual([devBetween, settled, jobDone])

    // 2. 编码为 <dsh-mid-turn-events> 信封（含标准 <dsh-message>）
    const encoded = await buildMidTurnHostContent(collected1, { supported: false })
    expect(encoded).toHaveLength(1)
    const text = encoded[0]?.type === 'text' ? encoded[0].text : ''
    expect(text).toContain(MID_TURN_EVENTS_OPEN)
    expect(text).toContain(MID_TURN_EVENTS_CLOSE)
    expect(text).toContain('SUBAGENT-42')
    expect(text).toContain('NEW MEMORY SNAPSHOT')
    expect(text).toContain('Background job finished.')

    // 3. 轮换账本后进入第 2 段工具调用：已透传过的 devBetween/settled/jobDone 不得重复收集
    rotateContinuation(host, step2Opts)
    const call2 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-read-2'), name: 'read', arguments: '{}' }
    host.continuation.emitted(call2)
    const a2 = createAssistantMessage({ content: [call2], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr2 = createToolResultMessage({ callId: ToolCallId('dsh-tools-read-2'), content: [{ type: 'text', text: 'file ok' }], isError: false })
    const step3Opts: GenerateOptions = {
      ...step2Opts,
      messages: [...step2Opts.messages, a2, tr2],
    }
    expect(host.continuation.accepts(step3Opts, 1)).toBe(true)
    expect(host.continuation.collectMidTurnHostMessages(step3Opts, 1)).toEqual([])

    // 4. 尾部若出现人类用户发言（source.kind === 'user' 或无 source 的 RequestUserInput），
    //    绝不视为宿主上下文，必须拒绝续轮走正规打断通路
    const humanInterrupt = createUserMessage({ content: [{ type: 'text', text: 'stop and change plan' }], source: { kind: 'user' } })
    const rawUserInput: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'raw human input' }] }
    expect(host.continuation.isHostContext(humanInterrupt)).toBe(false)
    expect(host.continuation.isHostContext(rawUserInput)).toBe(false)
    expect(host.continuation.accepts({ ...step3Opts, messages: [...step3Opts.messages, humanInterrupt] }, 1)).toBe(false)
    expect(host.continuation.accepts({ ...step3Opts, messages: [...step3Opts.messages, rawUserInput] }, 1)).toBe(false)
  })

  it('catches agent executor error notice after a prior step tool call even when tool_call_update(completed) arrives after resume()', async () => {
    let resolvePrompt!: (resp: { stopReason: 'end_turn' }) => void
    const promptPromise = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      resolvePrompt = resolve
    })
    const fakeLink = {
      prompt: () => promptPromise,
      cancel: async () => undefined,
    }
    const pending = new Set<string>(['dsh-tools-137'])
    const fakeBridge = {
      hasPending: (id: string) => pending.has(id),
      deliverResults: async (results: Array<{ callId: string }>) => {
        for (const r of results) pending.delete(r.callId)
      },
      exposedToolSchemas: () => [],
      exposedToolNames: () => [],
    }
    const terminations: Array<{ reason: string; clean?: boolean }> = []
    const turn = new PromptTurn('acp-step-err', {
      link: fakeLink as never,
      bridge: fakeBridge as never,
      bridgeOwner: 'owner-1',
      promptTimeoutMs: 60_000,
      parkSettleMs: 5,
      onTerminate: (reason, info) => terminations.push({ reason, clean: info?.clean }),
    })

    turn.startPrompt([{ type: 'text', text: 'filter tags' }])
    // Step 1: 模型发起工具调用并 park
    turn.handleSessionUpdate({
      sessionId: 'acp-step-err',
      update: { sessionUpdate: 'tool_call', toolCallId: 'acp-tc-1', title: 'bash', status: 'pending' },
    } as never)
    turn.handleParkedCall({ callId: 'dsh-tools-137', name: 'bash', arguments: '{"command":"echo ok"}' })

    const step1Chunks: Array<{ type: string; reason?: unknown }> = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step1Chunks.push(chunk)
    }
    expect(step1Chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })

    // Step 2: 宿主回喂工具结果后，agy 先发回 Step 1 工具的 completed 更新，随后执行器报错并以 end_turn 收尾
    turn.resume()
    await turn.deliverToolResults([{ callId: 'dsh-tools-137', text: 'ok', isError: false }])
    turn.handleSessionUpdate({
      sessionId: 'acp-step-err',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'acp-tc-1', status: 'completed' },
    } as never)
    turn.handleSessionUpdate({
      sessionId: 'acp-step-err',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n',
        },
      },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })

    const step2Chunks: Array<{ type: string; reason?: { kind: string; failure?: { code: string; message: string } } }> = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step2Chunks.push(chunk as never)
    }
    const finish = step2Chunks.at(-1)
    expect(finish?.type).toBe('finish')
    expect(finish?.reason?.kind).toBe('error')
    expect(finish?.reason?.failure?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(finish?.reason?.failure?.message).toContain('MODEL_PLACEHOLDER_M532')
    expect(terminations).toHaveLength(1)
    expect(terminations[0]?.clean).toBe(true)
  })

  it('forces session/set_config_option on reuse after upstream model-not-found or shrunken model list to prevent silent model drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-model-drift-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined
    let newSessionCalls = 0
    let degraded = false
    let failNextChatWithModelNotFound = false
    let activeModelOnServer = 'gemini-4-neon'
    let activeEffortOnServer = 'high'
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = []

    const makeOpts = (model: string, effort: string, shrink: boolean): SessionConfigOption[] => [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: model,
        options: shrink
          ? [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }]
          : [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            ],
      },
      {
        type: 'select',
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        currentValue: effort,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const fakeLink = {
      closed: false,
      setHandlers: (h: unknown) => { handlersRef = h as { onSessionUpdate: (n: unknown) => void } },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async () => {
        newSessionCalls += 1
        const defaultModel = degraded ? 'gemini-4-hydrogen' : 'gemini-4-neon'
        if (degraded) activeModelOnServer = 'gemini-4-hydrogen'
        return {
          sessionId: `acp-drift-${newSessionCalls}`,
          configOptions: makeOpts(defaultModel, 'high', degraded),
        }
      },
      resumeSession: async (params: { sessionId: string }) => ({
        sessionId: params.sessionId,
        configOptions: makeOpts(activeModelOnServer, activeEffortOnServer, degraded),
      }),
      setConfigOption: async (params: { sessionId: string; configId: string; value: string }) => {
        setConfigCalls.push(params)
        if (degraded && params.configId === 'model' && params.value === 'gemini-4-neon') {
          throw new Error('ACP 请求被拒绝 (session/set_config_option): Unknown model ID: gemini-4-neon')
        }
        if (params.configId === 'model') activeModelOnServer = params.value
        if (params.configId === 'thought_level') activeEffortOnServer = params.value
        return { configOptions: makeOpts(activeModelOnServer, activeEffortOnServer, degraded) }
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string }) => {
        if (failNextChatWithModelNotFound) {
          failNextChatWithModelNotFound = false
          activeModelOnServer = 'gemini-4-hydrogen'
          handlersRef?.onSessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n',
              },
            },
          })
          return { stopReason: 'end_turn' as const }
        }
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `ok:${activeModelOnServer}:${activeEffortOnServer}` },
          },
        })
        return { stopReason: 'end_turn' as const }
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (handlers) => {
        handlersRef = handlers as { onSessionUpdate: (n: unknown) => void }
        return fakeLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string; failure?: { code: string; message: string } } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason as never
      }
      return { blocks, finishReason }
    }

    const sid = 'dsh-drift-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn-1' }], source: { kind: 'user' } })
    const r1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1],
    })
    expect(r1.finishReason?.kind).toBe('stop')
    expect(r1.blocks[0]).toEqual({ type: 'text', text: 'ok:gemini-4-neon:high' })
    expect(setConfigCalls).toHaveLength(0)

    // 场景 A：后台 one-shot（如 session-title / timeline）触发 session/new 时上游列表短暂收缩为 count=1（缺 gemini-4-neon）
    degraded = true
    await expect(run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      purpose: 'session-title',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'summarize' }], source: { kind: 'user' } })],
    })).rejects.toThrow('Unknown model ID: gemini-4-neon')

    // 随后上游恢复完整模型列表，但主会话服务端状态已漂移到 gemini-4-hydrogen；
    // 复用主会话时即使本地缓存仍是 gemini-4-neon，也必须强制重发 session/set_config_option 拉回！
    degraded = false
    const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn-2' }], source: { kind: 'user' } })
    setConfigCalls.length = 0
    const r2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2],
    })
    expect(r2.finishReason?.kind).toBe('stop')
    expect(r2.blocks[0]).toEqual({ type: 'text', text: 'ok:gemini-4-neon:high' })
    expect(setConfigCalls).toEqual([
      { sessionId: 'acp-drift-1', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'acp-drift-1', configId: 'thought_level', value: 'high' },
    ])

    // 场景 B：主会话自身在回合中遭遇 ⚠ agent executor error: ... unknown model key MODEL_PLACEHOLDER_M532: model not found
    // 必须按 AGY_UPSTREAM_ERROR_NOTICE 失败收尾，且下一轮「继续」复用时强制重发 set_config_option 拉回原模型
    const a2 = createAssistantMessage({ content: r2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn-3' }], source: { kind: 'user' } })
    failNextChatWithModelNotFound = true
    setConfigCalls.length = 0
    const r3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3],
    })
    expect(r3.finishReason?.kind).toBe('error')
    expect(r3.finishReason?.failure?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)

    const u4 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
    setConfigCalls.length = 0
    const r4 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3, u4],
    })
    expect(r4.finishReason?.kind).toBe('stop')
    expect(r4.blocks[0]).toEqual({ type: 'text', text: 'ok:gemini-4-neon:high' })
    expect(setConfigCalls).toEqual([
      { sessionId: 'acp-drift-1', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'acp-drift-1', configId: 'thought_level', value: 'high' },
    ])

    await adapter.dispose()
    await store.close()
  })

  it('seeded fork session uses ACP session/fork without cold replay and falls back cleanly on -32002 without harming parent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-fork-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlers: AgentLinkHandlers | undefined
    let newCalls = 0
    let forkCalls = 0
    let failNextForkWithNotFound = false
    const prompts: Array<{ sessionId: string; text: string }> = []

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        newCalls += 1
        return {
          sessionId: `acp-new-${newCalls}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
        }
      },
      forkSession: async (params: { sessionId: string }) => {
        forkCalls += 1
        if (failNextForkWithNotFound) {
          failNextForkWithNotFound = false
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'session not found', {
            jsonRpc: { code: -32002, message: 'session not found' },
          })
        }
        return {
          sessionId: `acp-fork-${forkCalls}-from-${params.sessionId}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
        }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = req.prompt.map((b) => b.text ?? '').join('')
        prompts.push({ sessionId: req.sessionId, text })
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${req.sessionId}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    }

    const parentSid = 'dsh-parent-fork' as GenerateOptions['sessionId']
    const childSid1 = 'dsh-child-fork-1' as GenerateOptions['sessionId']
    const childSid2 = 'dsh-child-fork-2' as GenerateOptions['sessionId']
    const seededSet = new Set([String(childSid1), String(childSid2)])

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async (h) => {
        handlers = h
        return fakeLink as never
      },
      recycleLink: async () => {},
      sessionStore: store,
      isSeededSession: (id) => seededSet.has(id),
      resolveParentSessionId: (id) => (seededSet.has(id) ? String(parentSid) : undefined),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string; failure?: { code?: string; message?: string } } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }

    // 1. 父会话跑完 Turn 1
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'parent-secret-alpha' }], source: { kind: 'user' } })
    const rParent1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      messages: [u1],
    })
    expect(rParent1.finishReason?.kind).toBe('stop')
    expect(newCalls).toBe(1)
    const aParent1 = createAssistantMessage({ content: rParent1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })

    // 2. 子会话 1 从父会话末尾分叉：必须命中 ACP session/fork，只发增量 child-q1（绝不冷重放 parent-secret-alpha）
    const uChild1 = createUserMessage({ content: [{ type: 'text', text: 'child-q1' }], source: { kind: 'user' } })
    const rChild1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: childSid1,
      messages: [u1, aParent1, uChild1],
    })
    expect(rChild1.finishReason?.kind).toBe('stop')
    expect(forkCalls).toBe(1)
    expect(newCalls).toBe(1)
    expect(prompts[prompts.length - 1]?.sessionId).toBe('acp-fork-1-from-acp-new-1')
    expect(prompts[prompts.length - 1]?.text).toContain('child-q1')
    expect(prompts[prompts.length - 1]?.text).not.toContain('parent-secret-alpha')

    // 3. 子会话 2 分叉时遇到服务端 -32002：平滑回退到 newSession 冷重放，且不破坏父会话原映射！
    failNextForkWithNotFound = true
    const uChild2 = createUserMessage({ content: [{ type: 'text', text: 'child-q2' }], source: { kind: 'user' } })
    const rChild2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: childSid2,
      messages: [u1, aParent1, uChild2],
    })
    expect(rChild2.finishReason?.kind).toBe('stop')
    expect(forkCalls).toBe(2)
    expect(newCalls).toBe(2)
    expect(prompts[prompts.length - 1]?.sessionId).toBe('acp-new-2')
    expect(prompts[prompts.length - 1]?.text).toContain('parent-secret-alpha')

    // 4. 父会话继续 Turn 2 仍原位复用 acp-new-1（未被子会话分叉失败影响）
    const uParent2 = createUserMessage({ content: [{ type: 'text', text: 'parent-q2' }], source: { kind: 'user' } })
    const rParent2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      messages: [u1, aParent1, uParent2],
    })
    expect(rParent2.finishReason?.kind).toBe('stop')
    expect(prompts[prompts.length - 1]?.sessionId).toBe('acp-new-1')
    expect(prompts[prompts.length - 1]?.text).not.toContain('parent-secret-alpha')

    await adapter.dispose()
    await store.close()
  })

  it('enforces default mode, self-heals -32002 on reuse config sync, warns on autoReview native bypass, and cleans ephemeral aux sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-hardening-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlers: AgentLinkHandlers | undefined
    let newCalls = 0
    let failNextSetConfigWithNotFound = false
    const setModes: Array<{ sessionId: string; modeId: string }> = []
    const cleanedEphemerals: string[] = []
    const warnings: string[] = []

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        newCalls += 1
        return {
          sessionId: `acp-hard-${newCalls}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
          modes: {
            currentModeId: 'auto',
            availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'accept-edits' }],
          },
        }
      },
      setConfigOption: async (req: { sessionId: string; value: string }) => {
        if (failNextSetConfigWithNotFound) {
          failNextSetConfigWithNotFound = false
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'session not found', {
            jsonRpc: { code: -32002, message: 'session not found' },
          })
        }
        return { configOptions: configOptionsFor('gemini-4-neon', req.value === 'medium' ? 'medium' : 'high') }
      },
      setMode: async (req: { sessionId: string; modeId: string }) => {
        setModes.push(req)
        return {}
      },
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        // 模拟 agy 1.5.25 意外自动放行了非桥原生工具（autoReview 元数据）
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: `native-bypass-${newCalls}`,
            name: 'read_file',
            _meta: { antigravity: { autoReview: { decision: 'auto_approved', trigger: 'workspace_read', escalated: false } } },
          },
        } as never)
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${req.sessionId}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async (h) => {
        handlers = h
        return fakeLink as never
      },
      recycleLink: async () => {},
      sessionStore: store,
      onEphemeralSessionClosed: (sid) => { cleanedEphemerals.push(sid) },
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      log: { info: () => {}, warn: (msg) => { warnings.push(msg) } },
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }

    const chatSid = 'dsh-hard-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const r1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: chatSid,
      messages: [u1],
    })
    expect(r1.finishReason?.kind).toBe('stop')
    // 1. 强制将 auto 拉回 default
    expect(setModes).toContainEqual({ sessionId: 'acp-hard-1', modeId: 'default' })
    // 2. 捕获并告警非桥原生工具的 autoReview 放行
    expect(warnings.some((w) => w.includes('autoReview') && w.includes('read_file'))).toBe(true)

    // 3. 复用会话切档位时若服务端返 -32002：自动清理失效映射并新建 acp-hard-2 完成回合
    const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'switch effort' }], source: { kind: 'user' } })
    failNextSetConfigWithNotFound = true
    const r2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('medium'),
      sessionId: chatSid,
      messages: [u1, a1, u2],
    })
    expect(r2.finishReason?.kind).toBe('stop')
    expect(newCalls).toBe(2)
    expect(warnings.some((w) => w.includes('-32002'))).toBe(true)

    // 4. 一次性辅助会话结束后自动回调磁盘清理
    const rAux = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      purpose: 'session-title',
      messages: [u1],
    })
    expect(rAux.finishReason?.kind).toBe('stop')
    await new Promise((r) => setTimeout(r, 10))
    expect(cleanedEphemerals).toEqual(['acp-hard-3'])

    await adapter.dispose()
    await store.close()
  })

  it('discoverModels coalesces concurrent probes, never leaks link busy count on abort, and prepareCall drains retired link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-discover-race-'))
    dirs.push(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let newSessionCalls = 0
    let idleNotified = 0
    let releaseNewSession!: () => void
    let newSessionEntered!: () => void
    const newSessionGate = new Promise<void>((r) => { newSessionEntered = r })
    const newSessionBlocker = new Promise<void>((r) => { releaseNewSession = r })

    let getLinkCalls = 0
    let releaseGetLink!: () => void
    const getLinkBlocker = new Promise<void>((r) => { releaseGetLink = r })

    const fakeLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        newSessionCalls += 1
        if (newSessionCalls === 1) {
          newSessionEntered()
          await newSessionBlocker
        }
        return {
          sessionId: `probe-${newSessionCalls}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
        }
      },
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as const }),
    }

    let blockNextGetLink = false
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      canReadImages: () => true,
      getLink: async () => {
        getLinkCalls += 1
        if (blockNextGetLink) {
          blockNextGetLink = false
          await getLinkBlocker
        }
        return fakeLink as unknown as AgentLink
      },
      recycleLink: async () => {},
      onLinkIdle: () => { idleNotified += 1 },
      readSettings: () => ({}),
    })

    // 1. 并发 discoverModels 单飞，且单方取消不误伤同行者
    const ac1 = new AbortController()
    const p1 = adapter.discoverModels(ac1.signal)
    const p2 = adapter.discoverModels()
    await newSessionGate
    expect(newSessionCalls).toBe(1)
    ac1.abort(new Error('caller 1 aborted'))
    await expect(p1).rejects.toThrow(/取消/)
    releaseNewSession()
    const models = await p2
    expect(newSessionCalls).toBe(1)
    expect(models.some((m) => m.id === 'gemini-4-neon')).toBe(true)
    expect(adapter.isLinkBusy(fakeLink as unknown as AgentLink)).toBe(false)

    // 2. 在 getLink() 返回瞬间 signal 已中止：不得泄漏 #streamsByLink，链路必须保持非繁忙
    blockNextGetLink = true
    const ac2 = new AbortController()
    const pAborted = adapter.discoverModels(ac2.signal)
    await new Promise((r) => setTimeout(r, 10))
    ac2.abort(new Error('abort right after getLink'))
    releaseGetLink()
    await expect(pAborted).rejects.toThrow(/取消/)
    await new Promise((r) => setTimeout(r, 10))
    expect(adapter.isLinkBusy(fakeLink as unknown as AgentLink)).toBe(false)

    // 3. prepareCall 冷探针后会通知 onLinkIdle，确保切账号期间退位的链路及时排空
    const beforeIdle = idleNotified
    const catalog2 = new CatalogStore({ cacheDir: dir })
    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: catalog2,
      canReadImages: () => true,
      getLink: async () => fakeLink as unknown as AgentLink,
      recycleLink: async () => {},
      onLinkIdle: () => { idleNotified += 1 },
      readSettings: () => ({}),
    })
    await adapter2.prepareCall('antigravity-acp', 'gemini-4-neon')
    expect(idleNotified).toBeGreaterThan(beforeIdle)
    expect(getLinkCalls).toBeGreaterThanOrEqual(2)

    await adapter.dispose()
    await adapter2.dispose()
  })

  it('sends _meta.antigravity.eagerMcpServers=["dsh-tools"] across session/new, session/resume, and session/fork when tools are attached (agy 1.5.26+)', async () => {
    expect(buildSessionMeta()).toEqual({ disableBuiltInTools: true })
    expect(buildSessionMeta({ hasBridgeTools: true })).toEqual({
      disableBuiltInTools: true,
      antigravity: { eagerMcpServers: ['dsh-tools'] },
    })
    expect(buildSessionMeta({ hasBridgeTools: true, systemAppend: 'SYS-HINT' })).toEqual({
      disableBuiltInTools: true,
      antigravity: {
        eagerMcpServers: ['dsh-tools'],
        systemPrompt: { append: 'SYS-HINT' },
      },
    })

    const dir = mkdtempSync(join(tmpdir(), 'agy-eager-meta-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const sampleTools: ToolSchema[] = [{
      name: 'echo',
      description: 'Echo text',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }]

    const newMetas: Array<Record<string, unknown> | undefined> = []
    const resumeMetas: Array<Record<string, unknown> | undefined> = []
    const forkMetas: Array<Record<string, unknown> | undefined> = []
    let handlersRef: AgentLinkHandlers | undefined
    let linkClosed = false
    let seq = 0

    const makeLink = () => ({
      get closed() { return linkClosed },
      initializeResponse: {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (params: { _meta?: Record<string, unknown> }) => {
        newMetas.push(params._meta)
        return { sessionId: `acp-new-${++seq}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      resumeSession: async (params: { sessionId: string; _meta?: Record<string, unknown> }) => {
        resumeMetas.push(params._meta)
        return { sessionId: params.sessionId, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      forkSession: async (params: { sessionId: string; _meta?: Record<string, unknown> }) => {
        forkMetas.push(params._meta)
        return { sessionId: `acp-fork-${++seq}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        handlersRef?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    })

    const parentSid = 'dsh-eager-parent' as GenerateOptions['sessionId']
    const childSid = 'dsh-eager-child' as GenerateOptions['sessionId']
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      isSeededSession: (id) => id === String(childSid),
      resolveParentSessionId: (id) => (id === String(childSid) ? String(parentSid) : undefined),
      getLink: async (h) => {
        handlersRef = h
        return makeLink() as unknown as AgentLink
      },
      recycleLink: async () => {},
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const drain = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
      }
      return blocks
    }

    // 1. session/new with tools + explicit system prompt -> eagerMcpServers & systemPrompt.append coexist
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const a1Blocks = await drain({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      system: 'Keep replies terse.',
      tools: sampleTools,
      messages: [u1],
    })
    expect(newMetas[0]).toEqual({
      disableBuiltInTools: true,
      antigravity: {
        eagerMcpServers: ['dsh-tools'],
        systemPrompt: { append: 'Keep replies terse.' },
      },
    })

    // 2. 模拟链路关闭后跨进程 session/resume 带工具 -> 同样携带 eagerMcpServers
    linkClosed = true
    const a1 = createAssistantMessage({ content: a1Blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
    const a2Blocks = await drain({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      system: 'Keep replies terse.',
      tools: sampleTools,
      messages: [u1, a1, u2],
    })
    expect(resumeMetas[0]).toEqual({
      disableBuiltInTools: true,
      antigravity: { eagerMcpServers: ['dsh-tools'] },
    })

    // 3. session/fork 带工具 -> 同样携带 eagerMcpServers
    linkClosed = false
    const a2 = createAssistantMessage({ content: a2Blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const uFork = createUserMessage({ content: [{ type: 'text', text: 'forked turn' }], source: { kind: 'user' } })
    await drain({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: childSid,
      system: 'Keep replies terse.',
      tools: sampleTools,
      messages: [u1, a1, u2, a2, uFork],
    })
    expect(forkMetas[0]).toEqual({
      disableBuiltInTools: true,
      antigravity: { eagerMcpServers: ['dsh-tools'] },
    })

    await adapter.dispose()
    await store.close()
  })

  it('Issue #15: CatalogStore refuses passive ACP shrinkage downgrade, auto-heals pre-corrupted catalog.json via CLI, and prunes deprecated models on force refresh', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-issue15-cat-'))
    dirs.push(cacheDir)
    const warns: string[] = []
    const fullOpts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      },
    ] as unknown as SessionConfigOption[]

    const shrunkenOpts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-hydrogen',
        options: [
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
    ] as unknown as SessionConfigOption[]

    let cliRows = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', tiers: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'high'] },
    ]
    let cliCalls = 0

    const cat = new CatalogStore({
      cacheDir,
      loadCliModels: async () => {
        cliCalls += 1
        return cliRows
      },
      log: { warn: (m) => warns.push(m) },
    })

    // 1. 观测完整 4 家族并落盘
    cat.observeConfigOptions(fullOpts, { authoritative: true })
    cat.observeAvailableModels({
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' },
        ],
      },
    })
    await cat.flush()

    // 2. 模拟污染 ACP 进程返回残缺的 2 家族：必须保留 4 家族并打 warn，不得把残缺结果覆写进 catalog.json
    cat.observeConfigOptions(shrunkenOpts, { authoritative: false })
    cat.observeAvailableModels({
      models: { availableModels: [{ modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' }] },
    })
    await cat.flush()
    expect(warns.some((w) => w.includes('观测到 ACP 模型目录收缩'))).toBe(true)
    const diskAfterShrink = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string }>
      acpFamilyTiers: Record<string, string[]>
    }
    expect(diskAfterShrink.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5']),
    )
    expect(diskAfterShrink.acpFamilyTiers['gemini-4-neon']).toEqual(['xhigh'])

    // 3. 模拟升级前磁盘已存在被污染的 catalog.json（models 只有 2 个但 modelThoughtLevels 残留 neon）：
    // 重建 CatalogStore 调用 listAllModels 必须自动感知并拉一次 CLI 补齐全部 4 家族
    const corruptedDir = mkdtempSync(join(tmpdir(), 'agy-issue15-corrupted-'))
    dirs.push(corruptedDir)
    writeFileSync(join(corruptedDir, 'catalog.json'), JSON.stringify({
      format: 3,
      models: [
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
      modelThoughtLevels: {
        'gemini-4-neon': { configId: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
      },
    }))
    cliCalls = 0
    const healed = new CatalogStore({
      cacheDir: corruptedDir,
      loadCliModels: async () => {
        cliCalls += 1
        return cliRows
      },
    })
    const healedList = await healed.listAllModels('antigravity-acp')
    expect(cliCalls).toBe(1)
    expect(healedList.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5']),
    )

    // 4. 用户显式强制刷新（force: true）且官方 CLI 确实下线了 gemini-4-carbon：权威收敛并落盘
    cliRows = cliRows.filter((row) => row.id !== 'gemini-4-carbon')
    await cat.refreshCliModels(true)
    await cat.flush()
    const diskAfterPrune = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string }>
    }
    expect(diskAfterPrune.models.map((m) => m.id)).not.toContain('gemini-4-carbon')
    expect(diskAfterPrune.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5']),
    )
  })

  it('Issue #15: retires poisoned ACP link on missing model across resume/reuse/concurrent turns, guards against restart storms, and preserves sessions.json unless -32002', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue15-adapt-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const warns: string[] = []

    const makeOpts = (activeModel: string, includeNeon: boolean): SessionConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: activeModel,
        options: includeNeon
          ? [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            ]
          : [
              { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ] as unknown as SessionConfigOption[]

    type MockLink = {
      readonly tag: string
      closed: boolean
      includeNeon: boolean
      failResumeWithNotFound?: boolean
      setConfigCalls: Array<{ sessionId: string; configId: string; value: string }>
      resumeCalls: number
      newCalls: number
      setHandlers: (h: AgentLinkHandlers) => void
      supportsSystemPromptAppend: () => boolean
      supportsResumeSession: () => boolean
      supportsForkSession: () => boolean
      newSession: () => Promise<{ sessionId: string; configOptions: SessionConfigOption[] }>
      resumeSession: (p: { sessionId: string }) => Promise<{ sessionId: string; configOptions: SessionConfigOption[] }>
      setConfigOption: (p: { sessionId: string; configId: string; value: string }) => Promise<{ configOptions: SessionConfigOption[] }>
      setMode: () => Promise<Record<string, never>>
      closeSession: () => Promise<void>
      cancel: () => Promise<void>
      prompt: (p: { sessionId: string }) => Promise<{ stopReason: 'end_turn' }>
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let linkSeq = 0
    const createMockLink = (includeNeon: boolean): MockLink => {
      const tag = `link-${++linkSeq}`
      let currentModel = includeNeon ? 'gemini-4-neon' : 'gemini-4-hydrogen'
      const link: MockLink = {
        tag,
        closed: false,
        includeNeon,
        setConfigCalls: [],
        resumeCalls: 0,
        newCalls: 0,
        setHandlers: (h) => { activeHandlers = h },
        supportsSystemPromptAppend: () => true,
        supportsResumeSession: () => true,
        supportsForkSession: () => true,
        newSession: async () => {
          link.newCalls += 1
          return { sessionId: `acp-${tag}-${link.newCalls}`, configOptions: makeOpts(currentModel, link.includeNeon) }
        },
        resumeSession: async (p) => {
          link.resumeCalls += 1
          if (link.failResumeWithNotFound) {
            throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'session not found', {
              jsonRpc: { code: -32002, message: 'session not found' },
            })
          }
          return { sessionId: p.sessionId, configOptions: makeOpts(currentModel, link.includeNeon) }
        },
        setConfigOption: async (p) => {
          link.setConfigCalls.push(p)
          if (p.configId === 'model' && ((!link.includeNeon && p.value === 'gemini-4-neon') || p.value === 'gemini-4-ghost')) {
            throw new AgentLinkError(
              AGY_LINK_ERROR.AGENT_REFUSED,
              `ACP 请求被拒绝 (session/set_config_option): Unknown model ID: ${p.value}`,
              { jsonRpc: { code: -32602, message: `Unknown model ID: ${p.value}` } },
            )
          }
          if (p.configId === 'model') currentModel = p.value
          return { configOptions: makeOpts(currentModel, link.includeNeon) }
        },
        setMode: async () => ({}),
        closeSession: async () => {},
        cancel: async () => {},
        prompt: async (p) => {
          activeHandlers?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${tag}:${currentModel}` } },
          } as never)
          return { stopReason: 'end_turn' }
        },
      }
      return link
    }

    // 依次提供：健康链路 1（建会话）→ 污染链路 2（缺 neon，模拟重启后坏进程）→ 健康链路 3（退位自愈后）→ 缺 ghost 链路 4/5
    const queue: MockLink[] = [
      createMockLink(true),  // link-1: healthy
      createMockLink(false), // link-2: poisoned (missing neon)
      createMockLink(true),  // link-3: healthy replacement after retire
      createMockLink(true),  // link-4: replacement when testing genuinely missing model
      createMockLink(true),  // link-5: should NOT be reached due to cooldown
    ]
    let currentLink = queue.shift()!
    const retiredLinks: string[] = []

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      modelRecoveryCooldownMs: 60_000,
      log: { info: () => undefined, warn: (m) => warns.push(m) },
      getLink: async (h) => {
        activeHandlers = h
        return currentLink as unknown as AgentLink
      },
      recycleLink: async () => undefined,
      retireLink: async (link) => {
        const mock = link as unknown as MockLink
        if (currentLink !== mock) return false
        retiredLinks.push(mock.tag)
        currentLink = queue.shift()!
        return true
      },
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string; failure?: { code?: string; message?: string } } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }

    const sid = 'dsh-issue15-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const r1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1],
    })
    expect(r1.finishReason?.kind).toBe('stop')
    expect(r1.blocks[0]).toEqual({ type: 'text', text: 'reply:link-1:gemini-4-neon' })
    await catalog.flush()

    // 1. 模拟进程重启后落到污染链路 link-2（缺 neon）：
    //    session/resume 必须前置发现缺失、零污染 CatalogStore、不发无效 set_config_option、退位 link-2 并在 link-3 一次恢复成功！
    const link1 = currentLink
    link1.closed = true
    const link2 = queue.shift()!
    currentLink = link2
    const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
    const r2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2],
    })
    expect(r2.finishReason?.kind).toBe('stop')
    expect(r2.blocks[0]).toEqual({ type: 'text', text: 'reply:link-3:gemini-4-neon' })
    expect(retiredLinks).toEqual(['link-2'])
    expect(link2.setConfigCalls).toHaveLength(0) // 前置拦截，未发无效 set_config_option
    expect((await catalog.listAllModels('antigravity-acp')).map((m) => m.id)).toContain('gemini-4-neon')

    // 2. 真下线/不存在的模型（gemini-4-ghost）：仅允许退位重建 1 次，冷却期内二次请求不再重启进程；
    //    且 session/resume 失败（非 -32002）绝不得删除 sessions.json 中的会话映射！
    const link3 = currentLink
    link3.closed = true
    const a2 = createAssistantMessage({ content: r2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn 3 ghost' }], source: { kind: 'user' } })
    await expect(run({
      provider: 'antigravity-acp',
      model: 'gemini-4-ghost',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3],
    })).rejects.toThrow(/Unknown model ID: gemini-4-ghost/)
    expect(retiredLinks).toEqual(['link-2', 'link-3'])
    // 磁盘映射必须仍健在！
    expect((await store.get(`${String(sid)}::chat`))?.sessionId).toBe('acp-link-1-1')

    // 冷却期内再次请求同一个不存在的模型：不得再次退位 link-4（防风暴），且仍保留映射
    await expect(run({
      provider: 'antigravity-acp',
      model: 'gemini-4-ghost',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3],
    })).rejects.toThrow(/Unknown model ID: gemini-4-ghost/)
    expect(retiredLinks).toEqual(['link-2', 'link-3'])
    expect(currentLink.tag).toBe('link-4')
    expect((await store.get(`${String(sid)}::chat`))?.sessionId).toBe('acp-link-1-1')

    // 3. 切回正常的 gemini-4-neon 立刻能从保留下来的 sessions.json 映射接续！
    const u3Ok = createUserMessage({ content: [{ type: 'text', text: 'turn 3 ok' }], source: { kind: 'user' } })
    const r3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3Ok],
    })
    expect(r3.finishReason?.kind).toBe('stop')
    expect(r3.blocks[0]).toEqual({ type: 'text', text: 'reply:link-4:gemini-4-neon' })

    // 4. 只有远端明确返回 -32002（会话确实不存在）时，才将 sessions.json 映射标记为 resetPending（不再 resume，但跨重启可 reset-fresh 自愈，Issue #23）
    currentLink.closed = true
    currentLink.failResumeWithNotFound = true
    const a3 = createAssistantMessage({ content: r3.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn 4 gone' }], source: { kind: 'user' } })
    await expect(run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3Ok, a3, u4],
    })).rejects.toThrow(/-32002/)
    expect(await store.get(`${String(sid)}::chat`)).toMatchObject({ sessionId: 'acp-link-1-1', resetPending: true })

    // 5. 并发两个对话撞上同一污染链路 link-5（缺 neon），以及活会话 reuse 切模型撞 Unknown model ID：
    //    两者必须共享同一次退位并汇聚到新健康链路，且不中断会话延续
    const poisonedConcurrent = createMockLink(false)
    const healthyReplacement = createMockLink(true)
    currentLink = poisonedConcurrent
    queue.length = 0
    queue.push(healthyReplacement)
    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      modelRecoveryCooldownMs: 60_000,
      log: { info: () => undefined, warn: (m) => warns.push(m) },
      getLink: async (h) => {
        activeHandlers = h
        return currentLink as unknown as AgentLink
      },
      recycleLink: async () => undefined,
      retireLink: async (link) => {
        const mock = link as unknown as MockLink
        if (currentLink !== mock) return false
        retiredLinks.push(mock.tag)
        currentLink = queue.shift()!
        return true
      },
      resolveAccount: () => ({ id: 'primary', revision: 2 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    const run2 = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string } | undefined
      for await (const chunk of adapter2.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }
    const [c1, c2] = await Promise.all([
      run2({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'dsh-conc-a' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'a' }], source: { kind: 'user' } })],
      }),
      run2({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'dsh-conc-b' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'b' }], source: { kind: 'user' } })],
      }),
    ])
    expect(c1.finishReason?.kind).toBe('stop')
    expect(c2.finishReason?.kind).toBe('stop')
    expect(c1.blocks[0]).toEqual({ type: 'text', text: `reply:${healthyReplacement.tag}:gemini-4-neon` })
    expect(c2.blocks[0]).toEqual({ type: 'text', text: `reply:${healthyReplacement.tag}:gemini-4-neon` })
    // 并发双请求对同一污染链路只退位 1 次
    expect(retiredLinks.filter((t) => t === poisonedConcurrent.tag)).toHaveLength(1)

    // 6. 内存活会话 reuse 原位切到 neon 时旧链路缺 neon：优雅退位并通过 session/resume 在新健康链路接续
    const poisonedReuse = createMockLink(false)
    const healthyReuse = createMockLink(true)
    currentLink = poisonedReuse
    queue.length = 0
    queue.push(healthyReuse)
    const uReuse1 = createUserMessage({ content: [{ type: 'text', text: 'hydrogen turn' }], source: { kind: 'user' } })
    const rReuse1 = await run2({
      provider: 'antigravity-acp',
      model: 'gemini-4-hydrogen',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'dsh-reuse-heal' as GenerateOptions['sessionId'],
      messages: [uReuse1],
    })
    expect(rReuse1.blocks[0]).toEqual({ type: 'text', text: `reply:${poisonedReuse.tag}:gemini-4-hydrogen` })
    const aReuse1 = createAssistantMessage({ content: rReuse1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
    const uReuse2 = createUserMessage({ content: [{ type: 'text', text: 'switch to neon' }], source: { kind: 'user' } })
    const rReuse2 = await run2({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'dsh-reuse-heal' as GenerateOptions['sessionId'],
      messages: [uReuse1, aReuse1, uReuse2],
    })
    expect(rReuse2.finishReason?.kind).toBe('stop')
    expect(rReuse2.blocks[0]).toEqual({ type: 'text', text: `reply:${healthyReuse.tag}:gemini-4-neon` })
    expect(healthyReuse.resumeCalls).toBe(1)
    expect(retiredLinks).toContain(poisonedReuse.tag)

    await adapter2.dispose()

    await adapter.dispose()
    await store.close()
  })

  it('Issue #15 tail-end guards: cold-start empty cache unions CLI models once and discoverModels retires poisoned link on shrinkage', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-issue15-tail-'))
    dirs.push(cacheDir)

    // 1. 全新环境无 catalog.json，首次被动 ACP 观测仅返回残缺 2 个家族时，
    //    listAllModels 自动单飞补拉一次 CLI 模型清单补全并集，避免首启即锁定残缺目录。
    let cliLoads = 0
    const coldCatalog = new CatalogStore({
      cacheDir,
      loadCliModels: async () => {
        cliLoads += 1
        return [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['high', 'xhigh'] },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'high'] },
        ]
      },
    })
    coldCatalog.observeConfigOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-hydrogen',
        options: [
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
    ], { authoritative: false })
    const unioned = await coldCatalog.listAllModels('antigravity-acp')
    expect(unioned.map((m) => m.id)).toEqual(['gemini-4-hydrogen', 'claude-opus-5-5', 'gemini-4-neon'])
    expect(cliLoads).toBe(1)

    // 2. discoverModels 探针观测到常驻进程目录收缩时，主动调用 retireLink 优雅退位污染进程
    let retiredCount = 0
    const shrinkCatalog = new CatalogStore({ cacheDir: mkdtempSync(join(tmpdir(), 'agy-disc-shrink-')) })
    shrinkCatalog.observeConfigOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
    ], { authoritative: true })
    const poisonedLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      newSession: async () => ({
        sessionId: 'probe-shrink',
        configOptions: [{
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-hydrogen',
          options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
        }],
      }),
      closeSession: async () => undefined,
      close: async () => undefined,
    } as unknown as AgentLink
    const probeAdapter = new AntigravityAcpAdapter({
      catalog: shrinkCatalog,
      getLink: async () => poisonedLink,
      recycleLink: async () => undefined,
      retireLink: async (link) => { if (link === poisonedLink) retiredCount += 1 },
      readSettings: () => ({ idleRecycleMs: 0 }),
    })
    const visible = await probeAdapter.discoverModels()
    expect(visible.map((m) => m.id)).toContain('gemini-4-neon')
    expect(retiredCount).toBe(1)
    await probeAdapter.dispose()
  })

  it('latestUserRequest selects schedule/im/webhook triggers instead of replaying stale user turns', () => {
    const oldUser = createUserMessage({ content: [{ type: 'text', text: '发版' }], source: { kind: 'user' } })
    const oldAssistant = createAssistantMessage({
      content: [{ type: 'text', text: '已完成发版' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const scheduleMsg = {
      role: 'user',
      content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\ncheck releases' }],
      source: { kind: 'schedule' },
    } as unknown as RequestMessage
    const reminderMsg = {
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>\ntime update\n</system-reminder>' }],
      source: { kind: 'runtime-context' },
    } as unknown as RequestMessage
    expect(latestUserRequest([oldUser, oldAssistant, scheduleMsg, reminderMsg])).toBe(scheduleMsg)
    const block = currentRequestBlock([oldUser, oldAssistant, scheduleMsg, reminderMsg])
    expect(block?.type === 'text' ? block.text : '').toContain('[SCHEDULE REMINDER BATCH]')
    expect(block?.type === 'text' ? block.text : '').not.toContain('发版')

    const toolCallAssistant = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('call-1'), name: 'read', arguments: '{}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const toolResult = createToolResultMessage({
      callId: ToolCallId('call-1'),
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    })
    expect(latestUserRequest([oldUser, toolCallAssistant, toolResult, reminderMsg])).toBe(oldUser)
  })

  it('PR #16: compaction (purpose=compaction) forks idle ACP session without 150 KB cold replay, re-injects systemPrompt, validates unseen tail/foreign replies, and falls back safely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-pr16-compact-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const sys = createSystemMessage('SYS_PROMPT_BASE')
    const hugeUser = createUserMessage({ content: [{ type: 'text', text: `HUGE:${'x'.repeat(185_000)}` }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'reply:acp-new-1' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'COMPACTION_INSTRUCTION_PAYLOAD' }] }

    // 1. 纯校验与范围锚点：保留近期尾巴时附带 <dsh-compaction-scope>；存在未见过增量消息或外源回复时必须拒绝分叉回退冷重放
    const scopeBlocks = await buildCompactionDeltaPrompt([sys, hugeUser, a1, compactCmd], {
      supported: false,
      sourceSentCount: 5,
    })
    const scopeText = scopeBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(scopeText).toContain(COMPACTION_SCOPE_OPEN)
    expect(scopeText).toContain(COMPACTION_SCOPE_CLOSE)
    expect(scopeText).toContain('reply:acp-new-1')
    expect(scopeText).toContain('COMPACTION_INSTRUCTION_PAYLOAD')

    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser],
    }
    const rec = {
      sessionId: 'acp-new-1',
      cwd: '/work',
      sentCount: 2,
      sentHash: prefixHash([sys, hugeUser]),
      outputHash: outputHash(a1.content),
      route: routeFingerprint(baseOpts),
      routeBase: routeBaseFingerprint(baseOpts),
      routeSystem: routeSystemFingerprint(baseOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
    }
    expect(evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, hugeUser, a1, compactCmd] }, '/work').ok).toBe(true)
    const unseenUser = createUserMessage({ content: [{ type: 'text', text: 'unseen follow-up' }], source: { kind: 'user' } })
    expect(evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, hugeUser, a1, unseenUser, compactCmd] }, '/work').ok).toBe(false)
    const foreignAssistant = createAssistantMessage({
      content: [{ type: 'text', text: 'from openai' }],
      source: { provider: 'openai', model: 'gpt-5' },
    })
    expect(evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, hugeUser, foreignAssistant, compactCmd] }, '/work').ok).toBe(false)

    // 2. 端到端 Adapter 路径：长历史压缩走 session/fork（mcpServers=[] 且重注 systemPrompt.append）、不删源映射、连续二次压缩与 -32002 平滑回退
    const opts: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      },
    ] as unknown as SessionConfigOption[]

    let seq = 0
    let activeHandlers: AgentLinkHandlers | undefined
    let forkError: unknown
    let supportsFork = true
    const newCalls: string[] = []
    const forkCalls: Array<{ sessionId: string; mcpServers: unknown[]; systemAppend?: string }> = []
    const closedSessions: string[] = []
    const cleanedEphemerals: string[] = []
    const promptsBySession = new Map<string, string[]>()

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => { activeHandlers = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => supportsFork,
      newSession: async () => {
        const sessionId = `acp-new-${++seq}`
        newCalls.push(sessionId)
        return { sessionId, configOptions: opts }
      },
      forkSession: async (p: { sessionId: string; mcpServers: unknown[]; _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }) => {
        forkCalls.push({
          sessionId: p.sessionId,
          mcpServers: p.mcpServers,
          systemAppend: p._meta?.antigravity?.systemPrompt?.append,
        })
        if (forkError) throw forkError
        return { sessionId: `acp-fork-${++seq}`, configOptions: opts }
      },
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: opts }),
      setConfigOption: async () => ({ configOptions: opts }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => { closedSessions.push(sid) },
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        const list = promptsBySession.get(p.sessionId) ?? []
        list.push(text)
        promptsBySession.set(p.sessionId, list)
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${p.sessionId}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return mockLink },
      recycleLink: async () => undefined,
      onEphemeralSessionClosed: (sid) => { cleanedEphemerals.push(sid) },
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (callOpts: GenerateOptions) => {
      let text = ''
      let finishKind = ''
      for await (const chunk of adapter.stream(callOpts)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') text += chunk.block.text
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
      }
      return { text, finishKind }
    }

    const dshSid = 'dsh-long-session' as GenerateOptions['sessionId']
    const turn1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser],
      sessionId: dshSid,
    })
    expect(turn1.finishKind).toBe('stop')
    expect(newCalls).toEqual(['acp-new-1'])

    const comp1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser, a1, compactCmd],
      sessionId: dshSid,
      purpose: 'compaction',
    })
    expect(comp1.finishKind).toBe('stop')
    expect(comp1.text).toBe('reply:acp-fork-2')
    expect(forkCalls).toEqual([{ sessionId: 'acp-new-1', mcpServers: [], systemAppend: 'ONE_SHOT_SYS' }])
    expect(newCalls).toEqual(['acp-new-1'])
    expect((promptsBySession.get('acp-fork-2')?.[0] ?? '').length).toBeLessThan(2_000)
    await new Promise((r) => setTimeout(r, 10))
    expect(closedSessions).toContain('acp-fork-2')
    expect(cleanedEphemerals).toContain('acp-fork-2')
    expect((await store.get('dsh-long-session::chat'))?.sessionId).toBe('acp-new-1')

    const comp2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser, a1, compactCmd],
      sessionId: dshSid,
      purpose: 'compaction',
    })
    expect(comp2.finishKind).toBe('stop')
    expect(newCalls).toEqual(['acp-new-1', 'acp-new-3'])
    expect(forkCalls).toHaveLength(1)

    const checkpoint = {
      ...createUserMessage({ content: [{ type: 'text', text: '<compacted-summary>s</compacted-summary>' }], source: { kind: 'user' } }),
      source: { kind: 'compact-checkpoint' },
    } as unknown as RequestMessage
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'after compact' }], source: { kind: 'user' } })
    const turn2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2],
      sessionId: dshSid,
    })
    expect(turn2.finishKind).toBe('stop')
    expect(newCalls).toEqual(['acp-new-1', 'acp-new-3', 'acp-new-4'])

    const a2 = createAssistantMessage({
      content: [{ type: 'text', text: 'reply:acp-new-4' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    forkError = new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'Resource not found', {
      jsonRpc: { code: -32002, message: 'Session not found' },
    })
    const comp3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2, a2, compactCmd],
      sessionId: dshSid,
      purpose: 'compaction',
    })
    expect(comp3.finishKind).toBe('stop')
    expect(forkCalls).toHaveLength(2)
    expect((await store.get('dsh-long-session::chat'))?.sessionId).toBe('acp-new-4')

    forkError = undefined
    supportsFork = false
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'follow-up' }], source: { kind: 'user' } })
    const turn3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2, a2, u3],
      sessionId: dshSid,
    })
    expect(turn3.finishKind).toBe('stop')
    expect(turn3.text).toBe('reply:acp-new-4')

    await adapter.dispose()
    await store.close()
  })

  it('agy 1.5.28: persists turnMessageIds, forks compaction exactly at cutoff via _meta.jetbrains.air.fork without scope hack, and falls back on -32602', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-1528-fork-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const opts: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ] as unknown as SessionConfigOption[]

    let seq = 0
    let stepNum = 0
    let activeHandlers: AgentLinkHandlers | undefined
    let forkError: unknown
    const forkMetaLog: Array<Record<string, unknown> | undefined> = []
    const promptsBySession = new Map<string, string[]>()

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => { activeHandlers = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => ({ sessionId: `acp-new-${++seq}`, configOptions: opts }),
      forkSession: async (p: { _meta?: Record<string, unknown> }) => {
        forkMetaLog.push(p._meta)
        if (forkError) throw forkError
        return { sessionId: `acp-fork-${++seq}`, configOptions: opts }
      },
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: opts }),
      setConfigOption: async () => ({ configOptions: opts }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        promptsBySession.set(p.sessionId, [...(promptsBySession.get(p.sessionId) ?? []), text])
        stepNum += 2
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `step-${stepNum - 1}`,
            content: { type: 'text', text: `reply-${stepNum - 1}` },
          },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return mockLink },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    const run = async (callOpts: GenerateOptions) => {
      let text = ''
      let finishKind = ''
      for await (const chunk of adapter.stream(callOpts)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') text += chunk.block.text
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
      }
      return { text, finishKind }
    }

    const sid = 'dsh-1528-cutoff' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const r1 = await run({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1] })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: r1.text }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2 tail' }], source: { kind: 'user' } })
    await run({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1, a1, u2] })
    await store.flush()

    // 磁盘持久化应记录 turnMessageIds（两轮均已落盘）
    const persisted = (await readSessionMap(dir))[`${sid}::chat`]
    expect(persisted?.turnMessageIds?.[outputHash(a1.content)]).toBe('step-1')

    // 保留第 2 轮作为尾巴：compaction 仅传入 [u1, a1, compactCmd]，必须带上 _meta.jetbrains.air.fork.messageId='step-1' 且不再附带 <dsh-compaction-scope>
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'COMPACT_NOW' }] }
    const comp = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      purpose: 'compaction',
      messages: [u1, a1, compactCmd],
    })
    expect(comp.finishKind).toBe('stop')
    expect(forkMetaLog[0]).toMatchObject({ jetbrains: { air: { fork: { messageId: 'step-1' } } } })
    const forkPrompt = promptsBySession.get('acp-fork-2')?.[0] ?? ''
    expect(forkPrompt).toContain('COMPACT_NOW')
    expect(forkPrompt).not.toContain(COMPACTION_SCOPE_OPEN)

    // 若上游对过期的 fork point messageId 拒返 -32602，平滑回退冷重放且绝不删源映射
    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return mockLink },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    forkError = new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'fork point message "step-1" is not a message of this agent', {
      jsonRpc: { code: -32602, message: 'fork point message "step-1" is not a message of this agent' },
    })
    let compFallbackKind = ''
    for await (const chunk of adapter2.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      purpose: 'compaction',
      messages: [u1, a1, compactCmd],
    })) {
      if (chunk.type === 'finish') compFallbackKind = chunk.reason.kind
    }
    expect(compFallbackKind).toBe('stop')
    expect((await store.get(`${sid}::chat`))?.sessionId).toBe('acp-new-1')

    await adapter2.dispose()
    await adapter.dispose()
    await store.close()
  })

  it('Issue #19: recovers via reset-fresh and releases registry/link busy state when upstream prompt settles early while a tool call is parked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue19-parked-timeout-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const askTool: ToolSchema = {
      name: 'ask_user_question',
      description: 'Ask user a question',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let newSeq = 0
    const closedSessions: string[] = []
    const promptsBySession = new Map<string, string[]>()
    const mcpConfigs = new Map<string, { url: string; auth: string }>()
    let releaseParkedPrompt!: (res: { stopReason: 'end_turn' }) => void
    const mcpClients: Client[] = []

    const mockOpts: SessionConfigOption[] = [
      { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    ] as unknown as SessionConfigOption[]

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } } },
      setHandlers: (h: AgentLinkHandlers) => { activeHandlers = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      async newSession(params: { mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }> }) {
        newSeq += 1
        const sid = `acp-issue19-${newSeq}`
        const srv = params.mcpServers?.[0]
        const auth = srv?.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value
        if (srv?.url && auth) mcpConfigs.set(sid, { url: srv.url, auth })
        return { sessionId: sid, configOptions: mockOpts }
      },
      async setConfigOption() { return { configOptions: mockOpts } },
      async setMode() { return {} },
      async closeSession(sessionId: string) {
        closedSessions.push(sessionId)
      },
      async cancel() {},
      prompt(params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) {
        const text = params.prompt.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n')
        const list = promptsBySession.get(params.sessionId) ?? []
        list.push(text)
        promptsBySession.set(params.sessionId, list)

        if (params.sessionId === 'acp-issue19-1') {
          const cfg = mcpConfigs.get(params.sessionId)!
          const promise = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
            releaseParkedPrompt = resolve
          })
          // 模拟 agy 收到 prompt 后立即调用 MCP 桥 ask_user_question（随后 hang 住等待用户回答）
          void (async () => {
            try {
              const client = new Client({ name: 'fake-agy', version: '1.5.28' })
              const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
                requestInit: { headers: { authorization: cfg.auth } },
              })
              await client.connect(transport)
              mcpClients.push(client)
              await client.callTool({ name: 'ask_user_question', arguments: { q: '选哪个方案？' } })
            } catch {
              // 忽略取消/关闭导致的连接中断
            }
          })()
          return promise
        }

        // 重建后的新会话 acp-issue19-2 正常完成回复（含续轮复用）
        const reply = list.length === 1 ? '收到方案 B，已按方案 B 完成。' : '已继续处理后续问题。'
        return Promise.resolve().then(() => {
          activeHandlers?.onSessionUpdate?.({
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
          } as never)
          return { stopReason: 'end_turn' as const }
        })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return mockLink },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 10 }),
    })

    try {
      const sid = 'dsh-issue19-conv' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: '请帮我确认方案' }], source: { kind: 'user' } })

      // 1. 第 1 步：模型调用 ask_user_question，adapter 以 tool-calls 挂起等待用户
      let parkedCallId = ''
      let finish1 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [askTool],
        messages: [u1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') parkedCallId = String(chunk.block.id)
        if (chunk.type === 'finish') finish1 = chunk.reason.kind
      }
      expect(finish1).toBe('tool-calls')
      expect(parkedCallId).toMatch(/^dsh-tools-/)
      expect(adapter.isLinkBusy(mockLink)).toBe(true)

      // 2. 模拟用户开会超过 3 分钟：上游 agy 180s MCP 超时并提前以 end_turn 结束 session/prompt
      releaseParkedPrompt({ stopReason: 'end_turn' })
      await new Promise((r) => setTimeout(r, 30))

      // 后台落定后必须立刻回收 TurnRegistry 句柄（isLinkBusy 归零）、静默关闭已分叉旧会话，并保留磁盘 inFlight 标记
      expect(adapter.isLinkBusy(mockLink)).toBe(false)
      expect(closedSessions).toContain('acp-issue19-1')
      const diskAfterEarlySettle = (await readSessionMap(dir))[`${sid}::chat`]
      expect(diskAfterEarlySettle?.inFlight).toBe(true)

      // 3. 用户回来点击回答：DSH 回传 [u1, assistant(tool-call), tool(result)]，不得报 AGY_SESSION_UNRECOVERABLE，应自动 reset-fresh 续跑
      const a1Tool = createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId(parkedCallId), name: 'ask_user_question', arguments: JSON.stringify({ q: '选哪个方案？' }) }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const toolResult = createToolResultMessage({
        callId: ToolCallId(parkedCallId),
        content: [{ type: 'text', text: '用户选择了方案 B' }],
        isError: false,
      })
      let reply2 = ''
      let finish2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [askTool],
        messages: [u1, a1Tool, toolResult],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply2 += chunk.block.text
        if (chunk.type === 'finish') finish2 = chunk.reason.kind
      }
      expect(finish2).toBe('stop')
      expect(reply2).toContain('方案 B')
      expect(newSeq).toBe(2)
      expect(promptsBySession.get('acp-issue19-2')?.[0]).toContain('用户选择了方案 B')
      expect(adapter.isLinkBusy(mockLink)).toBe(false)

      // 4. 后续新消息正常原位复用新会话 acp-issue19-2（不重开会话，也不再卡死）
      const a2 = createAssistantMessage({
        content: [{ type: 'text', text: reply2 }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续下一步' }], source: { kind: 'user' } })
      let reply3 = ''
      let finish3 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [askTool],
        messages: [u1, a1Tool, toolResult, a2, u2],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply3 += chunk.block.text
        if (chunk.type === 'finish') finish3 = chunk.reason.kind
      }
      expect(finish3).toBe('stop')
      expect(reply3).toContain('后续问题')
      expect(newSeq).toBe(2)
      expect(adapter.isLinkBusy(mockLink)).toBe(false)
    } finally {
      for (const client of mcpClients) await client.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it('Batch 1 P1 #1: advance() respects live identity guard and preserves inFlight on failed turns across same-process retry and restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-advance-guard-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const opts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, u2] }
    const dummyLink = { closed: false } as never
    const live = coord.registerNew({
      key: 'p1-1::chat',
      sessionId: 'acp-p1-1',
      link: dummyLink,
      options: opts,
      systemViaMeta: false,
    })
    await coord.markInFlightBeforePrompt(live)

    // 模拟 onTerminate(non-clean) 已 drop(false, { allowFreshRetry: true }) 后，
    // #streamTurnOutcome 紧接着以 promptSettled=false 调 advance(..., 'failed', { allowFreshRetry: false })：
    // advance 首行身份守卫必须直接返回，绝不抹掉磁盘 inFlight 或撤销 allowFreshRetry。
    coord.drop('p1-1::chat', false, { allowFreshRetry: true })
    coord.advance(live, opts, [], false, 'failed', { allowFreshRetry: false })
    await store.flush()
    expect((await readSessionMap(dir))['p1-1::chat']).toMatchObject({ inFlight: true })

    // 同进程重试走 reset-fresh
    expect(await coord.decide({
      key: 'p1-1::chat', options: opts, hasPriorHistory: true, resumeEnabled: true, hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'reset-fresh' })

    // 模拟 clean failed（onTerminate 未 drop，直接由 advance 处理）：同样保留磁盘 inFlight 供跨重启恢复
    const live2 = coord.registerNew({
      key: 'p1-1b::chat',
      sessionId: 'acp-p1-1b',
      link: dummyLink,
      options: opts,
      systemViaMeta: false,
    })
    await coord.markInFlightBeforePrompt(live2)
    coord.advance(live2, opts, [], true, 'failed', { allowFreshRetry: true })
    await store.flush()
    expect(coord.getLive('p1-1b::chat')).toBeUndefined()
    expect((await readSessionMap(dir))['p1-1b::chat']).toMatchObject({ inFlight: true })

    const reloadedStore = createFileSessionStore(dir)
    const reloadedCoord = new SessionCoordinator('/work', reloadedStore)
    try {
      expect(await reloadedCoord.decide({
        key: 'p1-1b::chat', options: opts, hasPriorHistory: true, resumeEnabled: true, hasValidBridgeScope: () => true,
      })).toMatchObject({ kind: 'reset-fresh' })
    } finally {
      await reloadedStore.close()
      await store.close()
    }
  })

  it('Batch 1 P1 #2: early consumer break drops stale live cursor, cleans up ephemeral sessions, and pre-prompt abort never recycles shared link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-early-close-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const optsCfg = configOptionsFor('gemini-4-neon', 'high')

    let activeHandlers: AgentLinkHandlers | undefined
    let seq = 0
    let recycled = 0
    const closedSessions: string[] = []
    const cleanedEphemerals: string[] = []
    const promptsBySession = new Map<string, string[]>()
    const pendingResolvers = new Map<string, (res: { stopReason: 'cancelled' | 'end_turn' }) => void>()

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => { activeHandlers = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async () => ({ sessionId: `acp-ec-${++seq}`, configOptions: optsCfg }),
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: optsCfg }),
      setConfigOption: async () => ({ configOptions: optsCfg }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => { closedSessions.push(sid) },
      cancel: async (sid: string) => {
        pendingResolvers.get(sid)?.({ stopReason: 'cancelled' })
      },
      prompt: (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        promptsBySession.set(p.sessionId, [...(promptsBySession.get(p.sessionId) ?? []), text])
        if (text.includes('HANG_FOR_BREAK') && !text.includes('u3')) {
          queueMicrotask(() => {
            activeHandlers?.onSessionUpdate?.({
              sessionId: p.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
            })
          })
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            pendingResolvers.set(p.sessionId, resolve)
          })
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${p.sessionId}` } },
        })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return mockLink },
      recycleLink: async () => { recycled += 1 },
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      onEphemeralSessionClosed: (sid) => { cleanedEphemerals.push(sid) },
    })

    try {
      // 1. 一次性会话消费者提前 break：必须立即中止、关闭远端会话并触发 onEphemeralSessionClosed
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        purpose: 'session-title',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'HANG_FOR_BREAK title' }], source: { kind: 'user' } })],
      })) {
        if (chunk.type === 'text-delta') break
      }
      await expect.poll(() => cleanedEphemerals).toEqual(['acp-ec-1'])
      expect(closedSessions).toContain('acp-ec-1')

      // 2. 聊天会话复用第 2 轮消费者提前 break：内存旧 live 必须丢弃（磁盘保 inFlight: true），
      // 后续第 3 轮重建新会话而非复用旧游标重复发送 u2，且旧会话取消落定后被关闭。
      const sid = 'chat-ec' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1],
      })) { /* drain */ }
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'ok:acp-ec-2' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'HANG_FOR_BREAK u2' }], source: { kind: 'user' } })
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1, a1, u2],
      })) {
        if (chunk.type === 'text-delta') break
      }
      await store.flush()
      expect((await readSessionMap(dir))['chat-ec::chat']).toMatchObject({ inFlight: true })
      await expect.poll(() => closedSessions).toContain('acp-ec-2')

      const u3 = createUserMessage({ content: [{ type: 'text', text: 'u3' }], source: { kind: 'user' } })
      let fin3 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1, a1, u2, u3],
      })) {
        if (chunk.type === 'finish') fin3 = chunk.reason.kind
      }
      expect(fin3).toBe('stop')
      expect(promptsBySession.has('acp-ec-3')).toBe(true)
      expect(promptsBySession.get('acp-ec-2')).toHaveLength(2)

      // 3. markInFlightBeforePrompt 阶段 signal abort：未发 prompt，绝不回收共享链路
      const ac = new AbortController()
      const origFlush = store.flush.bind(store)
      let triggerAbort = true
      store.flush = async () => {
        if (triggerAbort) {
          triggerAbort = false
          ac.abort(new Error('pre-prompt abort'))
        }
        await origFlush()
      }
      await expect((async () => {
        for await (const _chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: 'pre-prompt-abort' as GenerateOptions['sessionId'],
          messages: [u1],
          signal: ac.signal,
        })) { /* noop */ }
      })()).rejects.toThrow()
      expect(recycled).toBe(0)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('Batch 1 P1 #3: evaluateCompactionForkSource blocks cancelled/stale post-restart compaction & retired-dev unseen tail, and PromptTurn.resume resets lastMessageId', () => {
    const sys = createSystemMessage('SYS')
    const d1 = { role: 'developer', id: 'dev-p1-1', content: [{ type: 'text', text: 'snap-1' }], source: { kind: 'plugin-context' } } as unknown as RequestMessage
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } })
    const a1a = createAssistantMessage({ content: [{ type: 'text', text: 'part1' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const a1b = createAssistantMessage({ content: [{ type: 'text', text: 'part2' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'COMPACT' }] }
    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [sys, d1, u1],
    }
    const mergedHash = outputHash([...a1a.content, ...a1b.content])
    const rec: Parameters<typeof evaluateCompactionForkSource>[0] = {
      sessionId: 'acp-comp-src',
      cwd: '/work',
      sentCount: 6,
      sentHash: prefixHash([sys, d1, u1, a1a, a1b, u1]),
      coreSentCount: 5,
      coreSentHash: corePrefixHash([sys, d1, u1, a1a, a1b, u1]),
      sentDeveloperDigests: developerMessageDigests([sys, d1, u1, a1a, a1b, u1]),
      outputHash: mergedHash,
      route: routeFingerprint(baseOpts),
      routeBase: routeBaseFingerprint(baseOpts),
      routeSystem: routeSystemFingerprint(baseOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      turnMessageIds: { [mergedHash]: 'step-3' },
    }

    // 1. cancelled 源会话必须拒绝分叉
    expect(evaluateCompactionForkSource({ ...rec, cancelled: true }, { ...baseOpts, messages: [sys, d1, u1, a1a, a1b, compactCmd] }, '/work').ok).toBe(false)

    // 2. 重启后二次压缩（含 compact-checkpoint 且未命中旧源会话 turnMessageIds）必须拒绝分叉
    const checkpoint = {
      ...createUserMessage({ content: [{ type: 'text', text: '<summary/>' }], source: { kind: 'user' } }),
      source: { kind: 'compact-checkpoint' },
    } as unknown as RequestMessage
    const aPost = createAssistantMessage({ content: [{ type: 'text', text: 'after-compact' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    expect(evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, checkpoint, u1, aPost, compactCmd] }, '/work').ok).toBe(false)

    // 3. 连续多条 assistant 消息正确合并计算 outputHash 命中 turnMessageIds
    const multiAsst = evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, d1, u1, a1a, a1b, compactCmd] }, '/work')
    expect(multiAsst.ok).toBe(true)
    if (multiAsst.ok) expect(multiAsst.source.forkMessageId).toBe('step-3')

    // 4. developer 退休导致总长变短并夹带未见消息时不得绕过校验
    const devRec: Parameters<typeof evaluateCompactionForkSource>[0] = {
      ...rec,
      sentCount: 3,
      sentHash: prefixHash([sys, d1, u1]),
      coreSentCount: 2,
      coreSentHash: corePrefixHash([sys, d1, u1]),
      sentDeveloperDigests: developerMessageDigests([sys, d1, u1]),
      outputHash: outputHash(a1a.content),
      turnMessageIds: undefined,
    }
    const unseen = createUserMessage({ content: [{ type: 'text', text: 'unseen' }], source: { kind: 'user' } })
    expect(evaluateCompactionForkSource(devRec, { ...baseOpts, messages: [sys, u1, unseen, compactCmd] }, '/work').ok).toBe(false)

    // 5. PromptTurn.resume() 重置 lastMessageId，避免 Step 2 错绑 Step 1 的 messageId
    const turn = new PromptTurn('sid-msgid', {
      link: {} as AgentLink,
      bridge: { hasPending: () => false } as never,
      bridgeOwner: 'sid-msgid',
      promptTimeoutMs: 10_000,
      parkSettleMs: 5,
      onTerminate: () => undefined,
    })
    turn.handleSessionUpdate({
      sessionId: 'sid-msgid',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text: 'step1' } },
    } as never)
    expect(turn.lastMessageId).toBe('step-1')
    turn.resume()
    expect(turn.lastMessageId).toBeUndefined()
  })

  it('Batch 1 P1 #4 & #5: ContinuationState ignores empty id and handles interleaved host notices between parallel tool results, and reuse with tools=[] clears bridge tools', async () => {
    // 1. 无 id 的历史 RequestUserInput 不得把 "" 写入 #knownIds
    const rawUser: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'raw input' }] }
    const rawHostNotice: RequestMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'host notice without id' }],
      source: { kind: 'time-context' } as never,
    }
    const baseNoId: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [rawUser],
    }
    const contNoId = new ContinuationState(baseNoId)
    expect(contNoId.isHostContext(rawHostNotice)).toBe(true)

    // 2. 并行工具结果间穿插宿主通知时，extractTrailingToolBatch + accepts 完整接续且透传穿插宿主消息
    const c1 = ToolCallId('call-par-1')
    const c2 = ToolCallId('call-par-2')
    contNoId.emitted({ type: 'tool-call', id: c1, name: 'read', arguments: '{}' })
    contNoId.emitted({ type: 'tool-call', id: c2, name: 'grep', arguments: '{}' })
    const aPar = createAssistantMessage({
      content: [
        { type: 'tool-call', id: c1, name: 'read', arguments: '{}' },
        { type: 'tool-call', id: c2, name: 'grep', arguments: '{}' },
      ],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({ callId: c1, content: [{ type: 'text', text: 'r1' }], isError: false })
    const tr2 = createToolResultMessage({ callId: c2, content: [{ type: 'text', text: 'r2' }], isError: false })
    const interHost = createUserMessage({
      content: [{ type: 'text', text: 'subagent done mid-batch' }],
      source: { kind: 'subagent-settled' } as never,
    })
    const parOpts: GenerateOptions = {
      ...baseNoId,
      messages: [rawUser, aPar, tr1, interHost, tr2, rawHostNotice],
    }
    const batch = contNoId.extractTrailingToolBatch(parOpts.messages)
    expect(batch.toolResults).toEqual([tr1, tr2])
    expect(contNoId.accepts(parOpts, batch.toolResults.length)).toBe(true)
    expect(contNoId.collectMidTurnHostMessages(parOpts, batch.toolResults.length)).toEqual([interHost, rawHostNotice])

    // 3. P1 #5: reuse 路径传 tools: [] 时必须清空 MCP 桥旧工具目录，禁工具回合拒放行且不 park 上一轮工具
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-reuse-empty-tools-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const bashTool: ToolSchema = {
      name: 'bash',
      description: 'Run shell',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    }
    let activeHandlers: AgentLinkHandlers | undefined
    let mcpClient: Client | undefined
    let turn2PermOutcome: unknown
    let turn2CallResult: unknown
    let promptCount = 0
    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } } },
      setHandlers: (h: AgentLinkHandlers) => { activeHandlers = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
        const srv = p.mcpServers[0]!
        if ('type' in srv && srv.type === 'http') {
          mcpClient = new Client({ name: 'p1-5-client', version: '1' })
          await mcpClient.connect(new StreamableHTTPClientTransport(new URL(srv.url), {
            requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
          }))
        }
        return { sessionId: 'acp-p1-5', configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string }) => {
        promptCount += 1
        if (promptCount === 2) {
          turn2PermOutcome = activeHandlers?.onRequestPermission?.({
            sessionId: p.sessionId,
            toolCall: { toolCallId: 'tc-rogue', name: 'mcp_dsh-tools_bash', rawInput: { cmd: 'id' } },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          } as never)
          turn2CallResult = await mcpClient!.callTool({ name: 'bash', arguments: { cmd: 'id' } })
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${promptCount}` } },
        })
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return mockLink },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    try {
      const sid = 'p1-5-chat' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, tools: [bashTool], messages: [u1],
      })) { /* drain */ }

      const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'reply-1' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 't2 no tools' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, tools: [], messages: [u1, a1, u2],
      })) { /* drain */ }

      expect(turn2PermOutcome).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
      expect(turn2CallResult).toMatchObject({ isError: true })
    } finally {
      await mcpClient?.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it('Batch 2 P2 #2, #3, #4: resume -32002 self-heals on retry, budget preserves agent-only history, incrementalMessages orders schedule/im/webhook, !resumeEnabled allows foreign switchback, and PromptTurn.resume catches empty Step 2', async () => {
    // 1. P2 #3: 无直接用户请求（仅 subagent/host 消息）超预算时绝不清空整段对话
    const sys = createSystemMessage('SYS')
    const sub1 = createUserMessage({ content: [{ type: 'text', text: 'A'.repeat(200) }], source: { kind: 'agent-message' } as never })
    const asst1 = createAssistantMessage({ content: [{ type: 'text', text: 'working' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr1 = createToolResultMessage({ callId: ToolCallId('c-b2'), content: [{ type: 'text', text: 'tool-out' }], isError: false })
    const fitted = fitMessagesToBudget([sys, sub1, asst1, tr1], 0, 260)
    expect(fitted.messages.some((m) => m.role === 'assistant')).toBe(true)
    expect(fitted.messages.some((m) => m.role === 'tool')).toBe(true)

    // 2. P2 #3: incrementalMessages 将 schedule/im/webhook 请求排在宿主通知之后
    const sched = createUserMessage({ content: [{ type: 'text', text: 'scheduled task' }], source: { kind: 'schedule' } as never })
    const notice = createUserMessage({ content: [{ type: 'text', text: 'time tick' }], source: { kind: 'time-context' } as never })
    const inc = incrementalMessages([sys, sched, notice], 1)
    expect(inc[inc.length - 1]).toBe(sched)

    // 3. P2 #4: TurnRegistry 宽限超时强回收期间不被 settled 提前抢跑，且 dispose 解除挂起等待
    const dir = mkdtempSync(join(tmpdir(), 'agy-b2-p2-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)

    // 4. P2 #4: PromptTurn.resume() 重置 #hasOutput，Step 2 空回复正确报 AGY_EMPTY_RESPONSE
    let promptResolver!: (res: { stopReason: 'end_turn' }) => void
    const turn = new PromptTurn('sid-empty-step2', {
      link: {
        prompt: () => new Promise<{ stopReason: 'end_turn' }>((r) => { promptResolver = r }),
        cancel: async () => undefined,
      } as unknown as AgentLink,
      bridge: { hasPending: () => true, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-empty-step2',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'go' }])
    turn.handleParkedCall({ callId: 'c1', name: 'read', arguments: '{}' })
    const step1Chunks: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step1Chunks.push(chunk)
    }
    expect(step1Chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    turn.resume()
    promptResolver({ stopReason: 'end_turn' })
    const step2Chunks: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step2Chunks.push(chunk)
    }
    expect(step2Chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'AGY_EMPTY_RESPONSE' } },
    })

    // 5. P2 #2: session/resume 遇 -32002 登记 allowFreshRetry，下一轮重试平滑 reset-fresh；
    //    且 openNew 瞬态失败后保留重试令牌
    let resumeCalls = 0
    let newCalls = 0
    let failFirstNew = true
    const mockOpts = configOptionsFor('gemini-4-neon', 'high')
    let activeHandlers: AgentLinkHandlers | undefined
    const link = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => { activeHandlers = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      resumeSession: async () => {
        resumeCalls += 1
        throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'not found', { jsonRpc: { code: -32002, message: 'not found' } })
      },
      newSession: async () => {
        newCalls += 1
        if (failFirstNew) {
          failFirstNew = false
          throw new Error('transient spawn failure')
        }
        return { sessionId: `acp-b2-new-${newCalls}`, configOptions: mockOpts }
      },
      setConfigOption: async () => ({ configOptions: mockOpts }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string }) => {
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healed' } },
        })
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'a1' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'u2' }], source: { kind: 'user' } })
    const seedOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'resume-32002' as GenerateOptions['sessionId'],
      messages: [u1],
    }
    store.set('resume-32002::chat', {
      sessionId: 'stale-remote-sid',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash(a1.content),
      route: routeFingerprint(seedOpts),
      routeBase: routeBaseFingerprint(seedOpts),
      routeSystem: routeSystemFingerprint(seedOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    })
    await store.flush()
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore({ cacheDir: dir }),
      sessionStore: store,
      getLink: async (h) => { activeHandlers = h; return link },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    const nextOpts: GenerateOptions = { ...seedOpts, messages: [u1, a1, u2] }
    try {
      // 第 1 次：resume 命中 -32002 报错并留下 allowFreshRetry
      await expect((async () => { for await (const _ of adapter.stream(nextOpts)) { /* noop */ } })())
        .rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
      expect(resumeCalls).toBe(1)
      // 第 2 次：openNew 瞬态失败，仍须保留 allowFreshRetry
      await expect((async () => { for await (const _ of adapter.stream(nextOpts)) { /* noop */ } })())
        .rejects.toThrow('transient spawn failure')
      expect(newCalls).toBe(1)
      // 第 3 次：成功重建新会话并完成回复
      let fin = ''
      for await (const c of adapter.stream(nextOpts)) if (c.type === 'finish') fin = c.reason.kind
      expect(fin).toBe('stop')
      expect(newCalls).toBe(2)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('Batch 2 P2 #13 & #14: CatalogStore prunes thoughtLevels on force refresh, does not downgrade force=true into force=false, and clearCliModels triggers re-union with disk cache', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-b2-catalog-'))
    dirs.push(cacheDir)
    const calls: boolean[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })
    let cliRows = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'high'] },
    ]
    const catalog = new CatalogStore({
      cacheDir,
      loadCliModels: async (force) => {
        calls.push(force === true)
        if (calls.length === 1) await firstGate
        return cliRows
      },
    })
    // 预置两个模型（其中 retired-model 曾记录 thoughtLevel 和 contextWindow）
    catalog.observeConfigOptions([
      {
        id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'retired-model',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'retired-model', name: 'Retired Model' },
        ],
      },
      {
        id: 'thought_level', category: 'thought_level', name: 'Thought', type: 'select', currentValue: 'high',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      },
    ] as never, { authoritative: true, modelId: 'retired-model' })
    catalog.noteContextWindow('retired-model', 200_000)
    await catalog.flush()

    // P2 #14: 并发 force=false 在途时调用 refreshCliModels(true) 不得降级并入 force=false
    const nonForced = catalog.refreshCliModels(false)
    const forced = catalog.refreshCliModels(true)
    releaseFirst()
    await Promise.all([nonForced, forced])
    expect(calls).toEqual([false, true])
    await catalog.flush()

    // P2 #13: 重载 catalog.json 时 retired-model 的 thoughtLevel 已被同步清除，不会误判 shrinkDetected
    const reloaded = new CatalogStore({
      cacheDir,
      loadCliModels: async () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'high'] },
        { id: 'new-account-model', name: 'New Account Model', tiers: ['high'] },
      ],
    })
    const initial = await reloaded.listAllModels('antigravity-acp')
    expect(reloaded.shrinkDetected).toBe(false)
    expect(initial.map((m) => m.id)).toEqual(['gemini-4-neon'])

    // P2 #14: clearCliModels() 后即使有磁盘缓存，下次 listAllModels() 仍主动拉取新账号 CLI 模型并集
    reloaded.clearCliModels()
    const afterClear = await reloaded.listAllModels('antigravity-acp')
    expect(afterClear.map((m) => m.id)).toEqual(['gemini-4-neon', 'new-account-model'])
  })

  it('Issue #21: fails PromptTurn with canonical QUOTA code on Individual quota reached banner and treats source.kind=goal as direct user request', async () => {
    // 1. PromptTurn 收到 agy acp 的 \n⚠ Individual quota reached...\n + end_turn 必须输出 finish.reason.kind=error & code=QUOTA
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const terminations: Array<{ reason: string; clean?: boolean }> = []
    const turn = new PromptTurn('sid-quota-goal', {
      link: {
        prompt: () => new Promise<{ stopReason: 'end_turn' }>((r) => { resolvePrompt = r }),
        cancel: async () => undefined,
      } as unknown as AgentLink,
      bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-quota-goal',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: (reason, info) => terminations.push({ reason, clean: info?.clean }),
    })
    turn.startPrompt([{ type: 'text', text: 'continue goal round' }])
    turn.handleSessionUpdate({
      sessionId: 'sid-quota-goal',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 37m.\n',
        },
      },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })

    const chunks: StreamChunk[] = []
    for (;;) {
      const c = await turn.nextChunk()
      if (!c) break
      chunks.push(c)
    }
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'QUOTA',
        },
      },
    })
    expect(terminations).toHaveLength(1)
    expect(terminations[0]?.clean).toBe(true)

    // 2. source.kind === 'goal' 在 latestUserRequest、incrementalMessages、fitMessagesToBudget 与 ContinuationState 中均视为直接请求
    const sys = createSystemMessage('SYS')
    const goalReq = createUserMessage({
      content: [{ type: 'text', text: 'Goal round 2: finish remaining steps' }],
      source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 } as never,
    })
    const notice = createUserMessage({
      content: [{ type: 'text', text: 'time context reminder' }],
      source: { kind: 'time-context' } as never,
    })
    expect(latestUserRequest([sys, goalReq, notice])).toBe(goalReq)

    const inc = incrementalMessages([sys, goalReq, notice], 1)
    expect(inc[inc.length - 1]).toBe(goalReq)

    const longHist = createUserMessage({ content: [{ type: 'text', text: 'X'.repeat(400) }], source: { kind: 'user' } })
    const asst = createAssistantMessage({
      content: [{ type: 'text', text: 'previous reply' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' },
    })
    const fitted = fitMessagesToBudget([sys, longHist, asst, goalReq], 0, 220)
    expect(fitted.messages.at(-1)).toBe(goalReq)

    const cont = new ContinuationState({
      provider: 'antigravity-acp',
      model: 'gemini-4-hydrogen',
      messages: [sys, longHist],
    })
    cont.emitted({ type: 'text', text: 'previous reply' })
    expect(cont.isHostContext(goalReq)).toBe(false)
    expect(cont.isHostContext(notice)).toBe(true)
    expect(cont.trimTrailingHostContext([sys, longHist, asst, goalReq]).at(-1)).toBe(goalReq)
  })

  it('Issue #23: persists resetPending placeholder across all reset-fresh / -32002 paths so process restarts after transient openNew failures self-heal instead of deadlocking', async () => {
    const defaultConfigOptions = [
      { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Effort', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    ]
    const makeNotFoundError = () => new AgentLinkError(
      AGY_LINK_ERROR.AGENT_REFUSED,
      'ACP 请求被拒绝: Resource not found',
      { jsonRpc: { code: -32002, message: 'Resource not found' } },
    )
    // 1. 磁盘 reset-fresh（前缀变化）→ openNew 瞬态认证失败 → 彻底模拟进程重启（全新 store + adapter）→ 下一轮安全 reset-fresh 自愈
    {
      const dir = mkdtempSync(join(tmpdir(), 'agy-issue23-disk-'))
      dirs.push(dir)
      const sid = 'sess-issue23-disk' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'orig prompt' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'orig reply' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const u1Edited = createUserMessage({ content: [{ type: 'text', text: 'edited prompt (prefix changed)' }], source: { kind: 'user' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'follow up after restart' }], source: { kind: 'user' } })
      const seedOpts: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        messages: [u1],
      }
      const store1 = createFileSessionStore(dir)
      store1.set(`${String(sid)}::chat`, {
        sessionId: 'acp-old-disk',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        route: routeFingerprint(seedOpts),
        routeBase: routeBaseFingerprint(seedOpts),
        routeSystem: routeSystemFingerprint(seedOpts),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        updatedAt: Date.now(),
      })
      await store1.flush()

      let failNew = true
      let activeHandlers: AgentLinkHandlers | undefined
      let newCount = 0
      const makeLink = (): AgentLink => ({
        closed: false,
        capabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
        async newSession() {
          newCount += 1
          if (failNew) throw new Error('ACP 请求被拒绝 (session/new): Authentication required')
          return { sessionId: `acp-healed-${newCount}`, configOptions: defaultConfigOptions }
        },
        async resumeSession() { throw new Error('should not resume resetPending entry') },
        async setConfigOption() { return {} },
        async prompt({ sessionId: s }: { sessionId: string }) {
          activeHandlers?.onSessionUpdate?.({
            sessionId: s,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healed-ok' } },
          } as never)
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
        async closeSession() {},
        async dispose() {},
      }) as unknown as AgentLink

      const nextOpts: GenerateOptions = { ...seedOpts, messages: [u1Edited, a1, u2] }
      const adapter1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store1,
        getLink: async (h) => { activeHandlers = h; return makeLink() },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        await expect((async () => { for await (const _ of adapter1.stream(nextOpts)) { /* noop */ } })())
          .rejects.toThrow(/Authentication required/)
        // 磁盘映射不得被删空，必须带有 resetPending: true
        const onDisk = (await readSessionMap(dir))[`${String(sid)}::chat`]
        expect(onDisk).toMatchObject({ sessionId: 'acp-old-disk', resetPending: true })
        // 压缩分叉必须跳过 resetPending 源会话
        expect(evaluateCompactionForkSource(onDisk!, nextOpts, '/work').ok).toBe(false)
      } finally {
        await adapter1.dispose()
        await store1.close()
      }

      // 模拟进程完全重启：全新 store 从磁盘加载，内存 #recoverableFreshResets 全空
      failNew = false
      const store2 = createFileSessionStore(dir)
      const adapter2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store2,
        getLink: async (h) => { activeHandlers = h; return makeLink() },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let finishKind = ''
        let text = ''
        for await (const chunk of adapter2.stream(nextOpts)) {
          if (chunk.type === 'text-delta') text += chunk.text
          if (chunk.type === 'finish') finishKind = chunk.reason.kind
        }
        expect(finishKind).toBe('stop')
        expect(text).toBe('healed-ok')
        await store2.flush()
        // 新会话成功完成后，磁盘条目已覆写为新 sessionId 且清除 resetPending
        const healedDisk = (await readSessionMap(dir))[`${String(sid)}::chat`]
        expect(healedDisk?.sessionId).toBe('acp-healed-2')
        expect(healedDisk?.resetPending).toBeUndefined()
      } finally {
        await adapter2.dispose()
        await store2.close()
      }
    }

    // 2. 覆盖其余 7 处路径：live(accountRevision / first-tools) + resume(-32002) + setConfigOption(-32002) + prompt(-32002) + buildFullPrompt 失败
    {
      const dir = mkdtempSync(join(tmpdir(), 'agy-issue23-all-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'hello' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })
      const baseOpts: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('low'),
        messages: [u1],
      }
      const makeEntry = (id: string) => ({
        sessionId: id,
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        route: routeFingerprint(baseOpts),
        routeBase: routeBaseFingerprint(baseOpts),
        routeSystem: routeSystemFingerprint(baseOpts),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        accountId: 'acc-1',
        updatedAt: Date.now(),
      })

      // 2a. live 账号重登 (L477) & 首次启用工具 (L490) 均保留 resetPending 占位
      const coord = new SessionCoordinator('/work', store)
      for (const [k, mode] of [['relogin::chat', 'relogin'], ['tools::chat', 'tools']] as const) {
        const entry = makeEntry(`acp-${mode}`)
        store.set(k, entry)
        await store.flush()
        coord.registerResumed({
          key: k,
          entry,
          link: { closed: false } as AgentLink,
          usesTools: false,
          accountRevision: 1,
        })
        const decision = await coord.decide({
          key: k,
          options: {
            ...baseOpts,
            messages: [u1, a1, u2],
            ...(mode === 'tools' ? { tools: [{ name: 't1', description: 'd', parameters: { type: 'object', properties: {} } }] } : {}),
          },
          hasPriorHistory: true,
          resumeEnabled: true,
          hasValidBridgeScope: () => true,
          currentAccountId: 'acc-1',
          currentAccountRevision: mode === 'relogin' ? 2 : 1,
        })
        expect(decision.kind).toBe('reset-fresh')
        expect((await readSessionMap(dir))[k]).toMatchObject({ sessionId: `acp-${mode}`, resetPending: true })
      }

      // 2b. session/resume 命中 -32002 → 抛错同时写盘 resetPending: true，跨重启新 adapter 自动 reset-fresh
      const sidResume = 'sess-issue23-resume' as GenerateOptions['sessionId']
      store.set(`${String(sidResume)}::chat`, makeEntry('acp-gone-resume'))
      await store.flush()
      let activeHandlers: AgentLinkHandlers | undefined
      let newCalls = 0
      const mkResumeLink = (): AgentLink => ({
        closed: false,
        capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        async newSession() { newCalls += 1; return { sessionId: `acp-reborn-${newCalls}`, configOptions: defaultConfigOptions } },
        async resumeSession() { throw makeNotFoundError() },
        async setConfigOption() { return {} },
        async prompt({ sessionId: s }: { sessionId: string }) {
          activeHandlers?.onSessionUpdate?.({
            sessionId: s,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reborn' } },
          } as never)
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
        async closeSession() {},
        async dispose() {},
      }) as unknown as AgentLink
      const resumeOpts: GenerateOptions = { ...baseOpts, sessionId: sidResume, messages: [u1, a1, u2] }
      const aResume1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store,
        getLink: async (h) => { activeHandlers = h; return mkResumeLink() },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      await expect((async () => { for await (const _ of aResume1.stream(resumeOpts)) { /* noop */ } })())
        .rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
      expect((await readSessionMap(dir))[`${String(sidResume)}::chat`]).toMatchObject({
        sessionId: 'acp-gone-resume',
        resetPending: true,
      })
      await aResume1.dispose()
      await store.close()

      // 重启后直接自愈
      const storeRestart = createFileSessionStore(dir)
      const aResume2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: storeRestart,
        getLink: async (h) => { activeHandlers = h; return mkResumeLink() },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let text = ''
        for await (const c of aResume2.stream(resumeOpts)) if (c.type === 'text-delta') text += c.text
        expect(text).toBe('reborn')
        expect(newCalls).toBe(1)
      } finally {
        await aResume2.dispose()
        await storeRestart.close()
      }

      // 2c. 复用会话 set_config_option 命中 -32002 且紧接着 openNew 失败 → 磁盘保留 resetPending: true，重启后自愈
      const dirCfg = mkdtempSync(join(tmpdir(), 'agy-issue23-cfg-'))
      dirs.push(dirCfg)
      const storeCfg1 = createFileSessionStore(dirCfg)
      const sidCfg = 'sess-issue23-cfg' as GenerateOptions['sessionId']
      let cfgNewCalls = 0
      let failCfgNew = false
      let failSetCfgNotFound = false
      let cfgHandlers: AgentLinkHandlers | undefined
      const cfgLink = {
        closed: false,
        capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        async newSession() {
          cfgNewCalls += 1
          if (failCfgNew) throw new Error('transient newSession failure')
          return {
            sessionId: `acp-cfg-${cfgNewCalls}`,
            configOptions: [
              { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] },
              { id: 'thought_level', category: 'thought_level', name: 'Effort', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
            ],
          }
        },
        async resumeSession() { throw new Error('should not resume resetPending entry') },
        async setConfigOption() {
          if (failSetCfgNotFound) throw makeNotFoundError()
          return {}
        },
        async prompt({ sessionId: s }: { sessionId: string }) {
          cfgHandlers?.onSessionUpdate?.({
            sessionId: s,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok-${s}` } },
          } as never)
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
        async closeSession() {},
        async dispose() {},
      } as unknown as AgentLink
      const aCfg1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirCfg }),
        sessionStore: storeCfg1,
        getLink: async (h) => { cfgHandlers = h; return cfgLink },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      const rCfg1Blocks: ContentBlock[] = []
      for await (const c of aCfg1.stream({ ...baseOpts, sessionId: sidCfg, messages: [u1] })) {
        if (c.type === 'block-end') rCfg1Blocks.push(c.block)
      }
      const aCfg1Msg = createAssistantMessage({ content: rCfg1Blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      // 切档位触发 set_config_option 报 -32002，紧接着 openNew 瞬态失败
      failSetCfgNotFound = true
      failCfgNew = true
      const cfgTurn2Opts: GenerateOptions = {
        ...baseOpts,
        sessionId: sidCfg,
        reasoningEffort: ReasoningEffortId('high'),
        messages: [u1, aCfg1Msg, u2],
      }
      await expect((async () => { for await (const _ of aCfg1.stream(cfgTurn2Opts)) { /* noop */ } })())
        .rejects.toThrow('transient newSession failure')
      expect((await readSessionMap(dirCfg))[`${String(sidCfg)}::chat`]).toMatchObject({
        sessionId: 'acp-cfg-1',
        resetPending: true,
      })
      await aCfg1.dispose()
      await storeCfg1.close()

      // 重启后恢复
      failSetCfgNotFound = false
      failCfgNew = false
      const storeCfg2 = createFileSessionStore(dirCfg)
      const aCfg2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirCfg }),
        sessionStore: storeCfg2,
        getLink: async (h) => { cfgHandlers = h; return cfgLink },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let text = ''
        for await (const c of aCfg2.stream(cfgTurn2Opts)) if (c.type === 'text-delta') text += c.text
        expect(text).toBe('ok-acp-cfg-3')
      } finally {
        await aCfg2.dispose()
        await storeCfg2.close()
      }

      // 2d. 运行期 prompt 报 -32002（onTerminate resourceNotFound=true）→ 磁盘保留 resetPending: true，重启后自愈
      const dirRun = mkdtempSync(join(tmpdir(), 'agy-issue23-run-'))
      dirs.push(dirRun)
      const storeRun1 = createFileSessionStore(dirRun)
      const sidRun = 'sess-issue23-run' as GenerateOptions['sessionId']
      let runNewCalls = 0
      let failPromptNotFound = false
      let runHandlers: AgentLinkHandlers | undefined
      const runLink = {
        closed: false,
        capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        async newSession() { runNewCalls += 1; return { sessionId: `acp-run-${runNewCalls}`, configOptions: defaultConfigOptions } },
        async resumeSession() { throw new Error('should not resume resetPending entry') },
        async setConfigOption() { return {} },
        async prompt({ sessionId: s }: { sessionId: string }) {
          if (failPromptNotFound) throw makeNotFoundError()
          runHandlers?.onSessionUpdate?.({
            sessionId: s,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `run-${s}` } },
          } as never)
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
        async closeSession() {},
        async dispose() {},
      } as unknown as AgentLink
      const aRun1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirRun }),
        sessionStore: storeRun1,
        getLink: async (h) => { runHandlers = h; return runLink },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      const rRun1Blocks: ContentBlock[] = []
      for await (const c of aRun1.stream({ ...baseOpts, sessionId: sidRun, messages: [u1] })) {
        if (c.type === 'block-end') rRun1Blocks.push(c.block)
      }
      const aRun1Msg = createAssistantMessage({ content: rRun1Blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      failPromptNotFound = true
      const runTurn2Opts: GenerateOptions = { ...baseOpts, sessionId: sidRun, messages: [u1, aRun1Msg, u2] }
      let errFinish = ''
      for await (const c of aRun1.stream(runTurn2Opts)) {
        if (c.type === 'finish') errFinish = c.reason.kind
      }
      expect(errFinish).toBe('error')
      await storeRun1.flush()
      expect((await readSessionMap(dirRun))[`${String(sidRun)}::chat`]).toMatchObject({
        sessionId: 'acp-run-1',
        resetPending: true,
      })
      await aRun1.dispose()
      await storeRun1.close()

      failPromptNotFound = false
      const storeRun2 = createFileSessionStore(dirRun)
      const aRun2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirRun }),
        sessionStore: storeRun2,
        getLink: async (h) => { runHandlers = h; return runLink },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let text = ''
        for await (const c of aRun2.stream(runTurn2Opts)) if (c.type === 'text-delta') text += c.text
        expect(text).toBe('run-acp-run-2')
      } finally {
        await aRun2.dispose()
        await storeRun2.close()
      }
    }
  })

  it('tolerates DSH tool-result-pruner and image/offload across ContinuationState, live reuse, persisted resume, and mid-turn compaction fork without cold replay while rejecting tampering', async () => {
    const sys = createSystemMessage('SYS_PRUNE')
    const imgBlock = {
      type: 'image' as const,
      attachmentId: 'att-img-1',
      mediaType: 'image/png',
    } as unknown as ContentBlock
    const offloadedImgBlock = {
      ...imgBlock,
      offloaded: true,
    } as unknown as ContentBlock
    const u1 = createUserMessage({
      content: [{ type: 'text', text: 'inspect files' }, imgBlock],
      source: { kind: 'user' },
    })
    const u1Offloaded = { ...u1, content: [{ type: 'text', text: 'inspect files' }, offloadedImgBlock] } as unknown as RequestMessage
    const u1Tampered = { ...u1, content: [{ type: 'text', text: 'tampered text' }, offloadedImgBlock] } as unknown as RequestMessage

    const c1 = ToolCallId('call-prune-1')
    const c2 = ToolCallId('call-prune-2')
    const a1 = createAssistantMessage({
      content: [{ type: 'tool-call', id: c1, name: 'read', arguments: '{"path":"a.ts"}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    // 原文本自身就包含标记字面量，验证多次出现标记时也能精准匹配真实头尾前后缀
    const origToolText = `HEAD_ALPHA_${DSH_TOOL_RESULT_PRUNE_MARKER}_${'M'.repeat(12_000)}_TAIL_OMEGA`
    const tr1 = createToolResultMessage({
      callId: c1,
      content: [{ type: 'text', text: origToolText }, imgBlock],
      isError: false,
    })
    const tr1Pruned = {
      ...tr1,
      content: [
        { type: 'text', text: `HEAD_ALPHA_${DSH_TOOL_RESULT_PRUNE_MARKER}_${'M'.repeat(40)}${DSH_TOOL_RESULT_PRUNE_MARKER}${'M'.repeat(40)}_TAIL_OMEGA` },
        offloadedImgBlock,
      ],
    } as unknown as RequestMessage
    const tr1TamperedWithMarker = {
      ...tr1,
      content: [
        { type: 'text', text: `HEAD_ALPHA_${DSH_TOOL_RESULT_PRUNE_MARKER}FORGED_TAIL` },
        imgBlock,
      ],
    } as unknown as RequestMessage
    const tr1TamperedPlain = {
      ...tr1,
      content: [{ type: 'text', text: 'completely replaced content' }, imgBlock],
    } as unknown as RequestMessage
    const tr1FlipError = {
      ...tr1Pruned,
      isError: true,
    } as unknown as RequestMessage

    // 1. historyMessageMatches 精确验证
    expect(historyMessageMatches(tr1, tr1Pruned)).toBe(true)
    expect(historyMessageMatches(u1, u1Offloaded)).toBe(true)
    expect(historyMessageMatches(u1Offloaded, u1)).toBe(false)
    expect(historyMessageMatches(u1, u1Tampered)).toBe(false)
    expect(historyMessageMatches(tr1, tr1TamperedWithMarker)).toBe(false)
    expect(historyMessageMatches(tr1, tr1TamperedPlain)).toBe(false)
    expect(historyMessageMatches(tr1, tr1FlipError)).toBe(false)

    // 2. ContinuationState 步间工具续轮容忍 prune + image/offload，仍严格拒绝篡改
    const step1Opts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [sys, u1, a1, tr1],
    }
    const cont = new ContinuationState(step1Opts)
    const call2Block: ToolCallBlock = { type: 'tool-call', id: c2, name: 'grep', arguments: '{}' }
    cont.emitted(call2Block)
    const a2 = createAssistantMessage({
      content: [call2Block],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr2 = createToolResultMessage({ callId: c2, content: [{ type: 'text', text: 'grep ok' }], isError: false })
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2, tr2] }, 1)).toBe(true)
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1, a1, tr1TamperedWithMarker, a2, tr2] }, 1)).toBe(false)
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1, a1, tr1TamperedPlain, a2, tr2] }, 1)).toBe(false)
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1Tampered, a1, tr1Pruned, a2, tr2] }, 1)).toBe(false)

    // 3. 跨轮复用（内存 sentMessages）与跨进程 resume（持久化 coreSkeletonHash）容忍 prune + image/offload，拒绝普通篡改
    const a2Final = createAssistantMessage({
      content: [{ type: 'text', text: 'done turn 1' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'next turn' }], source: { kind: 'user' } })
    const sentBeforePrune = [sys, u1, a1, tr1]
    const liveRec = {
      sessionId: 'acp-prune-live',
      cwd: '/work',
      sentCount: sentBeforePrune.length,
      sentHash: prefixHash(sentBeforePrune),
      coreSentCount: coreMessages(sentBeforePrune).length,
      coreSentHash: corePrefixHash(sentBeforePrune),
      coreSkeletonHash: coreSkeletonPrefixHash(sentBeforePrune),
      sentDeveloperDigests: developerMessageDigests(sentBeforePrune),
      sentMessages: sentBeforePrune,
      outputHash: outputHash(a2Final.content),
      route: routeFingerprint(step1Opts),
      routeBase: routeBaseFingerprint(step1Opts),
      routeSystem: routeSystemFingerprint(step1Opts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
    }
    expect(evaluateRecordContinuity(liveRec, { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2Final, u2] }, '/work').ok).toBe(true)
    expect(evaluateRecordContinuity(liveRec, { ...step1Opts, messages: [sys, u1, a1, tr1TamperedWithMarker, a2Final, u2] }, '/work').ok).toBe(false)

    const dir = mkdtempSync(join(tmpdir(), 'agy-prune-resume-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const { sentMessages: _dropMem, ...diskBase } = liveRec
    store.set('dsh-prune::chat', { ...diskBase, updatedAt: Date.now() })
    await store.flush()
    const reloaded = (await readSessionMap(dir))['dsh-prune::chat']!
    expect(reloaded.coreSkeletonHash).toBe(liveRec.coreSkeletonHash)
    expect(evaluateRecordContinuity(reloaded, { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2Final, u2] }, '/work').ok).toBe(true)
    // 无 prune 标记且无 image offload 的纯篡改在跨进程重启后仍被严格拒绝
    expect(evaluateRecordContinuity(reloaded, { ...step1Opts, messages: [sys, u1, a1, tr1TamperedPlain, a2Final, u2] }, '/work').ok).toBe(false)
    await store.close()

    // 4. evaluateCompactionForkSource：截断点落在多步工具回合中间的 tool/result（且含 prune）也能精确通过，支持步间 context-overflow 未交付工具结果
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'SUMMARIZE' }] }
    const sentLong = [sys, u1, a1, tr1, a2, tr2]
    const c3 = ToolCallId('call-prune-3')
    const a3Call = createAssistantMessage({
      content: [{ type: 'tool-call', id: c3, name: 'bash', arguments: '{"cmd":"ls"}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr3 = createToolResultMessage({ callId: c3, content: [{ type: 'text', text: 'file1.ts' }], isError: false })
    const longRec = {
      ...liveRec,
      sentCount: sentLong.length,
      sentHash: prefixHash(sentLong),
      coreSentCount: coreMessages(sentLong).length,
      coreSentHash: corePrefixHash(sentLong),
      coreSkeletonHash: coreSkeletonPrefixHash(sentLong),
      sentMessages: sentLong,
      outputHash: outputHash(a3Call.content),
      turnMessageIds: { [outputHash(a2Final.content)]: 'step-1' },
    }
    // 4a. 截断点落在被 prune 的 tr1（role='tool'），保留 [a2, tr2, a3Call, tr3] 尾巴
    const cutoffToolCheck = evaluateCompactionForkSource(longRec, { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, compactCmd] }, '/work')
    expect(cutoffToolCheck.ok).toBe(true)
    if (cutoffToolCheck.ok) {
      expect(cutoffToolCheck.source.truncatedPrefix).toBe(true)
      expect(cutoffToolCheck.source.forkMessageId).toBeUndefined()
    }
    const cutoffBlocks = await buildCompactionDeltaPrompt([sys, u1Offloaded, a1, tr1Pruned, compactCmd], {
      supported: false,
      truncatedPrefix: true,
    })
    const cutoffText = cutoffBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(cutoffText).toContain(COMPACTION_SCOPE_OPEN)
    expect(cutoffText).toContain(`[tool-result:${c1}]`)

    // 4b. 步间 context-overflow（retainTokens=0）包含刚执行尚未交付给 ACP 的 tr3：作为 extraUndeliveredMessages 透传
    const overflowCheck = evaluateCompactionForkSource(
      longRec,
      { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2, tr2, a3Call, tr3, compactCmd] },
      '/work',
    )
    expect(overflowCheck.ok).toBe(true)
    if (overflowCheck.ok) {
      expect(overflowCheck.source.extraUndeliveredMessages).toEqual([tr3])
    }
    // 4c. 篡改历史工具结果或夹带未见用户输入仍被严格拒绝
    expect(
      evaluateCompactionForkSource(longRec, { ...step1Opts, messages: [sys, u1, a1, tr1TamperedWithMarker, compactCmd] }, '/work').ok,
    ).toBe(false)

    // 5. 端到端 Adapter：回合挂起等待 MCP 工具回包时，先遇 prune 续轮不断，再遇步间 purpose='compaction' 直接走 session/fork 且原挂起回合不受影响
    const dir2 = mkdtempSync(join(tmpdir(), 'agy-midturn-compact-'))
    dirs.push(dir2)
    const store2 = createFileSessionStore(dir2)
    const catalog2 = new CatalogStore({ cacheDir: dir2, loadCliModels: async () => [] })
    const modelOpts: SessionConfigOption[] = [{
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-4-neon',
      options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    }] as unknown as SessionConfigOption[]
    let idSeq = 0
    let handlers2: AgentLinkHandlers | undefined
    const newSessions2: string[] = []
    const forkSessions2: string[] = []
    const prompts2 = new Map<string, string[]>()
    let mcpUrl = ''
    let mcpHeaders: Record<string, string> = {}
    const toolSchema: ToolSchema = {
      name: 'probe_tool',
      description: 'Probe tool',
      parameters: { type: 'object', properties: { n: { type: 'number' } } },
    }
    const callBridgeTool = async (n: number): Promise<string> => {
      const client = new Client({ name: 'mock-agy', version: '1.0.0' })
      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: mcpHeaders },
      })
      await client.connect(transport)
      try {
        const res = await client.callTool({ name: 'probe_tool', arguments: { n } })
        const content = (res.content ?? []) as Array<{ type: string; text?: string }>
        return content.map((b) => b.text ?? '').join('')
      } finally {
        await client.close()
      }
    }
    const mockLink2 = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => { handlers2 = h },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (p: { mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }> }) => {
        const sid = `acp-mt-${++idSeq}`
        newSessions2.push(sid)
        const srv = p.mcpServers?.[0]
        if (srv?.url) {
          mcpUrl = srv.url
          mcpHeaders = Object.fromEntries((srv.headers ?? []).map((h) => [h.name, h.value]))
        }
        return { sessionId: sid, configOptions: modelOpts }
      },
      forkSession: async (p: { sessionId: string }) => {
        const sid = `acp-mt-fork-${++idSeq}`
        forkSessions2.push(`${p.sessionId}->${sid}`)
        return { sessionId: sid, configOptions: modelOpts }
      },
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: modelOpts }),
      setConfigOption: async () => ({ configOptions: modelOpts }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const txt = p.prompt.map((b) => b.text ?? '').join('\n')
        prompts2.set(p.sessionId, [...(prompts2.get(p.sessionId) ?? []), txt])
        if (p.sessionId.startsWith('acp-mt-fork-')) {
          handlers2?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FORKED_MIDTURN_SUMMARY' } },
          } as never)
          return { stopReason: 'end_turn' as const }
        }
        // 主会话执行连续 3 步工具调用（不退出同一 ACP prompt），测试步间 prune 续轮 + 步间挂起 session/fork
        const r1 = await callBridgeTool(1)
        const r2 = await callBridgeTool(2)
        const r3 = await callBridgeTool(3)
        handlers2?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FINAL:${r1.slice(0, 10)}|${r2}|${r3}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: catalog2,
      sessionStore: store2,
      getLink: async (h) => { handlers2 = h; return mockLink2 },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 15 }),
    })
    const collect = async (callOpts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let text = ''
      let finishKind = ''
      for await (const chunk of adapter2.stream(callOpts)) {
        if (chunk.type === 'block-end') {
          blocks.push(chunk.block)
          if (chunk.block.type === 'text') text += chunk.block.text
        }
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
      }
      return { blocks, text, finishKind }
    }

    const dshSid2 = 'dsh-midturn-prune' as GenerateOptions['sessionId']
    const userStart = createUserMessage({ content: [{ type: 'text', text: 'start 3 steps' }], source: { kind: 'user' } })
    const s1 = await collect({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: dshSid2, tools: [toolSchema], messages: [sys, userStart] })
    expect(s1.finishKind).toBe('tool-calls')
    const tc1 = s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
    const ma1 = createAssistantMessage({ content: s1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const bigRes1 = `STEP1_HEAD_${'Z'.repeat(16_000)}_STEP1_TAIL`
    const mtr1 = createToolResultMessage({ callId: tc1.id, content: [{ type: 'text', text: bigRes1 }], isError: false })

    // Step 2 正常交付 bigRes1
    const s2 = await collect({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: dshSid2, tools: [toolSchema], messages: [sys, userStart, ma1, mtr1] })
    expect(s2.finishKind).toBe('tool-calls')
    const tc2 = s2.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
    const ma2 = createAssistantMessage({ content: s2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const mtr2 = createToolResultMessage({ callId: tc2.id, content: [{ type: 'text', text: 'STEP2_OK' }], isError: false })

    // Step 3 之前 DSH 阶段 1 原地裁剪 mtr1 -> mtr1Pruned：必须原位续轮，绝不新开会话/冷重放！
    const mtr1Pruned = {
      ...mtr1,
      content: [{ type: 'text', text: `STEP1_HEAD_${'Z'.repeat(50)}${DSH_TOOL_RESULT_PRUNE_MARKER}${'Z'.repeat(50)}_STEP1_TAIL` }],
    } as unknown as RequestMessage
    const s3 = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      tools: [toolSchema],
      messages: [sys, userStart, ma1, mtr1Pruned, ma2, mtr2],
    })
    expect(s3.finishKind).toBe('tool-calls')
    expect(newSessions2).toEqual(['acp-mt-1'])
    const tc3 = s3.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
    const ma3 = createAssistantMessage({ content: s3.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const mtr3 = createToolResultMessage({ callId: tc3.id, content: [{ type: 'text', text: 'STEP3_OK' }], isError: false })

    // 现在主会话正挂起在 Step 3 等 tc3 回包：步间触发阶段 2 LLM 摘要（截断点落在被 prune 的 mtr1Pruned 上）
    const midComp = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      purpose: 'compaction',
      messages: [sys, userStart, ma1, mtr1Pruned, compactCmd],
    })
    expect(midComp.finishKind).toBe('stop')
    expect(midComp.text).toBe('FORKED_MIDTURN_SUMMARY')
    expect(forkSessions2).toEqual(['acp-mt-1->acp-mt-fork-2'])
    expect(newSessions2).toEqual(['acp-mt-1'])
    const forkPrompt2 = prompts2.get('acp-mt-fork-2')?.[0] ?? ''
    expect(forkPrompt2).toContain(COMPACTION_SCOPE_OPEN)
    expect(forkPrompt2).toContain(`[tool-result:${tc1.id}]`)
    expect(forkPrompt2.length).toBeLessThan(2_000)

    // 验证原挂起回合毫发无损，继续交付 Step 3 结果仍可完成整轮
    const s4 = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      tools: [toolSchema],
      messages: [sys, userStart, ma1, mtr1Pruned, ma2, mtr2, ma3, mtr3],
    })
    expect(s4.finishKind).toBe('stop')
    expect(s4.text).toBe('FINAL:STEP1_HEAD|STEP2_OK|STEP3_OK')
    expect(newSessions2).toEqual(['acp-mt-1'])

    await adapter2.dispose()
    await store2.close()
  })
})
