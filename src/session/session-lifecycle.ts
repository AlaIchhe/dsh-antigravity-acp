/**
 * ACP 会话打开 / 恢复 / 分叉生命周期服务与上游模型目录缺失退位守卫。
 *
 * 统一消除 `adapter.ts` 中 `newSession` / `resumeSession` / `forkSession` 三处重复的
 * MCP 桥接注册、模型目录残缺前置拦截、优雅退位冷启重试、配置校准与错误分级逻辑。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions as LlmGenerateOptions } from '@deepseek-ai/dsh-llm'

type GenerateOptions = LlmGenerateOptions<string>
import type { McpServer as AcpMcpServer, SessionConfigOption } from '@agentclientprotocol/sdk'
import { AGY_LINK_ERROR, AgentLinkError, isResourceNotFoundError } from '../protocol/agent-link.js'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { BRIDGE_MCP_SERVER_NAME } from '../bridge/mcp-bridge.js'
import type { McpToolBridge } from '../bridge/mcp-bridge.js'
import { throwIfAborted } from '../runtime/abort.js'
import type { CatalogStore } from './catalog-store.js'
import { AGY_ROUTING_ERROR, applySessionSelection, enforceDefaultAgentMode, findModelSelector } from './model-router.js'
import type { EvaluatedRecord, LiveSession, SessionCoordinator } from './session-coordinator.js'
import { routeBaseFingerprint, routeFingerprint, routeSystemFingerprint, systemMessagesDigest } from './session-reuse.js'
import type { SessionMapEntry } from './session-store.js'
import { isModelNotFoundErrorText } from './turn-runner.js'

const DEFAULT_MODEL_RECOVERY_COOLDOWN_MS = 60_000

export const AGY_ADAPTER_ERROR = {
  SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
} as const

export interface LifecycleLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface LifecycleAccountRef {
  id: string
  revision?: number
  home?: string
  dir?: string
}

export interface OpenedSessionPayload {
  configOptions?: readonly SessionConfigOption[] | null
  modes?: { currentModeId?: string; availableModes?: readonly { id: string }[] } | null
  models?: { availableModels?: readonly { modelId: string; name?: string; description?: string }[] | null } | null
}

export interface SessionLifecycleOptions {
  cwd: string
  bridge: McpToolBridge
  catalog: CatalogStore
  coordinator: SessionCoordinator
  handlers: AgentLinkHandlers
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal) => Promise<AgentLink>
  observeLink: (link: AgentLink) => void
  retireLink?: (link: AgentLink) => Promise<boolean | void>
  modelRecoveryCooldownMs?: number
  resolveAccount?: () => LifecycleAccountRef | undefined
  onTierObserved?: (tierName: string, account?: LifecycleAccountRef) => void
  onEphemeralSessionClosed?: (sessionId: string, account?: LifecycleAccountRef) => void
  log?: LifecycleLog
}

export interface NewSessionResult {
  link: AgentLink
  sessionId: string
  systemViaMeta: boolean
  configOptions?: readonly SessionConfigOption[]
}

export class SessionLifecycleService {
  readonly #options: SessionLifecycleOptions
  /** 按 `(account, model)` 记录最近一次触发进程退位自愈的污染链路与时间，防风暴且允许同污染链并发请求共享重试。 */
  readonly #recoveredBadLinkByKey = new Map<string, { readonly link: AgentLink; readonly at: number }>()
  /** 已被触发退位的污染链路集合，确保同链路并发兄弟请求可直接切到新进程重试而不误触冷却。 */
  readonly #retiredModelLinks = new WeakSet<AgentLink>()
  /** 跟踪在途的异步 `session/close`，防止 `releaseConversation` 后立刻同进程 `session/resume` 与关闭交错误杀。 */
  readonly #pendingCloses = new Map<string, Promise<void>>()

  constructor(options: SessionLifecycleOptions) {
    this.#options = options
  }

  /**
   * 针对上游模型目录残缺触发的进程级优雅退位守卫（Issue #15）：
   * - 若同一污染 `link` 已被并发兄弟请求退位，直接返回 `true` 允许本次请求切到新冷启进程重试；
   * - 若短冷却窗内已退位过旧进程且新进程仍缺同一模型，则拒绝循环重启防止进程风暴；
   * - 未注入 `retireLink` 时返回 `false` 保持原行为。
   */
  async tryRetireLinkForMissingModel(
    link: AgentLink,
    model: string,
    account: LifecycleAccountRef | undefined,
  ): Promise<boolean> {
    const retire = this.#options.retireLink
    if (!retire) return false
    if (this.#retiredModelLinks.has(link)) return true
    const cooldownMs = Math.max(0, this.#options.modelRecoveryCooldownMs ?? DEFAULT_MODEL_RECOVERY_COOLDOWN_MS)
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    const now = Date.now()
    const prev = this.#recoveredBadLinkByKey.get(key)
    if (prev?.link === link) return true
    if (prev && cooldownMs > 0 && now - prev.at < cooldownMs) {
      this.#options.log?.warn(
        `antigravity-acp: 模型 ${model} 在 ${Math.round((now - prev.at) / 1000)}s 前已触发过进程退位重建仍缺失，跳过重复重启以防进程风暴`,
      )
      return false
    }
    this.#retiredModelLinks.add(link)
    this.#recoveredBadLinkByKey.set(key, { link, at: now })
    if (this.#recoveredBadLinkByKey.size > 64) {
      const oldest = this.#recoveredBadLinkByKey.keys().next().value
      if (oldest !== undefined) this.#recoveredBadLinkByKey.delete(oldest)
    }
    await retire(link).catch(() => undefined)
    return true
  }

  clearModelRecoveryCooldown(model: string, account: LifecycleAccountRef | undefined): void {
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    this.#recoveredBadLinkByKey.delete(key)
  }

  observeSessionTier(meta: unknown, account: LifecycleAccountRef | undefined): void {
    const tierName = extractAntigravityTierName(meta)
    if (tierName) this.#options.onTierObserved?.(tierName, account)
  }

  closeSessionQuietly(link: AgentLink, sessionId: string | undefined): Promise<void> {
    if (!sessionId || link.closed) return Promise.resolve()
    const op = link.closeSession(sessionId).catch(() => undefined).finally(() => {
      if (this.#pendingCloses.get(sessionId) === op) this.#pendingCloses.delete(sessionId)
    })
    this.#pendingCloses.set(sessionId, op)
    return op
  }

  #closeSessionAndNotifyIfEphemeral(
    link: AgentLink,
    sessionId: string | undefined,
    ephemeral: boolean,
    account: LifecycleAccountRef | undefined,
  ): void {
    if (!sessionId) return
    const op = this.closeSessionQuietly(link, sessionId)
    if (ephemeral) {
      void op.finally(() => {
        this.#options.onEphemeralSessionClosed?.(sessionId, account)
      })
    }
  }

  /* ── 新建 / 恢复 / 分叉 ──────────────────────────────────────────── */

  async openNew(
    bridgeOwner: string,
    options: GenerateOptions,
    account: LifecycleAccountRef | undefined,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<NewSessionResult> {
    const link = await this.#options.getLink(this.#options.handlers, options.signal)
    this.#options.observeLink(link)
    throwIfAborted(options.signal)

    const tools = options.tools ?? []
    let bridgeBegun = false
    let sessionId: string | undefined
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      bridgeBegun = tools.length > 0

      // 仅显式 one-shot `options.system` 走 `_meta.antigravity.systemPrompt.append`。
      // 严禁将 DSH 主循环的前导 `role === 'system'` 提升进 `systemPrompt.append`（见 claims.md #39）。
      const systemViaMeta = Boolean(options.system) && link.supportsSystemPromptAppend()
      const session = await link.newSession({
        cwd: this.#options.cwd,
        mcpServers,
        _meta: buildSessionMeta({
          hasBridgeTools: mcpServers.length > 0,
          ...(systemViaMeta && options.system ? { systemAppend: options.system } : {}),
        }),
      }, { signal: options.signal })
      sessionId = session.sessionId
      this.observeSessionTier(session._meta, account)
      throwIfAborted(options.signal)

      if (await this.#shouldRetryMissingModel('session/new', attempt, link, avoidLink, session.configOptions, options.model, account)) {
        if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试')
        this.#closeSessionAndNotifyIfEphemeral(link, sessionId, options.purpose !== undefined, account)
        return await this.openNew(bridgeOwner, options, account, 1, link)
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId,
        response: session,
        options,
        authoritative: options.purpose === undefined,
      })
      return { link, sessionId, systemViaMeta, configOptions }
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) this.#options.coordinator.markLinkConfigDirty(link)
      if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '会话初始化失败')
      this.#closeSessionAndNotifyIfEphemeral(link, sessionId, options.purpose !== undefined, account)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && !options.signal?.aborted
        && await this.tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/new 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.openNew(bridgeOwner, options, account, 1, link)
      }
      throw error
    }
  }

  async resume(
    chatKey: string,
    bridgeOwner: string,
    entry: SessionMapEntry,
    options: GenerateOptions,
    promptTimeoutMs: number | undefined,
    account: LifecycleAccountRef | undefined,
    needsConfigUpdate = false,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<LiveSession> {
    const closing = this.#pendingCloses.get(entry.sessionId)
    if (closing) await closing
    const link = await this.#options.getLink(this.#options.handlers, options.signal)
    this.#options.observeLink(link)

    const tools = options.tools ?? []
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, 120_000)
      const response = await link.resumeSession({
        sessionId: entry.sessionId,
        cwd: this.#options.cwd,
        mcpServers,
        _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
      }, { signal: options.signal, timeoutMs })

      if (await this.#shouldRetryMissingModel('session/resume', attempt, link, avoidLink, response.configOptions, options.model, account)) {
        this.#options.bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试恢复')
        return await this.resume(chatKey, bridgeOwner, entry, options, promptTimeoutMs, account, needsConfigUpdate, 1, link)
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: entry.sessionId,
        response,
        options,
        authoritative: false,
      })
      this.#options.log?.info(
        `antigravity-acp: 已恢复 ACP 会话 session=${entry.sessionId} sent=${entry.sentCount}`
        + `${needsConfigUpdate ? `（原位切换配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}，免重放）` : ''}`,
      )
      return this.#options.coordinator.registerResumed({
        key: chatKey,
        entry,
        link,
        usesTools: tools.length > 0,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions,
        systemDigest: systemMessagesDigest(options.messages),
        accountId: account?.id,
        accountRevision: account?.revision,
      })
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) this.#options.coordinator.markLinkConfigDirty(link)
      this.#options.bridge.invalidateScope(bridgeOwner, '恢复失败')
      if (options.signal?.aborted) {
        this.#options.coordinator.drop(chatKey, false)
        throwIfAborted(options.signal)
      }
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/resume 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.resume(chatKey, bridgeOwner, entry, options, promptTimeoutMs, account, needsConfigUpdate, 1, link)
      }
      if (
        error instanceof LlmError
        && (error.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED || error.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH)
      ) {
        this.#options.coordinator.drop(chatKey, false)
        throw error
      }
      // 远端明确返回 `-32002`（会话不存在）时将磁盘映射标记为 `resetPending: true`（不删除条目），
      // 确保同进程重试及进程重启后均可安全走 `reset-fresh` 自愈而非永久锁死（Issue #23）；
      // 其余失败（Unknown model ID、超时、断链等）保留原有效磁盘映射以便后续 resume（Issue #15）。
      const notFound = isResourceNotFoundError(error)
      if (notFound) {
        this.#options.coordinator.markResetPending(chatKey, { entry, allowFreshRetry: true })
        await this.#options.coordinator.flushStore()
      } else {
        this.#options.coordinator.drop(chatKey, false)
      }
      const detail = notFound
        ? `远端 ACP 会话不存在或已失效（-32002）：${error instanceof Error ? error.message : String(error)}`
        : `session/resume 失败：${error instanceof Error ? error.message : String(error)}`
      throw LlmError.fromFailure({
        message: `无法接上原 ACP 会话（${detail}）。请新开会话后再试。`,
        code: AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
      })
    }
  }

  async fork(
    chatKey: string,
    bridgeOwner: string,
    parentEntry: EvaluatedRecord,
    options: GenerateOptions,
    promptTimeoutMs: number | undefined,
    account: LifecycleAccountRef | undefined,
    needsConfigUpdate = false,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<LiveSession | undefined> {
    const parentClosing = this.#pendingCloses.get(parentEntry.sessionId)
    if (parentClosing) {
      await parentClosing
      throwIfAborted(options.signal)
    }
    const link = await this.#options.getLink(this.#options.handlers, options.signal)
    this.#options.observeLink(link)

    const tools = options.tools ?? []
    let bridgeBegun = false
    let forkedSessionId: string | undefined
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      bridgeBegun = tools.length > 0

      const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, 120_000)
      const response = await link.forkSession({
        sessionId: parentEntry.sessionId,
        cwd: this.#options.cwd,
        mcpServers,
        _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
      }, { signal: options.signal, timeoutMs })
      forkedSessionId = response.sessionId
      throwIfAborted(options.signal)

      if (await this.#shouldRetryMissingModel('session/fork', attempt, link, avoidLink, response.configOptions, options.model, account)) {
        if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试分叉')
        void this.closeSessionQuietly(link, forkedSessionId)
        return await this.fork(chatKey, bridgeOwner, parentEntry, options, promptTimeoutMs, account, needsConfigUpdate, 1, link)
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: forkedSessionId,
        response,
        options,
        authoritative: false,
      })
      this.#options.log?.info(
        `antigravity-acp: 已免重放分叉 ACP 会话 parent=${parentEntry.sessionId} -> session=${forkedSessionId} sent=${parentEntry.sentCount}`
        + `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`,
      )
      return this.#options.coordinator.registerForked({
        key: chatKey,
        sessionId: forkedSessionId,
        parentEntry,
        link,
        usesTools: tools.length > 0,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions,
        systemDigest: systemMessagesDigest(options.messages),
        accountId: account?.id,
        accountRevision: account?.revision,
      })
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) this.#options.coordinator.markLinkConfigDirty(link)
      if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '分叉失败')
      void this.closeSessionQuietly(link, forkedSessionId)
      if (options.signal?.aborted) throwIfAborted(options.signal)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/fork 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.fork(chatKey, bridgeOwner, parentEntry, options, promptTimeoutMs, account, needsConfigUpdate, 1, link)
      }
      if (isResourceNotFoundError(error)) {
        this.#options.log?.warn('antigravity-acp: session/fork 父 ACP 会话已不存在（-32002），将回退到新会话冷重放')
        return undefined
      }
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY) {
        throw LlmError.fromFailure({ message: error.message, code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
      }
      throw error
    }
  }

  /**
   * 为一次性上下文压缩（`purpose === 'compaction'`）分叉只读临时 ACP 会话：
   * - 不挂载 MCP 桥工具（`mcpServers: []`），不写入 `SessionCoordinator` 内存表与 `sessions.json`；
   * - 重新注入 `_meta.antigravity.systemPrompt.append`（`session/fork` 不自动继承父会话 systemPrompt，见 claims #51）；
   * - 上游不支持 `session/fork` 或源会话已不存在（`-32002`）时返回 `undefined` 平滑回退冷重放，不触碰源会话映射。
   */
  async forkEphemeral(
    sourceSessionId: string,
    options: GenerateOptions,
    promptTimeoutMs: number | undefined,
    account: LifecycleAccountRef | undefined,
    needsConfigUpdate = false,
    forkMessageId?: string,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<NewSessionResult | undefined> {
    const link = await this.#options.getLink(this.#options.handlers, options.signal)
    this.#options.observeLink(link)
    if (!link.supportsForkSession()) {
      return undefined
    }
    throwIfAborted(options.signal)

    const pendingClose = this.#pendingCloses.get(sourceSessionId)
    if (pendingClose) {
      await pendingClose
      throwIfAborted(options.signal)
    }

    let forkedSessionId: string | undefined
    try {
      const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, 120_000)
      const systemViaMeta = Boolean(options.system && link.supportsSystemPromptAppend())
      const response = await link.forkSession({
        sessionId: sourceSessionId,
        cwd: this.#options.cwd,
        mcpServers: [],
        _meta: buildSessionMeta({
          hasBridgeTools: false,
          ...(systemViaMeta ? { systemAppend: options.system } : {}),
          ...(forkMessageId ? { forkMessageId } : {}),
        }),
      }, { signal: options.signal, timeoutMs })
      forkedSessionId = response.sessionId
      throwIfAborted(options.signal)

      if (await this.#shouldRetryMissingModel('session/fork', attempt, link, avoidLink, response.configOptions, options.model, account)) {
        this.#closeSessionAndNotifyIfEphemeral(link, forkedSessionId, true, account)
        return await this.forkEphemeral(sourceSessionId, options, promptTimeoutMs, account, needsConfigUpdate, forkMessageId, 1, link)
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: forkedSessionId,
        response,
        options,
        authoritative: false,
      })
      this.#options.log?.info(
        `antigravity-acp: 已为上下文压缩免重放分叉临时 ACP 会话 source=${sourceSessionId} -> session=${forkedSessionId}`
        + `${forkMessageId ? ` messageId=${forkMessageId}` : ''}`
        + `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`,
      )
      return {
        link,
        sessionId: forkedSessionId,
        systemViaMeta,
        configOptions,
      }
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) this.#options.coordinator.markLinkConfigDirty(link)
      this.#closeSessionAndNotifyIfEphemeral(link, forkedSessionId, true, account)
      if (options.signal?.aborted) throwIfAborted(options.signal)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: 压缩临时 session/fork 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.forkEphemeral(sourceSessionId, options, promptTimeoutMs, account, needsConfigUpdate, forkMessageId, 1, link)
      }
      const invalidForkPoint = forkMessageId !== undefined
        && error instanceof AgentLinkError
        && error.code === AGY_LINK_ERROR.AGENT_REFUSED
        && error.jsonRpc?.code === -32602
      if (
        isResourceNotFoundError(error)
        || invalidForkPoint
        || (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: 压缩临时 session/fork 不可用（${error instanceof Error ? error.message : String(error)}），将回退到冷重放摘要`,
        )
        return undefined
      }
      throw error
    }
  }

  /* ── 内部共享步骤 ────────────────────────────────────────────────── */

  async #prepareBridgeRegistration(
    tools: NonNullable<GenerateOptions['tools']>,
    bridgeOwner: string,
    signal?: AbortSignal,
  ): Promise<AcpMcpServer[]> {
    if (tools.length === 0) {
      this.#options.bridge.invalidateScope(bridgeOwner, '本轮未启用工具，作废旧工具作用域')
      return []
    }
    this.#options.bridge.beginRound(tools, bridgeOwner)
    if (!this.#options.bridge.listening) await this.#options.bridge.start()
    throwIfAborted(signal)
    return this.#options.bridge.acpRegistration(bridgeOwner)
  }

  async #shouldRetryMissingModel(
    opName: 'session/new' | 'session/resume' | 'session/fork',
    attempt: number,
    link: AgentLink,
    avoidLink: AgentLink | undefined,
    configOptions: readonly SessionConfigOption[] | null | undefined,
    model: string,
    account: LifecycleAccountRef | undefined,
  ): Promise<boolean> {
    if (attempt !== 0 || link === avoidLink || !isModelMissingFromConfigOptions(configOptions, model)) {
      return false
    }
    this.#options.coordinator.markLinkConfigDirtyIfModelMissing(link, configOptions)
    if (!await this.tryRetireLinkForMissingModel(link, model, account)) return false
    this.#options.log?.warn(
      `antigravity-acp: ${opName} 返回的模型列表缺失 ${model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
    )
    return true
  }

  async #syncOpenedSession(input: {
    link: AgentLink
    sessionId: string
    response: OpenedSessionPayload
    options: GenerateOptions
    authoritative: boolean
  }): Promise<readonly SessionConfigOption[] | undefined> {
    const { link, sessionId, response, options, authoritative } = input
    this.#options.catalog.observeConfigOptions(response.configOptions, { authoritative })
    this.#options.catalog.observeAvailableModels(response)
    const drifted = this.#options.coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
    if (authoritative && drifted > 0) {
      this.#options.log?.warn(`antigravity-acp: 观测到上游模型列表收缩，已标记同链路 ${drifted} 个会话下次复用前强制校准模型`)
    }
    const updated = await applySessionSelection({
      link,
      sessionId,
      configOptions: response.configOptions,
      model: options.model,
      effort: options.reasoningEffort,
      signal: options.signal,
      log: this.#options.log,
    })
    this.clearModelRecoveryCooldown(options.model, this.#options.resolveAccount?.())
    if (updated) this.#options.catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
    await enforceDefaultAgentMode({
      link,
      sessionId,
      modes: response.modes,
      signal: options.signal,
      log: this.#options.log,
    })
    return updated ?? response.configOptions ?? undefined
  }
}

export function isModelMissingFromConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  model: string,
): boolean {
  const selector = findModelSelector(configOptions)
  if (!selector || selector.options.length === 0) return false
  return !selector.options.some((opt) => opt.value === model)
}

/**
 * 构造 ACP `session/new` / `session/resume` / `session/fork` 的 `_meta`：
 * - 始终携带 `disableBuiltInTools: true`；
 * - 当挂载私有 DSH MCP 桥工具时，同时声明 `_meta.antigravity.eagerMcpServers: ['dsh-tools']`
 *   （适配 `agy 1.5.26+` 默认通过内置 `call_mcp_tool` 懒加载 MCP 工具的变化，
 *   与 `tools/list` 上的 `antigravity/alwaysLoad` 构成双保险；`agy 1.5.25` 实测兼容忽略该字段）；
 * - 仅显式 one-shot `options.system` 追加 `systemPrompt.append`。
 */
export function buildSessionMeta(options: {
  hasBridgeTools?: boolean
  systemAppend?: string
  forkMessageId?: string
} = {}): Record<string, unknown> {
  const antigravity: Record<string, unknown> = {}
  if (options.hasBridgeTools) {
    antigravity.eagerMcpServers = [BRIDGE_MCP_SERVER_NAME]
  }
  if (options.systemAppend) {
    antigravity.systemPrompt = { append: options.systemAppend }
  }
  return {
    disableBuiltInTools: true,
    ...(Object.keys(antigravity).length > 0 ? { antigravity } : {}),
    ...(options.forkMessageId
      ? { jetbrains: { air: { fork: { messageId: options.forkMessageId } } } }
      : {}),
  }
}

/** 提取 `agy 1.5.25+` `session/new` 响应中 `_meta.antigravity.tier.name` 套餐名。 */
export function extractAntigravityTierName(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const antigravity = (meta as { antigravity?: unknown }).antigravity
  if (!antigravity || typeof antigravity !== 'object') return undefined
  const tier = (antigravity as { tier?: unknown }).tier
  if (!tier || typeof tier !== 'object') return undefined
  const name = (tier as { name?: unknown }).name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}
