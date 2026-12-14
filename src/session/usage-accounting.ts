/**
 * ACP 回合用量与上下文水位对账（路线 1：OTel 异步校准 + 跨 Turn 前缀增量 + 末步权威收口）。
 *
 * 背景：
 * - 单次 ACP `session/prompt` 内的多步工具调用期间，`usage_update` 只推送 `{ size, used }`
 *   （其中 `used = input + cacheRead + cacheWrite + output`），无分桶明细；
 * - 启用 `agy` 内置 loopback OTel `/v1/traces` 后，每次模型调用完成后会在 0–2s 内到达
 *   完整的 `antigravity.gen_ai.usage` 六桶真值（含 `cache_creation`、`thinking_output_tokens`
 *   及 `execution_id` / `generator.index`）；
 * - 本模块绝不在工具步结算时阻塞等待 OTel：
 *   1. 若当步 OTel 已到达，直接按真实比例拆分；
 *   2. 若尚未到达，用「跨 Turn 连续前缀增量法」估算当步分桶，并用前序已到达的 OTel 真值
 *      以套叠守恒公式实时纠偏累计误差（即使缓存过期或 Claude 发生 `cache_creation` 也能一步自愈）；
 *   3. 末步用 `PromptResponse.usage`（0ms 到达）做权威总账收口，并保留上下文水位护栏。
 */
import type { Usage as AcpUsage } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { OtelUsageSample } from '../bridge/otel-receiver.js'
import { isRecord } from '../core/guards.js'

const FINAL_STEP_PRESSURE_GUARD_RATIO = 1.15
const FINAL_STEP_PRESSURE_FLOOR_RATIO = 0.5
/** 若当前步上下文水位低于上一步前缀的该比例，视为发生压缩或重置，前缀缓存不再连续。 */
const COMPACTION_RESET_RATIO = 0.85
/** 过滤上一回合晚到 OTel span 的时钟容差（毫秒）。 */
const TURN_START_CLOCK_SKEW_MS = 1_500
const MAX_REMEMBERED_SESSIONS = 256
const MAX_SEEN_EXECUTIONS_PER_SESSION = 32

interface NormalizedAcpUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens?: number
  totalTokens: number
}

interface PromptBuckets {
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

interface SessionUsageState {
  lastContextTokens: number
  readonly seenExecutionIds: Set<string>
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  const rounded = Math.trunc(value)
  return Number.isSafeInteger(rounded) ? rounded : undefined
}

export function normalizeAcpUsage(raw: AcpUsage | null | undefined): NormalizedAcpUsage | undefined {
  if (!isRecord(raw)) return undefined
  const inputTokens = asNonNegativeInt(raw.inputTokens)
  const outputTokens = asNonNegativeInt(raw.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cacheReadTokens = asNonNegativeInt(raw.cachedReadTokens) ?? 0
  const cacheWriteTokens = asNonNegativeInt(raw.cachedWriteTokens) ?? 0
  const rawThought = asNonNegativeInt(raw.thoughtTokens)
  const reasoningTokens = rawThought === undefined ? undefined : Math.min(rawThought, outputTokens)
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  if (!Number.isSafeInteger(totalTokens)) return undefined
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    totalTokens,
  }
}

function scalePromptBuckets(input: number, cacheRead: number, cacheWrite: number, target: number): PromptBuckets {
  const safeTarget = Math.max(0, Math.trunc(target))
  const sum = input + cacheRead + cacheWrite
  if (safeTarget === 0 || sum <= 0) {
    return { inputTokens: safeTarget, cacheReadTokens: 0, cacheWriteTokens: 0 }
  }
  const scaledCacheRead = Math.min(safeTarget, Math.round((cacheRead / sum) * safeTarget))
  const remainingAfterRead = safeTarget - scaledCacheRead
  const scaledCacheWrite = Math.min(remainingAfterRead, Math.round((cacheWrite / sum) * safeTarget))
  const scaledInput = Math.max(0, safeTarget - scaledCacheRead - scaledCacheWrite)
  return {
    inputTokens: scaledInput,
    cacheReadTokens: scaledCacheRead,
    cacheWriteTokens: scaledCacheWrite,
  }
}

function buildUsage(parts: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens?: number
}): TokenUsage {
  const inputTokens = Math.max(0, Math.trunc(parts.inputTokens))
  const outputTokens = Math.max(0, Math.trunc(parts.outputTokens))
  const cacheReadTokens = Math.max(0, Math.trunc(parts.cacheReadTokens))
  const cacheWriteTokens = Math.max(0, Math.trunc(parts.cacheWriteTokens))
  const reasoningTokens =
    parts.reasoningTokens === undefined
      ? undefined
      : Math.min(Math.max(0, Math.trunc(parts.reasoningTokens)), outputTokens)
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    totalTokens,
  }
}

function prefixDeltaEstimate(used: number, prevPrefix: number): PromptBuckets {
  if (prevPrefix > 0 && used >= Math.floor(prevPrefix * COMPACTION_RESET_RATIO)) {
    const cacheReadTokens = Math.min(used, prevPrefix)
    return {
      inputTokens: used - cacheReadTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
    }
  }
  return {
    inputTokens: used,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
}

/**
 * 按 ACP `sessionId` 维护跨 Turn 的轻量化上下文前缀与已见 `executionId` 内存。
 * 供复用会话首步延续前缀缓存基线，并隔离上一回合晚到的 OTel span。
 */
export class SessionUsageMemory {
  readonly #sessions = new Map<string, SessionUsageState>()

  getContextTokens(sessionId: string): number {
    return this.#sessions.get(sessionId)?.lastContextTokens ?? 0
  }

  hasSeenExecution(sessionId: string, executionId: string): boolean {
    return this.#sessions.get(sessionId)?.seenExecutionIds.has(executionId) ?? false
  }

  recordContextTokens(sessionId: string, tokens: number): void {
    const valid = asNonNegativeInt(tokens)
    if (valid === undefined || valid <= 0) return
    const state = this.#touch(sessionId)
    state.lastContextTokens = valid
  }

  markExecutionSeen(sessionId: string, executionId: string): void {
    if (!executionId) return
    const state = this.#touch(sessionId)
    state.seenExecutionIds.add(executionId)
    while (state.seenExecutionIds.size > MAX_SEEN_EXECUTIONS_PER_SESSION) {
      const oldest = state.seenExecutionIds.values().next().value
      if (oldest === undefined) break
      state.seenExecutionIds.delete(oldest)
    }
  }

  /** 回合结束后才晚到的 OTel span：更新前缀水位并登记 executionId，防止串入下一回合。 */
  noteLateOtelSample(sample: OtelUsageSample): void {
    const prompt = sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens
    if (prompt > 0) this.recordContextTokens(sample.sessionId, prompt)
    if (sample.executionId) this.markExecutionSeen(sample.sessionId, sample.executionId)
  }

  delete(sessionId: string): void {
    this.#sessions.delete(sessionId)
  }

  clear(): void {
    this.#sessions.clear()
  }

  #touch(sessionId: string): SessionUsageState {
    let state = this.#sessions.get(sessionId)
    if (state) {
      this.#sessions.delete(sessionId)
      this.#sessions.set(sessionId, state)
      return state
    }
    state = { lastContextTokens: 0, seenExecutionIds: new Set() }
    this.#sessions.set(sessionId, state)
    while (this.#sessions.size > MAX_REMEMBERED_SESSIONS) {
      const oldest = this.#sessions.keys().next().value
      if (oldest === undefined) break
      this.#sessions.delete(oldest)
    }
    return state
  }
}

export interface TurnUsageAccountingOptions {
  /** 复用已有 ACP 会话时，上一回合结束时的上下文前缀水位；新会话传 0 或省略。 */
  initialContextTokens?: number
  /** 判断指定 `executionId` 是否属于历史回合，防止晚到 OTel span 污染本回合。 */
  isPriorExecution?: (executionId: string) => boolean
  /** 本回合开始时间戳（ms），用于过滤回合前产生的晚到 span。 */
  turnStartedAtMs?: number
  /** 观测到新的上下文前缀水位时同步回写给会话内存。 */
  onContextObserved?: (contextTokens: number) => void
  /** 本回合首次绑定 `executionId` 时回调登记。 */
  onExecutionBound?: (executionId: string) => void
}

export class TurnUsageAccounting {
  #currentUsed: number | undefined
  #hasFreshObservation = false
  #prevContextTokens: number
  #emittedSteps = 0
  #emittedInput = 0
  #emittedCacheRead = 0
  #emittedCacheWrite = 0
  readonly #rawStepEstimates: PromptBuckets[] = []
  #executionId: string | undefined
  readonly #seenResponseIds = new Set<string>()
  readonly #otelByIndex = new Map<number, OtelUsageSample>()
  #otelBaseOffset: number | undefined
  readonly #otelFallbackSeq: OtelUsageSample[] = []
  readonly #turnStartedAtMs: number
  readonly #isPriorExecution: ((executionId: string) => boolean) | undefined
  readonly #onContextObserved: ((contextTokens: number) => void) | undefined
  readonly #onExecutionBound: ((executionId: string) => void) | undefined

  constructor(options: TurnUsageAccountingOptions = {}) {
    this.#prevContextTokens = asNonNegativeInt(options.initialContextTokens) ?? 0
    this.#turnStartedAtMs = options.turnStartedAtMs ?? Date.now()
    this.#isPriorExecution = options.isPriorExecution
    this.#onContextObserved = options.onContextObserved
    this.#onExecutionBound = options.onExecutionBound
  }

  noteObservedUsed(used: number): void {
    const valid = asNonNegativeInt(used)
    if (valid !== undefined && valid > 0) {
      this.#currentUsed = valid
      this.#hasFreshObservation = true
    }
  }

  /**
   * 吸收一条来自本地 OTel `/v1/traces` 的真实模型调用样本。
   * 返回 `true` 表示已归属本回合，`false` 表示重复或属于其他回合（被安全忽略）。
   */
  noteOtelUsage(sample: OtelUsageSample): boolean {
    if (sample.responseId && this.#seenResponseIds.has(sample.responseId)) return false

    if (this.#executionId !== undefined) {
      if (sample.executionId && sample.executionId !== this.#executionId) return false
    } else if (sample.executionId) {
      if (this.#isPriorExecution?.(sample.executionId)) return false
      if (sample.startTimeMs !== undefined && sample.startTimeMs < this.#turnStartedAtMs - TURN_START_CLOCK_SKEW_MS) {
        return false
      }
      this.#executionId = sample.executionId
      this.#onExecutionBound?.(sample.executionId)
    } else if (
      sample.startTimeMs !== undefined &&
      sample.startTimeMs < this.#turnStartedAtMs - TURN_START_CLOCK_SKEW_MS
    ) {
      return false
    }

    if (sample.generatorIndex !== undefined) {
      if (this.#otelByIndex.has(sample.generatorIndex)) return false
      this.#otelByIndex.set(sample.generatorIndex, sample)
      // 若复用会话或内部前置步导致本回合 OTel `generator.index` 从非零起始（如 2, 3, 4），
      // 在收到超出当前最大可能步序号的首批样本时自动标定偏移量；若后续到达更小序号则单调下调，
      // 从而既兼容乱序到达（如 0-based 下 step 1 先于 step 0 到达），又不错位漏配非零偏移步。
      const maxExpectedStepIdx = this.#hasFreshObservation ? this.#emittedSteps : Math.max(0, this.#emittedSteps - 1)
      if (this.#otelBaseOffset === undefined) {
        this.#otelBaseOffset =
          sample.generatorIndex > maxExpectedStepIdx ? sample.generatorIndex - maxExpectedStepIdx : 0
      } else if (sample.generatorIndex < this.#otelBaseOffset) {
        this.#otelBaseOffset = sample.generatorIndex
      }
    } else {
      this.#otelFallbackSeq.push(sample)
    }
    if (sample.responseId) this.#seenResponseIds.add(sample.responseId)

    const prompt = sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens
    const normalizedIdx =
      sample.generatorIndex !== undefined ? sample.generatorIndex - (this.#otelBaseOffset ?? 0) : undefined
    if (prompt > 0 && (normalizedIdx === undefined || normalizedIdx >= this.#emittedSteps - 1)) {
      this.#onContextObserved?.(prompt)
    }
    return true
  }

  emitIntermediateStep(): TokenUsage | undefined {
    const used = this.#currentUsed
    if (used === undefined || used <= 0 || !this.#hasFreshObservation) return undefined
    this.#hasFreshObservation = false

    const stepIdx = this.#emittedSteps
    const otelNow = this.#getOtelStep(stepIdx)
    let rawEstimate: PromptBuckets

    if (otelNow) {
      const otelPrompt = otelNow.inputTokens + otelNow.cacheReadTokens + otelNow.cacheWriteTokens
      rawEstimate =
        otelPrompt > 0
          ? scalePromptBuckets(otelNow.inputTokens, otelNow.cacheReadTokens, otelNow.cacheWriteTokens, used)
          : { inputTokens: used, cacheReadTokens: 0, cacheWriteTokens: 0 }
    } else {
      const prevOtel = stepIdx > 0 ? this.#getOtelStep(stepIdx - 1) : undefined
      const prevPrefix = prevOtel
        ? prevOtel.inputTokens + prevOtel.cacheReadTokens + prevOtel.cacheWriteTokens
        : this.#prevContextTokens
      rawEstimate = prefixDeltaEstimate(used, prevPrefix)
    }

    // 套叠累计对账：把前序已异步到达的 OTel 真值与当步（真值或前缀增量估算）合并，
    // 再减去历史步已上报量，既保证累计命中率实时收敛到真值、绝不重复补偿，又严格锚定上下文水位。
    let targetIn = 0
    let targetCR = 0
    let targetCW = 0
    for (let i = 0; i < stepIdx; i += 1) {
      const confirmed = this.#getOtelStep(i)
      if (confirmed) {
        targetIn += confirmed.inputTokens
        targetCR += confirmed.cacheReadTokens
        targetCW += confirmed.cacheWriteTokens
      } else {
        const est = this.#rawStepEstimates[i]!
        targetIn += est.inputTokens
        targetCR += est.cacheReadTokens
        targetCW += est.cacheWriteTokens
      }
    }
    if (otelNow) {
      targetIn += otelNow.inputTokens
      targetCR += otelNow.cacheReadTokens
      targetCW += otelNow.cacheWriteTokens
    } else {
      targetIn += rawEstimate.inputTokens
      targetCR += rawEstimate.cacheReadTokens
      targetCW += rawEstimate.cacheWriteTokens
    }

    const remIn = Math.max(0, targetIn - this.#emittedInput)
    const remCR = Math.max(0, targetCR - this.#emittedCacheRead)
    const remCW = Math.max(0, targetCW - this.#emittedCacheWrite)
    const buckets = remIn + remCR + remCW > 0 ? scalePromptBuckets(remIn, remCR, remCW, used) : rawEstimate

    this.#rawStepEstimates.push(rawEstimate)
    this.#emittedSteps += 1
    this.#emittedInput += buckets.inputTokens
    this.#emittedCacheRead += buckets.cacheReadTokens
    this.#emittedCacheWrite += buckets.cacheWriteTokens
    this.#prevContextTokens = otelNow ? otelNow.inputTokens + otelNow.cacheReadTokens + otelNow.cacheWriteTokens : used
    if (this.#prevContextTokens > 0) this.#onContextObserved?.(this.#prevContextTokens)

    return buildUsage({
      inputTokens: buckets.inputTokens,
      outputTokens: 0,
      cacheReadTokens: buckets.cacheReadTokens,
      cacheWriteTokens: buckets.cacheWriteTokens,
      reasoningTokens: 0,
    })
  }

  reconcileFinalStep(rawUsage?: AcpUsage | null): TokenUsage | undefined {
    const full = normalizeAcpUsage(rawUsage)
    if (!full) {
      const used = this.#currentUsed
      if (used === undefined || used <= 0) return undefined
      const prevOtel = this.#emittedSteps > 0 ? this.#getOtelStep(this.#emittedSteps - 1) : undefined
      const prevPrefix = prevOtel
        ? prevOtel.inputTokens + prevOtel.cacheReadTokens + prevOtel.cacheWriteTokens
        : this.#prevContextTokens
      const buckets = prefixDeltaEstimate(used, prevPrefix)
      this.#prevContextTokens = used
      this.#onContextObserved?.(used)
      return buildUsage({
        inputTokens: buckets.inputTokens,
        outputTokens: 0,
        cacheReadTokens: buckets.cacheReadTokens,
        cacheWriteTokens: buckets.cacheWriteTokens,
      })
    }

    if (this.#emittedSteps === 0) {
      const prompt = full.inputTokens + full.cacheReadTokens + full.cacheWriteTokens
      if (prompt > 0) {
        this.#prevContextTokens = prompt
        this.#onContextObserved?.(prompt)
      }
      return buildUsage(full)
    }

    const fullPrompt = full.inputTokens + full.cacheReadTokens + full.cacheWriteTokens
    const emittedPrompt = this.#emittedInput + this.#emittedCacheRead + this.#emittedCacheWrite
    const remPromptTotal = Math.max(0, fullPrompt - emittedPrompt)
    const rawRemInput = Math.max(0, full.inputTokens - this.#emittedInput)
    const rawRemCacheRead = Math.max(0, full.cacheReadTokens - this.#emittedCacheRead)
    const rawRemCacheWrite = Math.max(0, full.cacheWriteTokens - this.#emittedCacheWrite)
    let buckets = scalePromptBuckets(rawRemInput, rawRemCacheRead, rawRemCacheWrite, remPromptTotal)

    const observedUsed = this.#currentUsed
    if (observedUsed !== undefined && observedUsed > 0) {
      const guardCeiling = Math.ceil(observedUsed * FINAL_STEP_PRESSURE_GUARD_RATIO)
      const guardFloor = Math.floor(observedUsed * FINAL_STEP_PRESSURE_FLOOR_RATIO)
      if (remPromptTotal > guardCeiling || remPromptTotal < guardFloor) {
        // 用整轮真实比例锚定到实测上下文水位：既防止 K_acp > K_dsh 时爆上下文环，
        // 也防止差额归零或过小时把 DSH 的 last-wins 上下文占用环瞬间打回 0%。
        buckets = scalePromptBuckets(full.inputTokens, full.cacheReadTokens, full.cacheWriteTokens, observedUsed)
      }
    }

    const finalOtel = this.#getOtelStep(this.#emittedSteps)
    const nextContext = finalOtel
      ? finalOtel.inputTokens + finalOtel.cacheReadTokens + finalOtel.cacheWriteTokens
      : observedUsed !== undefined && observedUsed > 0
        ? observedUsed
        : buckets.inputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens
    if (nextContext > 0) {
      this.#prevContextTokens = nextContext
      this.#onContextObserved?.(nextContext)
    }

    return buildUsage({
      inputTokens: buckets.inputTokens,
      outputTokens: full.outputTokens,
      cacheReadTokens: buckets.cacheReadTokens,
      cacheWriteTokens: buckets.cacheWriteTokens,
      ...(full.reasoningTokens === undefined ? {} : { reasoningTokens: full.reasoningTokens }),
    })
  }

  #getOtelStep(index: number): OtelUsageSample | undefined {
    const offset = this.#otelBaseOffset ?? 0
    return this.#otelByIndex.get(index + offset) ?? this.#otelFallbackSeq[index]
  }
}
