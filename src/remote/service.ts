/**
 * `remote.antigravity` 宿主 Typert RPC 服务。
 *
 * - 复用 `src/shared/rpc-contract.ts` 单一声明式契约（12 个一元方法 + `watchEvents` 实时事件流）；
 * - 复用 `src/shared/retry.ts` 的 HMR 冲突重试与 `src/storage/dir-lock.ts` 的按目录存储锁；
 * - 注意：Cordis Service 方法经 Proxy 调度，实例字段必须使用 TS `private` 而非 ES `#private`。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AccountsManager } from '../accounts/manager.js'
import { errorMessage } from '../core/guards.js'
import {
  type CliRun,
  fetchAgyConversationsSummary,
  fetchAgyUsage,
  maintainAgyConversations,
  QUOTA_CACHE_MS,
} from '../runtime/agy-cli.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { startConflictRetry } from '../shared/retry.js'
import {
  type AccountIdRequest,
  type AccountsResult,
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  type AntigravityEvent,
  type ImportRefreshTokenRequest,
  type InstallCliResult,
  type ListModelsRequest,
  type MaintainStorageRequest,
  type ModelsResult,
  PACKAGE_NAME,
  parseAccountIdRequest,
  parseImportRefreshTokenRequest,
  parseListModelsRequest,
  parseMaintainStorageRequest,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseSubmitCallbackRequest,
  type QuotaSnapshot,
  REMOTE_SERVICE_NAME,
  type ReadQuotaRequest,
  type StartLoginRequest,
  type StorageStatsResult,
  type SubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import {
  createStorageDirLock,
  defaultStorageDirLock,
  type StorageDirLock,
  withStorageDirLock,
} from '../storage/dir-lock.js'

export { createStorageDirLock, type StorageDirLock, withStorageDirLock }

interface TypertContribution {
  readonly package: string
  readonly face: 'host' | 'client'
  readonly schemas: readonly unknown[]
  readonly model: {
    readonly services: readonly unknown[]
    readonly events: readonly unknown[]
    readonly objects: readonly unknown[]
  }
  readonly invocations: readonly InvocationDescriptor[]
}

interface HostTypertRegistrar {
  register(contribution: TypertContribution): () => void | Promise<void>
}

function isRegistrar(value: unknown): value is HostTypertRegistrar {
  return typeof value === 'object' && value !== null && typeof (value as { register?: unknown }).register === 'function'
}

const REGISTER_RETRY_MS = 100
const REGISTER_RETRY_LIMIT = 300
const EVENT_QUEUE_MAX_BUFFERED = 64

export function registerAntigravityRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const candidate: unknown = scope.get('typert')
      if (!isRegistrar(candidate)) {
        ctx.logger?.warn?.('antigravity-acp: typert 服务不可用，remote.antigravity 未注册')
        return () => undefined
      }
      const registrar = candidate
      return startConflictRetry({
        intervalMs: REGISTER_RETRY_MS,
        maxAttempts: REGISTER_RETRY_LIMIT,
        unrefTimer: true,
        attempt: () => {
          const dispose = registrar.register({
            package: PACKAGE_NAME,
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
          })
          ctx.logger?.info?.(
            `antigravity-acp: 已注册 remote.${REMOTE_SERVICE_NAME}（${ANTIGRAVITY_REMOTE_INVOCATIONS.length} 个方法）`,
          )
          return dispose
        },
        release: (dispose) => dispose(),
        onFirstConflict: () => {
          ctx.logger?.info?.('antigravity-acp: remote.antigravity 暂被上一实例占用（HMR 重载中），等待其释放后补注册')
        },
        onExhausted: (error) => {
          ctx.logger?.warn?.('antigravity-acp: remote.antigravity 注册失败（重试次数已耗尽）', error)
        },
        onFatal: (error) => {
          ctx.logger?.warn?.('antigravity-acp: remote.antigravity 注册失败', error)
        },
      })
    }, 'antigravity-acp: remote registration')
  })
}

export interface AntigravityRemoteOptions {
  accounts: AccountsManager
  listModels: (force: boolean) => Promise<ModelsResult>
  installCli: () => Promise<InstallCliResult>
  resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  /** 从活跃 ACP `session/new` 的 `_meta.antigravity.tier.name` 补齐 `agy usage --json` 缺失的套餐名。 */
  readPlanName?: (accountId: string) => string | undefined
  /** 可选自定义按目录存储互斥锁；默认使用模块共享锁，与后台一次性会话清理串行互斥。 */
  storageLock?: StorageDirLock
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface QuotaCacheEntry {
  revision?: number
  quota?: QuotaSnapshot
  quotaAt?: number
  inflight?: Promise<QuotaSnapshot>
  inflightForced?: boolean
}

function storageError(message: string): StorageStatsResult {
  return { status: 'error', count: 0, totalSize: '0 B', message }
}

export class AntigravityRemoteService extends TypertRemoteService {
  private readonly _entries = new Map<string, QuotaCacheEntry>()
  private readonly _storageLock: StorageDirLock
  private readonly _eventListeners = new Set<(event: AntigravityEvent) => void>()
  private readonly _disposeController = new AbortController()
  private _installInflight: Promise<InstallCliResult> | undefined
  private readonly _options: AntigravityRemoteOptions

  constructor(ctx: Context, options: AntigravityRemoteOptions) {
    super(ctx, REMOTE_SERVICE_NAME)
    this._options = options
    this._storageLock = options.storageLock ?? defaultStorageDirLock
    const unsub = options.accounts.subscribe((event) => {
      if (event.kind === 'remove' || event.kind === 'login') {
        this.invalidateQuotaCache(event.accountId)
        this.emitEvent({ kind: 'quota-invalidated', accountId: event.accountId, timestamp: Date.now() })
      }
      this.emitEvent({ kind: 'accounts-changed', accountId: event.accountId, timestamp: Date.now() })
    })
    ctx.effect(() => () => {
      unsub()
      this._disposeController.abort()
      this._eventListeners.clear()
    })
  }

  /** 向所有已连接的 `watchEvents` 客户端广播状态变化事件。 */
  emitEvent(event: AntigravityEvent): void {
    for (const listener of this._eventListeners) {
      try {
        listener(event)
      } catch {
        // 隔离单订阅方异常，不影响其他客户端
      }
    }
  }

  /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
  invalidateQuotaCache(accountId?: string): void {
    if (accountId === undefined) {
      this._entries.clear()
      return
    }
    this._entries.delete(accountId)
  }

  /* ── 实时事件流 RPC（Typert mode: 'stream'） ─────────────────────── */

  async *watchEvents(signal?: AbortSignal): AsyncGenerator<AntigravityEvent, void, void> {
    const lifecycleSignal = signal
      ? AbortSignal.any([signal, this._disposeController.signal])
      : this._disposeController.signal
    if (lifecycleSignal.aborted) return
    const queue: AntigravityEvent[] = []
    let wake: (() => void) | undefined

    const push = (event: AntigravityEvent): void => {
      if (queue.length >= EVENT_QUEUE_MAX_BUFFERED) queue.shift()
      queue.push(event)
      const notify = wake
      wake = undefined
      notify?.()
    }

    const onAbort = (): void => {
      const notify = wake
      wake = undefined
      notify?.()
    }

    this._eventListeners.add(push)
    lifecycleSignal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!lifecycleSignal.aborted) {
        if (queue.length > 0) {
          const next = queue.shift()
          if (next) yield next
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    } finally {
      lifecycleSignal.removeEventListener('abort', onAbort)
      this._eventListeners.delete(push)
    }
  }

  /* ── 账号管理 RPC ────────────────────────────────────────────────── */

  async listAccounts(): Promise<AccountsResult> {
    await this._options.accounts.refreshSystemReady()
    return this.buildAccountsResult()
  }

  async startAccountLogin(request?: StartLoginRequest): Promise<AccountsResult> {
    const parsed = parseStartLoginRequest(request)
    const outcome = await this._options.accounts.startLogin(parsed)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async importAccountRefreshToken(request?: ImportRefreshTokenRequest): Promise<AccountsResult> {
    const parsed = parseImportRefreshTokenRequest(request)
    const outcome = await this._options.accounts.importRefreshToken(parsed)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async submitAccountCallback(request?: SubmitCallbackRequest): Promise<AccountsResult> {
    const parsed = parseSubmitCallbackRequest(request)
    const outcome = this._options.accounts.submitCallback(parsed.callbackUrl)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async cancelAccountLogin(): Promise<AccountsResult> {
    const outcome = await this._options.accounts.cancelLogin()
    this.emitEvent({ kind: 'auth-changed', timestamp: Date.now() })
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async activateAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = this._options.accounts.activate(parsed.id)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async removeAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = await this._options.accounts.remove(parsed.id)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  /* ── 模型与 CLI 安装 RPC ─────────────────────────────────────────── */

  async listModels(request?: ListModelsRequest): Promise<ModelsResult> {
    const parsed = parseListModelsRequest(request)
    return this._options.listModels(parsed?.force === true)
  }

  async installCli(): Promise<InstallCliResult> {
    if (this._installInflight) return this._installInflight
    const run = this._options.installCli()
    this._installInflight = run
    try {
      const result = await run
      if (result.installed) {
        this.emitEvent({ kind: 'accounts-changed', timestamp: Date.now() })
        this.emitEvent({ kind: 'models-changed', timestamp: Date.now() })
      }
      return result
    } finally {
      if (this._installInflight === run) this._installInflight = undefined
    }
  }

  /* ── CLI 会话磁盘存储统计与维护 RPC ──────────────────────────────── */

  async getStorageStats(): Promise<StorageStatsResult> {
    return this.getStorageStatsInternal(0)
  }

  private resolveStorageTarget():
    | {
        ok: true
        cli: { run: CliRun; cliPath: string }
        account: { id: string; home: string; system: boolean; revision: number }
        cliHome: string | undefined
      }
    | { ok: false; result: StorageStatsResult } {
    const cli = this._options.resolveCli?.()
    if (!cli) return { ok: false, result: storageError('未找到官方 agy CLI') }
    try {
      const account = this.resolveAccount()
      return { ok: true, cli, account, cliHome: account.system ? undefined : account.home }
    } catch (error) {
      return { ok: false, result: storageError(redactSensitiveText(errorMessage(error))) }
    }
  }

  private async getStorageStatsInternal(depth: number): Promise<StorageStatsResult> {
    const target = this.resolveStorageTarget()
    if (!target.ok) return target.result
    const { cli, account, cliHome } = target
    let lock = this._storageLock.lockFor(cliHome)
    while (lock.maintenanceCount > 0) {
      await lock.maintenanceTail
      try {
        const current = this.resolveAccount()
        if (current.id !== account.id) {
          if (depth < 1) return this.getStorageStatsInternal(depth + 1)
          break
        }
      } catch (error) {
        return storageError(redactSensitiveText(errorMessage(error)))
      }
      lock = this._storageLock.lockFor(cliHome)
    }
    if (lock.statsInflight) return lock.statsInflight as Promise<StorageStatsResult>
    const run = (async (): Promise<StorageStatsResult> => {
      try {
        const summary = await fetchAgyConversationsSummary(cli.run, cli.cliPath, cliHome)
        return {
          status: 'ok',
          count: summary.count,
          totalSize: summary.totalSize,
          ...(summary.backupsSize ? { backupsSize: summary.backupsSize } : {}),
        }
      } catch (error) {
        return storageError(redactSensitiveText(errorMessage(error)))
      }
    })()
    lock.statsInflight = run
    try {
      return await run
    } finally {
      if (lock.statsInflight === run) lock.statsInflight = undefined
      this._storageLock.prune(cliHome, lock)
    }
  }

  async maintainStorage(request?: MaintainStorageRequest): Promise<StorageStatsResult> {
    const parsed = parseMaintainStorageRequest(request)
    const target = this.resolveStorageTarget()
    if (!target.ok) return target.result
    const { cli, account, cliHome } = target
    try {
      return await this._storageLock.runExclusive(cliHome, async () => {
        const outcome = await maintainAgyConversations(cli.run, cli.cliPath, parsed.action, cliHome)
        this._options.log?.info(
          `antigravity-acp: 会话存储维护完成（action=${parsed.action}，账号=${account.id}，剩余=${outcome.summary.count}/${outcome.summary.totalSize}）`,
        )
        return {
          status: 'ok',
          count: outcome.summary.count,
          totalSize: outcome.summary.totalSize,
          ...(outcome.summary.backupsSize ? { backupsSize: outcome.summary.backupsSize } : {}),
          message: outcome.detail,
        }
      })
    } catch (error) {
      return storageError(redactSensitiveText(errorMessage(error)))
    }
  }

  /* ── 套餐额度 RPC ────────────────────────────────────────────────── */

  async readQuota(request?: ReadQuotaRequest): Promise<QuotaSnapshot> {
    return this.readQuotaInternal(request, 0)
  }

  private async readQuotaInternal(request: ReadQuotaRequest | undefined, depth: number): Promise<QuotaSnapshot> {
    const parsed = parseReadQuotaRequest(request)
    const requestedId = parsed?.accountId
    const account = this.resolveAccount(requestedId)
    const force = parsed?.force === true
    const entry = this.entryFor(account.id)

    while (entry.inflight) {
      const existing = entry.inflight
      if (!force || entry.inflightForced) {
        const result = await existing
        return this.finalizeQuota(result, parsed, requestedId, account.id, account.revision, depth)
      }
      await existing.catch(() => undefined)
    }

    const run = this.fetchQuotaForAccount(account, entry, force).finally(() => {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
      }
    })
    entry.inflight = run
    entry.inflightForced = force
    const result = await run
    return this.finalizeQuota(result, parsed, requestedId, account.id, account.revision, depth)
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private buildAccountsResult(message?: string): AccountsResult {
    const snap = this._options.accounts.snapshot()
    return { ...snap, cliInstalled: this.hasCli(), ...(message ? { message } : {}) }
  }

  private hasCli(): boolean {
    return this._options.resolveCli?.() !== undefined
  }

  private resolveAccount(id?: string): { id: string; home: string; system: boolean; revision: number } {
    const found = id ? this._options.accounts.resolve(id) : this._options.accounts.active()
    if (!found) throw new Error('账号不存在或已删除')
    return { id: found.id, home: found.home, system: found.system, revision: found.revision }
  }

  private entryFor(key: string): QuotaCacheEntry {
    let entry = this._entries.get(key)
    if (!entry) {
      entry = {}
      this._entries.set(key, entry)
    }
    return entry
  }

  private async finalizeQuota(
    result: QuotaSnapshot,
    request: ReadQuotaRequest | undefined,
    requestedId: string | undefined,
    accountId: string,
    accountRevision: number,
    depth: number,
  ): Promise<QuotaSnapshot> {
    if (requestedId === undefined) {
      const active = this._options.accounts.active()
      if ((active.id !== accountId || active.revision !== accountRevision) && depth < 2) {
        return this.readQuotaInternal(request, depth + 1)
      }
    } else {
      const resolved = this._options.accounts.resolve(requestedId)
      if (!resolved) throw new Error('账号不存在或已删除')
      if (resolved.revision !== accountRevision && depth < 2) {
        return this.readQuotaInternal(request, depth + 1)
      }
    }
    const plan = result.status === 'ok' && !result.plan ? this._options.readPlanName?.(accountId) : undefined
    const withPlan = plan ? { ...result, plan } : result
    return request?.model ? { ...withPlan, requestedModel: request.model } : withPlan
  }

  private async fetchQuotaForAccount(
    account: { id: string; home: string; system: boolean; revision: number },
    entry: QuotaCacheEntry,
    force: boolean,
  ): Promise<QuotaSnapshot> {
    const cli = this._options.resolveCli?.()
    this._options.log?.info(
      `antigravity-acp: 额度取数（账号=${account.id}，force=${force}，cli=${cli ? 'ready' : 'missing'}）`,
    )
    try {
      if (!cli) {
        return {
          status: 'error',
          updatedAt: new Date().toISOString(),
          groups: [],
          error: {
            code: 'cli-missing',
            message: '未找到官方 agy CLI：请先安装 agy CLI 或在「连接与高级」中配置 agyCliPath',
          },
        }
      }
      const now = Date.now()
      const sameRevision = entry.revision === account.revision
      const quotaCached =
        !force &&
        sameRevision &&
        entry.quota !== undefined &&
        entry.quotaAt !== undefined &&
        now - entry.quotaAt < QUOTA_CACHE_MS &&
        entry.quota.status === 'ok'

      if (quotaCached) return entry.quota!

      const cliHome = account.system ? undefined : account.home
      const freshQuota = await fetchAgyUsage(cli.run, cli.cliPath, cliHome)

      if (entry.revision === undefined || account.revision >= entry.revision) {
        entry.revision = account.revision
        if (freshQuota.status === 'ok') {
          entry.quota = freshQuota
          entry.quotaAt = now
          if (account.system) this._options.accounts.markSystemSignedIn?.()
        } else if (!sameRevision || !entry.quota || entry.quota.status !== 'ok') {
          entry.quota = freshQuota
          delete entry.quotaAt
        }
      }

      return freshQuota
    } catch (error) {
      const message = redactSensitiveText(errorMessage(error))
      this._options.log?.warn(`antigravity-acp: 额度取数失败（账号=${account.id}）：${message}`)
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: { code: 'request-failed', message },
      }
    }
  }
}
