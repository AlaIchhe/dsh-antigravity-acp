/**
 * 429 / 额度耗尽通告的额度交叉校验：
 * - `quotaAllowanceForModel` 以模型所属额度组各窗口的剩余比例为准（纯函数）；
 * - `probeQuotaAllowance` 现场强制读一次 `agy usage --json`，任何失败都归「未知」且不抛出；
 * - `PromptTurn` 只在探测结论为 `remaining` 且本回合未交付工具调用时，才把通告改判为 `RATE_LIMIT`。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContentBlock, LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { probeQuotaAllowance, QUOTA_PROBE_TIMEOUT_MS } from '../src/runtime/agy-usage.js'
import { AntigravityAcpAdapter, type AntigravityAdapterOptions } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { classifyTurnOutcome } from '../src/session/round-orchestrator.js'
import { SessionCoordinator } from '../src/session/session-coordinator.js'
import { createFileSessionStore } from '../src/session/session-store.js'
import { AGY_TURN_ERROR, PromptTurn } from '../src/session/turn-runner.js'
import {
  QUOTA_ALLOWANCE_MIN_FRACTION,
  type QuotaAllowance,
  type QuotaProbeOptions,
  quotaAllowanceForModel,
} from '../src/shared/model-groups.js'
import type { QuotaSnapshot } from '../src/shared/rpc-contract.js'
import { createStrictUsageEnvelope, loadVerifiedContractEnvelope } from './contracts/snapshot-loader.js'
import { configOptionsFor, createMockAgentLink, type GenerateOptions } from './helpers/session-fixtures.js'

/** 2026-12-20 本机 `agy usage --json` 的真实形状（组不带 `models`，靠组名匹配模型家族）。 */
const LIVE_SNAPSHOT: QuotaSnapshot = {
  status: 'ok',
  updatedAt: '2026-12-20T14:14:21.000Z',
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        { name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1, disabled: false },
        {
          name: 'Five Hour Limit Remaining',
          window: '5h',
          remainingFraction: 1,
          resetTime: '2026-12-20T19:14:21Z',
          disabled: false,
        },
      ],
    },
    {
      name: 'Claude and GPT models',
      buckets: [
        { name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.2404, disabled: false },
        { name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, disabled: false },
      ],
    },
  ],
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const usageJson = (snapshot: Record<string, unknown>): string =>
  JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: snapshot } })

const okRun =
  (fraction: number, seen: { argv?: readonly string[]; homeDir?: string } = {}) =>
  async (request: { argv: readonly string[]; homeDir?: string }) => {
    seen.argv = request.argv
    seen.homeDir = request.homeDir
    return {
      exitCode: 0,
      stdout: usageJson({
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { name: 'Weekly', window: 'weekly', remaining_fraction: 1 },
              { name: 'Five Hour', window: '5h', remaining_fraction: fraction },
            ],
          },
        ],
      }),
      stderr: '',
    }
  }

describe('quotaAllowanceForModel', () => {
  it('reads the allowance of the group the model belongs to', () => {
    expect(quotaAllowanceForModel(LIVE_SNAPSHOT, 'gemini-4-neon')).toBe('remaining')
    expect(quotaAllowanceForModel(LIVE_SNAPSHOT, 'claude-sonnet-5-5')).toBe('remaining')
    expect(quotaAllowanceForModel(LIVE_SNAPSHOT, undefined)).toBe('unknown')
    // 另一组耗尽不能串到 Gemini；Gemini 耗尽时 Claude 也不能跟着判耗尽。
    const geminiSpent: QuotaSnapshot = {
      status: 'ok',
      updatedAt: 'x',
      groups: [
        { name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingFraction: 0, disabled: false }] },
        {
          name: 'Claude and GPT models',
          buckets: [{ name: '5h', window: '5h', remainingFraction: 1, disabled: false }],
        },
      ],
    }
    expect(quotaAllowanceForModel(geminiSpent, 'gemini-4-neon')).toBe('exhausted')
    expect(quotaAllowanceForModel(geminiSpent, 'claude-sonnet-5-5')).toBe('remaining')
    expect(quotaAllowanceForModel(LIVE_SNAPSHOT, 'unknown-model-family')).toBe('unknown')
  })

  it('reports exhausted as soon as one window is at the floor, even when the other window is full', () => {
    const snapshot: QuotaSnapshot = {
      status: 'ok',
      updatedAt: LIVE_SNAPSHOT.updatedAt,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { name: 'Weekly', window: 'weekly', remainingFraction: 1, disabled: false },
            { name: 'Five Hour', window: '5h', remainingFraction: QUOTA_ALLOWANCE_MIN_FRACTION, disabled: false },
          ],
        },
      ],
    }
    expect(quotaAllowanceForModel(snapshot, 'gemini-4-neon')).toBe('exhausted')
    snapshot.groups[0]!.buckets[1]!.remainingFraction = QUOTA_ALLOWANCE_MIN_FRACTION + 0.001
    expect(quotaAllowanceForModel(snapshot, 'gemini-4-neon')).toBe('remaining')
  })

  it('never calls a group remaining while an enabled window cannot prove allowance', () => {
    type Bucket = QuotaSnapshot['groups'][number]['buckets'][number]
    const group = (buckets: Bucket[]): QuotaSnapshot => ({
      status: 'ok',
      updatedAt: 'x',
      groups: [{ name: 'Gemini Models', buckets }],
    })
    // 5 小时窗口有余量，按次数计的 daily 窗口明确为零：耗尽。
    const countBased: Bucket = { name: 'daily', window: 'daily', remainingAmount: 0, disabled: false }
    expect(
      quotaAllowanceForModel(
        group([{ name: '5h', window: '5h', remainingFraction: 0.75, disabled: false }, countBased]),
        'gemini-4-neon',
      ),
    ).toBe('exhausted')
    // weekly 窗口没有任何可用读数：证明不了有余量，按未知，而不是拿 5 小时窗口的读数代替。
    const unreadable: Bucket = { name: 'weekly', window: 'weekly', disabled: false }
    expect(
      quotaAllowanceForModel(
        group([{ name: '5h', window: '5h', remainingFraction: 0.75, disabled: false }, unreadable]),
        'gemini-4-neon',
      ),
    ).toBe('unknown')
    const pctOnly: Bucket = { name: 'weekly', window: 'weekly', remainingPct: 100, disabled: false }
    expect(
      quotaAllowanceForModel(
        group([{ name: '5h', window: '5h', remainingFraction: 0.75, disabled: false }, pctOnly]),
        'gemini-4-neon',
      ),
    ).toBe('unknown')
    // 非法比例（越界 / NaN / Infinity）不能被当成余量。
    for (const invalid of [1.8, Number.NaN, Number.POSITIVE_INFINITY, -0.1]) {
      const bad: Bucket = { name: 'weekly', window: 'weekly', remainingFraction: invalid, disabled: false }
      expect(
        quotaAllowanceForModel(
          group([{ name: '5h', window: '5h', remainingFraction: 0.75, disabled: false }, bad]),
          'gemini-4-neon',
        ),
      ).toBe('unknown')
    }
    // 两个窗口都能证明有余量才算 remaining。
    expect(
      quotaAllowanceForModel(
        group([
          { name: '5h', window: '5h', remainingFraction: 0.75, disabled: false },
          { name: 'weekly', window: 'weekly', remainingFraction: 1, disabled: false },
        ]),
        'gemini-4-neon',
      ),
    ).toBe('remaining')
  })

  it('stays unknown when the snapshot is unusable or carries no fraction for the group', () => {
    expect(
      quotaAllowanceForModel(
        { status: 'error', updatedAt: 'x', groups: [], error: { code: 'request-failed', message: 'boom' } },
        'gemini-4-neon',
      ),
    ).toBe('unknown')
    const noFraction: QuotaSnapshot = {
      status: 'ok',
      updatedAt: 'x',
      groups: [{ name: 'Gemini Models', buckets: [{ name: 'Weekly', window: 'weekly', disabled: false }] }],
    }
    expect(quotaAllowanceForModel(noFraction, 'gemini-4-neon')).toBe('unknown')
    const onlyDisabled: QuotaSnapshot = {
      status: 'ok',
      updatedAt: 'x',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [{ name: 'Weekly', window: 'weekly', remainingFraction: 0, disabled: true }],
        },
      ],
    }
    expect(quotaAllowanceForModel(onlyDisabled, 'gemini-4-neon')).toBe('unknown')
  })
})

describe('probeQuotaAllowance', () => {
  it('forces a fresh usage read for the given model and account directory', async () => {
    const seen: { argv?: readonly string[]; homeDir?: string } = {}
    expect(await probeQuotaAllowance(okRun(0.01, seen), '/bin/agy', 'gemini-4-neon', '/home/u/.gemini/a')).toBe(
      'exhausted',
    )
    expect(seen.argv).toEqual(['/bin/agy', 'usage', '--json'])
    expect(seen.homeDir).toBe('/home/u/.gemini/a')
    const noAccount: { homeDir?: string } = {}
    await probeQuotaAllowance(okRun(1, noAccount), '/bin/agy', 'gemini-4-neon')
    expect(noAccount.homeDir).toBeUndefined()
    expect(await probeQuotaAllowance(okRun(0.9), '/bin/agy', 'gemini-4-neon')).toBe('remaining')
  })

  it('returns unknown for a failing CLI, bad output, or an unknown model instead of throwing', async () => {
    const failing = async () => ({ exitCode: 1, stdout: '', stderr: 'You are not logged into Antigravity.' })
    expect(await probeQuotaAllowance(failing, '/bin/agy', 'gemini-4-neon')).toBe('unknown')
    const garbage = async () => ({ exitCode: 0, stdout: 'not json', stderr: '' })
    expect(await probeQuotaAllowance(garbage, '/bin/agy', 'gemini-4-neon')).toBe('unknown')
    const throwing = async (): Promise<never> => {
      throw new Error('spawn failed')
    }
    expect(await probeQuotaAllowance(throwing, '/bin/agy', 'gemini-4-neon')).toBe('unknown')
    expect(await probeQuotaAllowance(okRun(1), '/bin/agy', 'no-such-family')).toBe('unknown')
  })

  it('stops waiting at the probe deadline even when the runner ignores the abort', async () => {
    vi.useFakeTimers()
    try {
      let runnerSignal: AbortSignal | undefined
      let runnerSettled = false
      // 生产执行器收到中止后还要等子进程退出：这里故意不理会中止，60 秒后才给出一个「有余量」的结果。
      const stubborn = (request: { signal?: AbortSignal }) =>
        new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
          runnerSignal = request.signal
          setTimeout(() => {
            runnerSettled = true
            resolve({
              exitCode: 0,
              stdout: usageJson({ groups: [{ name: 'Gemini Models', buckets: [{ remaining_fraction: 1 }] }] }),
              stderr: '',
            })
          }, 60_000)
        })
      const probe = probeQuotaAllowance(stubborn, '/bin/agy', 'gemini-4-neon')
      let settled = false
      void probe.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(QUOTA_PROBE_TIMEOUT_MS - 50)
      expect(runnerSignal?.aborted).toBe(false)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(100)
      expect(runnerSignal?.aborted).toBe(true)
      expect(settled).toBe(true)
      expect(runnerSettled).toBe(false)
      expect(await probe).toBe('unknown')
      // 迟到的「成功」不改变结论，也不产生未处理的拒绝。
      await vi.advanceTimersByTimeAsync(60_000)
      expect(runnerSettled).toBe(true)
      expect(await probe).toBe('unknown')
    } finally {
      vi.useRealTimers()
    }
  })

  it('follows the caller abort instead of waiting for the deadline', async () => {
    const caller = new AbortController()
    const seen: { signal?: AbortSignal } = {}
    const hanging = (request: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        seen.signal = request.signal
        request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true })
      })
    const probe = probeQuotaAllowance(hanging, '/bin/agy', 'gemini-4-neon', undefined, caller.signal)
    caller.abort(new Error('user stopped'))
    expect(await probe).toBe('unknown')
    expect(seen.signal?.aborted).toBe(true)
  })

  it('validates against real agy L3 usage contract snapshot and respects allowFamilyFallback', async () => {
    const { snapshot } = loadVerifiedContractEnvelope()
    // 1. 直接解析当前真实契约快照（容忍不同同步时刻的账号实时余量，按快照桶最小值决定预期）
    const realSample = createStrictUsageEnvelope(snapshot)
    const realRun = async () => ({ exitCode: 0, stdout: JSON.stringify(realSample), stderr: '' })
    const minFractionOf = (groupIdx: number): number =>
      Math.min(...(realSample.command.data.groups[groupIdx]?.buckets.map((bucket) => bucket.remaining_fraction) ?? [1]))
    expect(await probeQuotaAllowance(realRun, '/bin/agy', 'gemini-4-neon-high')).toBe(
      minFractionOf(0) < 0.02 ? 'exhausted' : 'remaining',
    )
    expect(await probeQuotaAllowance(realRun, '/bin/agy', 'claude-sonnet-5-5-high')).toBe(
      minFractionOf(1) < 0.02 ? 'exhausted' : 'remaining',
    )

    // 2. 在真实 L3 契约信封上构造 <2% 耗尽态与充足态，锁死阈值判定不随账号周期重置漂移
    const depletedGemini = createStrictUsageEnvelope(snapshot, {
      groups: realSample.command.data.groups.map((group, idx) =>
        idx === 0
          ? {
              ...group,
              buckets: group.buckets.map((bucket, bIdx) =>
                bIdx === 0 ? { ...bucket, remaining_fraction: 0.00668 } : { ...bucket, remaining_fraction: 1 },
              ),
            }
          : {
              ...group,
              buckets: group.buckets.map((bucket) => ({ ...bucket, remaining_fraction: 0.764 })),
            },
      ),
    })
    const depletedRun = async () => ({ exitCode: 0, stdout: JSON.stringify(depletedGemini), stderr: '' })
    expect(await probeQuotaAllowance(depletedRun, '/bin/agy', 'gemini-4-neon-high')).toBe('exhausted')
    expect(await probeQuotaAllowance(depletedRun, '/bin/agy', 'claude-sonnet-5-5-high')).toBe('remaining')

    // 3. 未知子模型仅靠 family-fallback 命中主家族组：通用 429 允许回退，显式 QUOTA 文案禁止回退覆盖。
    const fullGemini = createStrictUsageEnvelope(snapshot, {
      groups: realSample.command.data.groups.map((group, idx) =>
        idx === 0
          ? { ...group, buckets: group.buckets.map((bucket) => ({ ...bucket, remaining_fraction: 1 })) }
          : group,
      ),
    })
    const fullRun = async () => ({ exitCode: 0, stdout: JSON.stringify(fullGemini), stderr: '' })
    expect(await probeQuotaAllowance(fullRun, '/bin/agy', 'gemini-future-ultra')).toBe('remaining')
    expect(
      await probeQuotaAllowance(fullRun, '/bin/agy', 'gemini-future-ultra', undefined, undefined, {
        allowFamilyFallback: false,
      }),
    ).toBe('unknown')
    // 明确出现在组描述中的模型（specific 命中）在 allowFamilyFallback: false 下仍可正常判定。
    expect(
      await probeQuotaAllowance(fullRun, '/bin/agy', 'gemini-4-neon-high', undefined, undefined, {
        allowFamilyFallback: false,
      }),
    ).toBe('remaining')
  })
})

const NOTICE_429 = '\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n'
const NOTICE_BARE_RESOURCE_EXHAUSTED = '\n⚠ Resource has been exhausted (e.g. check quota).\n'
const NOTICE_QUOTA = '\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 37m.\n'

async function runNoticeTurn(options: {
  text: string
  probe?: (signal?: AbortSignal, probeOptions?: QuotaProbeOptions) => Promise<'remaining' | 'exhausted' | 'unknown'>
}): Promise<{
  finish: LlmFailure | undefined
  terminations: Array<{ clean?: boolean }>
  probeSignal: AbortSignal | undefined
  probeOptions: QuotaProbeOptions | undefined
  chunks: StreamChunk[]
  finishes: StreamChunk[]
  promptSettledCalls: number
}> {
  let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
  const terminations: Array<{ clean?: boolean }> = []
  let promptSettledCalls = 0
  const probeState: { signal?: AbortSignal; options?: QuotaProbeOptions } = {}
  const caller = new AbortController()
  const turn = new PromptTurn('sid-quota-probe', {
    link: {
      prompt: () =>
        new Promise<{ stopReason: 'end_turn' }>((r) => {
          resolvePrompt = r
        }),
      cancel: async () => undefined,
    } as never,
    bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
    bridgeOwner: 'sid-quota-probe',
    promptTimeoutMs: 10_000,
    parkSettleMs: 1,
    // 不包 async：同步抛错必须原样到达生产代码，才能验到微任务兜底。
    probeQuotaAllowance: options.probe
      ? (signal, probeOptions) => {
          probeState.signal = signal
          probeState.options = probeOptions
          return options.probe!(signal, probeOptions)
        }
      : undefined,
    onTerminate: (_reason, info) => terminations.push({ clean: info?.clean }),
    onPromptSettled: () => {
      promptSettledCalls += 1
    },
  })
  turn.startPrompt([{ type: 'text', text: 'continue' }], caller.signal)
  turn.handleSessionUpdate({
    sessionId: 'sid-quota-probe',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: options.text } },
  } as never)
  resolvePrompt({ stopReason: 'end_turn' })

  let finish: LlmFailure | undefined
  const chunks: StreamChunk[] = []
  const finishes: StreamChunk[] = []
  for (;;) {
    const chunk = await turn.nextChunk()
    if (!chunk) break
    chunks.push(chunk)
    if (chunk.type === 'finish') {
      finishes.push(chunk)
      if (chunk.reason.kind === 'error') finish = chunk.reason.failure
    }
  }
  return {
    finish,
    terminations,
    probeSignal: probeState.signal,
    probeOptions: probeState.options,
    chunks,
    finishes,
    promptSettledCalls,
  }
}

describe('PromptTurn quota cross-check on upstream notices', () => {
  it('reclassifies a generic 429 as RATE_LIMIT when the probe shows allowance, keeping HTTP 429', async () => {
    const caller = new AbortController()
    const callerAborted = caller.signal.aborted
    const { finish, terminations, probeSignal, probeOptions, chunks, finishes, promptSettledCalls } =
      await runNoticeTurn({
        text: NOTICE_429,
        probe: async () => 'remaining',
      })
    expect(finish?.code).toBe('RATE_LIMIT')
    expect(finish?.status).toBe(429)
    expect(finish?.message).toContain('RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).')
    expect(finish?.message).toContain('额度探测显示所选模型仍有余量')
    expect(finish?.message).not.toContain('先检查本轮注入的指令')
    expect(terminations).toEqual([{ clean: true }])
    expect(finishes).toHaveLength(1)
    expect(promptSettledCalls).toBe(1)
    expect(probeOptions).toEqual({ allowFamilyFallback: true })
    // 单行错误通告在确认后直接丢弃，不向流发射 text-delta，避免探测期闪现报错或中止时污染对话历史。
    expect(chunks.some((c) => c.type === 'text-delta' || c.type === 'block-start')).toBe(false)
    // 探测结束时回合已收尾，专用中止控制器随之中止；调用方的信号没有被占用。
    expect(probeSignal?.aborted).toBe(true)
    expect(callerAborted).toBe(false)
  })

  it('reclassifies an explicit quota notice too, because the probe outranks the wording', async () => {
    const { finish, probeOptions, chunks } = await runNoticeTurn({ text: NOTICE_QUOTA, probe: async () => 'remaining' })
    expect(finish?.code).toBe('RATE_LIMIT')
    expect(finish?.message).toContain('Individual quota reached')
    expect(finish?.message).not.toContain('可用额度已耗尽')
    expect(finish?.message).not.toContain('升级套餐')
    // 显式 QUOTA 文案禁止仅靠宽泛 family-fallback 推翻。
    expect(probeOptions).toEqual({ allowFamilyFallback: false })
    expect(chunks.some((c) => c.type === 'text-delta' || c.type === 'block-start')).toBe(false)
  })

  it('probes bare Resource has been exhausted notices without an HTTP status prefix', async () => {
    const { finish, probeOptions, chunks } = await runNoticeTurn({
      text: NOTICE_BARE_RESOURCE_EXHAUSTED,
      probe: async () => 'remaining',
    })
    expect(finish?.code).toBe('RATE_LIMIT')
    expect(finish?.status).toBeUndefined()
    expect(finish?.message).toContain('Resource has been exhausted (e.g. check quota).')
    expect(probeOptions).toEqual({ allowFamilyFallback: true })
    expect(chunks.some((c) => c.type === 'text-delta' || c.type === 'block-start')).toBe(false)
  })

  it('preserves ordinary single-line and multi-line warning replies without losing or stalling text', async () => {
    // 1. 普通单行 ⚠ 回复在 end_turn 确认非错误通告后完整透传。
    const single = await runNoticeTurn({
      text: '⚠ 注意：请先备份数据库再执行迁移。',
      probe: async () => 'remaining',
    })
    expect(single.finish).toBeUndefined()
    expect(single.probeSignal).toBeUndefined()
    expect(
      single.chunks
        .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
        .map((c) => c.text)
        .join(''),
    ).toBe('⚠ 注意：请先备份数据库再执行迁移。')
    expect(single.chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })

    // 2. 多行 ⚠ 正常回复在第二行非空文本到来时立刻实时流式外发，不等到 end_turn。
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const turn = new PromptTurn('sid-multiline-warn', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            resolvePrompt = r
          }),
        cancel: async () => undefined,
      } as never,
      bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-multiline-warn',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'warn me' }])
    turn.handleSessionUpdate({
      sessionId: 'sid-multiline-warn',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ 注意：\n' } },
    } as never)
    turn.handleSessionUpdate({
      sessionId: 'sid-multiline-warn',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '1. 先备份数据库' } },
    } as never)
    // prompt 尚未结算，多行文本已经立刻流出。
    const c1 = await turn.nextChunk()
    const c2 = await turn.nextChunk()
    const c3 = await turn.nextChunk()
    expect(c1).toMatchObject({ type: 'block-start', blockType: 'text' })
    expect(c2).toMatchObject({ type: 'text-delta', text: '⚠ 注意：\n' })
    expect(c3).toMatchObject({ type: 'text-delta', text: '1. 先备份数据库' })
    resolvePrompt({ stopReason: 'end_turn' })
    const tail: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      tail.push(chunk)
    }
    expect(tail.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it.each(['exhausted', 'unknown'] as const)(
    'keeps the wording classification when the probe says %s',
    async (allowance) => {
      const probe = vi.fn(async () => allowance)
      const { finish, terminations } = await runNoticeTurn({ text: NOTICE_429, probe })
      expect(finish?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
      expect(finish?.status).toBe(429)
      expect(terminations).toHaveLength(1)
      const quota = await runNoticeTurn({ text: NOTICE_QUOTA, probe })
      expect(quota.finish?.code).toBe(AGY_TURN_ERROR.QUOTA)
      expect(quota.finish?.message).not.toContain('额度探测')
      expect(probe).toHaveBeenCalledTimes(2)
    },
  )

  it('keeps the wording classification when the probe rejects, throws synchronously, or is not configured', async () => {
    const rejecting = vi.fn(async (): Promise<'remaining'> => {
      throw new Error('probe exploded')
    })
    const rejected = await runNoticeTurn({ text: NOTICE_429, probe: rejecting })
    expect(rejected.finish?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(rejected.terminations).toHaveLength(1)
    expect(rejecting).toHaveBeenCalledTimes(1)

    const syncThrowing = vi.fn((): Promise<'remaining'> => {
      throw new Error('probe exploded synchronously')
    })
    const sync = await runNoticeTurn({ text: NOTICE_429, probe: syncThrowing })
    expect(sync.finish).toEqual(rejected.finish)
    expect(sync.terminations).toHaveLength(1)
    expect(sync.promptSettledCalls).toBe(1)
    expect(sync.finishes).toHaveLength(1)
    expect(syncThrowing).toHaveBeenCalledTimes(1)

    const plain = await runNoticeTurn({ text: NOTICE_429 })
    expect(plain.finish?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(plain.probeSignal).toBeUndefined()
  })

  it('does not probe notices that are neither 429 nor quota', async () => {
    const probe = vi.fn(async () => 'remaining' as const)
    const { finish } = await runNoticeTurn({
      text: '\n⚠ RESOURCE_EXHAUSTED (code 429): Try again later.\n',
      probe,
    })
    expect(finish?.code).toBe('RATE_LIMIT')
    probe.mockClear()
    const other = await runNoticeTurn({
      text: '\n⚠ PERMISSION_DENIED (code 403): The caller does not have permission.\n',
      probe,
    })
    expect(other.finish?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(probe).not.toHaveBeenCalled()
  })

  it('never turns a turn that already delivered a tool call into a retryable failure', async () => {
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const probe = vi.fn(async () => 'remaining' as const)
    const pending = new Set<string>()
    const turn = new PromptTurn('sid-quota-probe-tools', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            resolvePrompt = r
          }),
        cancel: async () => undefined,
      } as never,
      bridge: {
        hasPending: (id: string) => pending.has(id),
        deliverResults: async (results: Array<{ callId: string }>) => {
          for (const result of results) pending.delete(result.callId)
        },
      } as never,
      bridgeOwner: 'sid-quota-probe-tools',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      probeQuotaAllowance: probe,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'step 1' }])
    turn.handleSessionUpdate({
      sessionId: 'sid-quota-probe-tools',
      update: { sessionUpdate: 'tool_call', toolCallId: 'acp-tc-1', title: 'bash', status: 'pending' },
    } as never)
    pending.add('dsh-tools-1')
    turn.handleParkedCall({ callId: 'dsh-tools-1', name: 'bash', arguments: '{"command":"echo ok"}' })
    const step1: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step1.push(chunk)
    }
    expect(step1.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(true)
    expect(step1.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })

    // Step 2：回喂工具结果后，agy 以通用 429 通告收尾。整次请求已不能安全重发，维持文案分类。
    turn.resume()
    await turn.deliverToolResults([
      { callId: 'dsh-tools-1', text: 'ok', content: [{ type: 'text', text: 'ok' }], isError: false },
    ])
    turn.handleSessionUpdate({
      sessionId: 'sid-quota-probe-tools',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: NOTICE_429 } },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })
    let finish: LlmFailure | undefined
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') finish = chunk.reason.failure
    }
    expect(finish?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(probe).not.toHaveBeenCalled()
  })

  it('reports an abort during the probe as ABORTED, not as a rate limit', async () => {
    let release!: (value: 'remaining') => void
    let probeSignal: AbortSignal | undefined
    const caller = new AbortController()
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const turn = new PromptTurn('sid-quota-probe-abort', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            resolvePrompt = r
          }),
        cancel: async () => undefined,
      } as never,
      bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-quota-probe-abort',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      probeQuotaAllowance: (signal) => {
        probeSignal = signal
        return new Promise<'remaining'>((r) => {
          release = r
        })
      },
      onTerminate: () => {
        terminations += 1
      },
    })
    turn.startPrompt([{ type: 'text', text: 'continue' }], caller.signal)
    turn.handleSessionUpdate({
      sessionId: 'sid-quota-probe-abort',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: NOTICE_429 } },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(probeSignal).toBeDefined())
    expect(turn.promptSettled).toBe(true)
    expect(turn.quotaProbePending).toBe(true)
    let terminations = 0
    caller.abort(new Error('user stopped'))
    expect(turn.terminated).toBe(true)
    expect(turn.quotaProbePending).toBe(false)
    release('remaining')
    const finishes: StreamChunk[] = []
    const emittedChunks: StreamChunk[] = []
    let pendingAfter = false
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      emittedChunks.push(chunk)
      if (chunk.type === 'finish') {
        finishes.push(chunk)
        pendingAfter = turn.quotaProbePending
      }
    }
    expect(finishes).toHaveLength(1)
    expect(finishes[0]).toMatchObject({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } })
    expect(pendingAfter).toBe(false)
    expect(terminations).toBe(1)
    // 探测期间用户中止时，流中未发过任何 text-delta，确保 dsh-agent-loop 不会经 interruptedBlocks 污染会话历史。
    expect(emittedChunks.some((c) => c.type === 'text-delta' || c.type === 'block-start')).toBe(false)
  })
})

describe('a reclassified RATE_LIMIT must let DSH retry the same request', () => {
  it('classifyTurnOutcome treats a retryable settled error as failed even on a reused session', () => {
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 0 })).toBe('cancelled')
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 0, retryable: true })).toBe('failed')
    expect(classifyTurnOutcome('error', true, { reused: false, consecutiveErrors: 0, retryable: true })).toBe('failed')
    expect(classifyTurnOutcome('error', false, { reused: true, consecutiveErrors: 0, retryable: true })).toBe('failed')
    expect(classifyTurnOutcome('aborted', true, { reused: true, consecutiveErrors: 0, retryable: true })).toBe(
      'cancelled',
    )
    expect(classifyTurnOutcome('stop', true, { reused: true, consecutiveErrors: 0, retryable: true })).toBe('delivered')
  })

  it('a reused session that ended with RATE_LIMIT accepts the identical retry request', async () => {
    const run = async (outcome: 'cancelled' | 'failed') => {
      const dir = mkdtempSync(join(tmpdir(), 'agy-quota-retry-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      const coord = new SessionCoordinator('/work', store)
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
      const opts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, u2] }
      const live = coord.registerNew({
        key: 'sess-quota::chat',
        sessionId: 'acp-quota-session',
        link: { closed: false } as never,
        options: opts,
        systemViaMeta: false,
      })
      // 旧判定（cancelled）保留会话并推进游标；新判定（failed）丢弃映射并允许干净重试。
      coord.advance(live, opts, [], true, outcome, { allowFreshRetry: true })
      await store.flush()
      // DSH 重试同一步：请求消息完全不变。
      return coord.decide({
        key: 'sess-quota::chat',
        options: opts,
        hasPriorHistory: true,
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
      })
    }
    expect(await run('cancelled')).toMatchObject({ kind: 'unrecoverable' })
    expect(await run('failed')).toMatchObject({ kind: 'reset-fresh' })
  })
})

async function runAdapterRequest(adapter: AntigravityAcpAdapter, messages: GenerateOptions['messages']) {
  const blocks: ContentBlock[] = []
  let reason: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined
  for await (const chunk of adapter.stream({
    provider: 'antigravity-acp',
    model: 'gemini-4-neon',
    sessionId: 'dsh-quota-session' as GenerateOptions['sessionId'],
    messages,
  })) {
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'finish') reason = chunk.reason
  }
  return { blocks, reason }
}

type AdapterProbe = NonNullable<AntigravityAdapterOptions['probeQuotaAllowance']>

function createNoticeAdapter(dir: string, options: { probe: AdapterProbe; thoughtBeforeNotice?: string }) {
  const store = createFileSessionStore(dir)
  const prompts: string[] = []
  let newSessions = 0
  let handlers: AgentLinkHandlers | undefined
  const link = createMockAgentLink({
    newSession: async () => {
      newSessions += 1
      return { sessionId: `acp-${newSessions}`, configOptions: configOptionsFor('gemini-4-neon', 'medium') }
    },
    prompt: async (req: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
      const count = prompts.push(req.sessionId)
      if (count === 2 && options.thoughtBeforeNotice) {
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: options.thoughtBeforeNotice },
          },
        } as never)
      }
      const text = count === 2 ? NOTICE_429 : `reply-${count}`
      handlers?.onSessionUpdate?.({
        sessionId: req.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      } as never)
      return { stopReason: 'end_turn' as const }
    },
  })
  const adapter = new AntigravityAcpAdapter({
    cwd: '/work',
    catalog: new CatalogStore({ cacheDir: dir }),
    getLink: async (h) => {
      handlers = h
      return link
    },
    recycleLink: async () => {},
    sessionStore: store,
    probeQuotaAllowance: options.probe,
    readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
  })
  return { adapter, store, prompts, newSessions: () => newSessions }
}

describe('adapter-level regression for the quota cross-check', () => {
  it('lets DSH retry the identical request after a reused session ended with RATE_LIMIT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-quota-adapter-'))
    dirs.push(dir)
    const { adapter, store, prompts, newSessions } = createNoticeAdapter(dir, { probe: async () => 'remaining' })
    try {
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
      const first = await runAdapterRequest(adapter, [u1])
      expect(first.reason?.kind).toBe('stop')
      const a1 = createAssistantMessage({
        content: first.blocks,
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
      const retryMessages = [u1, a1, u2]

      // 复用的会话第二次请求以 429 通告收尾 → 额度探测有余量 → RATE_LIMIT。
      const limited = await runAdapterRequest(adapter, retryMessages)
      expect(limited.reason).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } })

      // DSH 重试同一步：请求消息完全不变。旧判定下这里是 AGY_SESSION_UNRECOVERABLE。
      const retry = await runAdapterRequest(adapter, retryMessages)
      expect(retry.reason?.kind).toBe('stop')
      expect(retry.blocks).toEqual([{ type: 'text', text: 'reply-3' }])
      expect(prompts).toHaveLength(3)
      expect(newSessions()).toBe(2)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('aborts a turn the consumer abandoned while the quota probe was still running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-quota-adapter-abort-'))
    dirs.push(dir)
    let release: (() => void) | undefined
    let probeSignal: AbortSignal | undefined
    const { adapter, store, prompts } = createNoticeAdapter(dir, {
      thoughtBeforeNotice: 'thinking before 429',
      probe: (_model, _account, signal) => {
        probeSignal = signal
        return new Promise<QuotaAllowance>((resolve) => {
          release = () => resolve('remaining')
        })
      },
    })
    try {
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
      const first = await runAdapterRequest(adapter, [u1])
      expect(first.reason?.kind).toBe('stop')
      // 第二次请求先收到思考块后触发 429 通告（通告本身被缓冲不透传），消费者在探测进行中关流（没有调用 abort）。
      const a1 = createAssistantMessage({
        content: first.blocks,
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
      const secondMessages = [u1, a1, u2]
      const seenChunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: 'dsh-quota-session' as GenerateOptions['sessionId'],
        messages: secondMessages,
      })) {
        seenChunks.push(chunk)
        break
      }
      expect(seenChunks.some((c) => c.type === 'text-delta')).toBe(false)
      // 关流时探测已在进行：回合被中止，专用探测信号随之中止，迟到的结论作废。
      await vi.waitFor(() => expect(probeSignal).toBeDefined())
      expect(probeSignal?.aborted).toBe(true)

      // 迟到的探测结论不得影响同一会话的下一次请求。
      release?.()
      await Promise.resolve()
      // 被中止的回合不复用；这里发一条全新的单消息请求，验证下一轮不受迟到探测影响。
      const next = await runAdapterRequest(adapter, [u2])
      expect(next.reason?.kind).toBe('stop')
      expect(next.blocks).toEqual([{ type: 'text', text: 'reply-3' }])
      expect(prompts).toHaveLength(3)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })
})
