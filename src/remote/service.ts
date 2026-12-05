/**
 * `remote.antigravity` 宿主 RPC 服务（v1.0 规范化接口）。
 *
 * 注意：Cordis Service 方法经 Proxy 调度，成员字段必须使用 TS `private` 而非 ES `#private`。
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
  parseAccountIdRequest,
  parseImportRefreshTokenRequest,
  parseListModelsRequest,
  parseMaintainStorageRequest,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseSubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import type {
  AccountIdRequest,
  AccountsResult,
  CreditsSnapshot,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  MaintainStorageRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  StartLoginRequest,
  StorageStatsResult,
  SubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import {
  fetchAgyConversationsSummary,
  fetchAgyCredits,
  fetchAgyUsage,
  maintainAgyConversations,
  QUOTA_CACHE_MS,
} from '../runtime/agy-cli.js'
import type { CliRun } from '../runtime/agy-cli.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { AccountsManager } from '../accounts/manager.js'

interface TypertContribution {
  readonly package: string
  readonly face: 'host' | 'client'
  readonly schemas: readonly unknown[]
  readonly model: { readonly services: readonly unknown[]; readonly events: readonly unknown[]; readonly objects: readonly unknown[] }
  readonly invocations: readonly InvocationDescriptor[]
}

interface HostTypertRegistrar {
  register(contribution: TypertContribution): () => void | Promise<void>
}

function isRegistrar(value: unknown): value is HostTypertRegistrar {
  return typeof value === 'object' && value !== null && typeof (value as { register?: unknown }).register === 'function'
}

/**
 * 注册 `remote.antigravity` Host 贡献。
 *
 * 若重载过程中短暂撞上上一实例尚未释放的 package face / endpoint 占用冲突
 * （`already registered`），做有界重试等待释放后补注册；对于其他真实错误
 * （例如契约校验失败、fiber 失活等），直接抛出避免插件处于“假活”状态。
 */
const REGISTER_RETRY_MS = 100
const REGISTER_RETRY_LIMIT = 300

function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already registered/i.test(message)
}

export function registerAntigravityRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const candidate: unknown = scope.get('typert')
      if (!isRegistrar(candidate)) {
        ctx.logger?.warn?.('antigravity-acp: typert 服务不可用，remote.antigravity 未注册')
        return () => undefined
      }
      const registrar = candidate
      let disposed = false
      let registered: (() => void | Promise<void>) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let attempts = 0

      const tryRegister = (): void => {
        if (disposed || registered !== undefined) return
        try {
          registered = registrar.register({
            package: PACKAGE_NAME,
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
          })
          ctx.logger?.info?.(`antigravity-acp: 已注册 remote.${REMOTE_SERVICE_NAME}（${ANTIGRAVITY_REMOTE_INVOCATIONS.length} 个方法）`)
        } catch (error) {
          if (!isAlreadyRegisteredError(error)) {
            ctx.logger?.warn?.('antigravity-acp: remote.antigravity 注册失败', error)
            throw error
          }
          attempts += 1
          if (attempts === 1) {
            ctx.logger?.info?.('antigravity-acp: remote.antigravity 暂被上一实例占用（HMR 重载中），等待其释放后补注册')
          }
          if (attempts >= REGISTER_RETRY_LIMIT) {
            ctx.logger?.warn?.('antigravity-acp: remote.antigravity 注册失败（重试次数已耗尽）', error)
            return
          }
          timer = setTimeout(tryRegister, REGISTER_RETRY_MS)
          timer.unref?.()
        }
      }

      tryRegister()

      return () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        const dispose = registered
        registered = undefined
        return dispose?.()
      }
    }, 'antigravity-acp: remote registration')
  })
}

export interface AntigravityRemoteOptions {
  accounts: AccountsManager
  listModels: (force: boolean) => Promise<ModelsResult>
  installCli: () => Promise<InstallCliResult>
  /** 可选：是否在查额度时附带运行 `agy --output-format json --print /credits`（默认关闭）。 */
  cliCreditsEnabled?: () => boolean
  resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface QuotaCacheEntry {
  revision?: number
  quota?: QuotaSnapshot
  quotaAt?: number
  credits?: CreditsSnapshot
  creditsAt?: number
  inflight?: Promise<QuotaSnapshot>
  inflightForced?: boolean
}

export class AntigravityRemoteService extends TypertRemoteService {
  private readonly _entries = new Map<string, QuotaCacheEntry>()
  private readonly _options: AntigravityRemoteOptions

  constructor(ctx: Context, options: AntigravityRemoteOptions) {
    super(ctx, REMOTE_SERVICE_NAME)
    this._options = options
    const unsub = options.accounts.subscribe((event) => {
      if (event.kind === 'remove' || event.kind === 'login') {
        this.invalidateQuotaCache(event.accountId)
      }
    })
    ctx.effect(() => unsub)
  }

  /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
  invalidateQuotaCache(accountId?: string): void {
    if (accountId === undefined) {
      this._entries.clear()
      return
    }
    this._entries.delete(accountId)
  }

  /* ── 账号管理 RPC ────────────────────────────────────────────────── */

  async listAccounts(): Promise<AccountsResult> {
    await this._options.accounts.refreshSystemReady()
    return this.buildAccountsResult()
  }

  async startAccountLogin(request?: StartLoginRequest): Promise<AccountsResult> {
    const parsed = parseStartLoginRequest(request)
    const outcome = await this._options.accounts.startLogin(parsed)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async importAccountRefreshToken(request?: ImportRefreshTokenRequest): Promise<AccountsResult> {
    const parsed = parseImportRefreshTokenRequest(request)
    const outcome = await this._options.accounts.importRefreshToken(parsed)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async submitAccountCallback(request?: SubmitCallbackRequest): Promise<AccountsResult> {
    const parsed = parseSubmitCallbackRequest(request)
    const outcome = this._options.accounts.submitCallback(parsed.callbackUrl)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async cancelAccountLogin(): Promise<AccountsResult> {
    const outcome = await this._options.accounts.cancelLogin()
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
    this.invalidateQuotaCache(parsed.id)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  /* ── 模型与 CLI 安装 RPC ─────────────────────────────────────────── */

  async listModels(request?: ListModelsRequest): Promise<ModelsResult> {
    const parsed = parseListModelsRequest(request)
    return this._options.listModels(parsed?.force === true)
  }

  async installCli(): Promise<InstallCliResult> {
    return this._options.installCli()
  }

  /* ── CLI 会话磁盘存储统计与维护 RPC ──────────────────────────────── */

  async getStorageStats(): Promise<StorageStatsResult> {
    const cli = this._options.resolveCli?.()
    if (!cli) {
      return { status: 'error', count: 0, totalSize: '0 B', message: '未找到官方 agy CLI' }
    }
    try {
      const account = this.resolveAccount()
      const cliHome = account.system ? undefined : account.home
      const summary = await fetchAgyConversationsSummary(cli.run, cli.cliPath, cliHome)
      return {
        status: 'ok',
        count: summary.count,
        totalSize: summary.totalSize,
        ...(summary.backupsSize ? { backupsSize: summary.backupsSize } : {}),
      }
    } catch (error) {
      return {
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  async maintainStorage(request?: MaintainStorageRequest): Promise<StorageStatsResult> {
    const parsed = parseMaintainStorageRequest(request)
    const cli = this._options.resolveCli?.()
    if (!cli) {
      return { status: 'error', count: 0, totalSize: '0 B', message: '未找到官方 agy CLI' }
    }
    try {
      const account = this.resolveAccount()
      const cliHome = account.system ? undefined : account.home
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
    } catch (error) {
      return {
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  /* ── 套餐额度与 AI Credits RPC ───────────────────────────────────── */

  async readQuota(request?: ReadQuotaRequest): Promise<QuotaSnapshot> {
    const parsed = parseReadQuotaRequest(request)
    const requestedId = parsed?.accountId
    const account = this.resolveAccount(requestedId)
    const creditsOn = this._options.cliCreditsEnabled?.() === true
    const force = parsed?.force === true
    const entry = this.entryFor(account.id)

    while (entry.inflight) {
      const existing = entry.inflight
      if (!force || entry.inflightForced) {
        const result = await existing
        return this.finalizeQuota(result, parsed, requestedId, account.id)
      }
      await existing.catch(() => undefined)
    }

    const run = this.fetchQuotaForAccount(account, creditsOn, entry, force)
    entry.inflight = run
    entry.inflightForced = force
    try {
      const result = await run
      return await this.finalizeQuota(result, parsed, requestedId, account.id)
    } finally {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
      }
    }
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
  ): Promise<QuotaSnapshot> {
    if (requestedId === undefined && this._options.accounts.active().id !== accountId) {
      return this.readQuota(request)
    }
    return request?.model ? { ...result, requestedModel: request.model } : result
  }

  private async fetchQuotaForAccount(
    account: { id: string; home: string; system: boolean; revision: number },
    creditsOn: boolean,
    entry: QuotaCacheEntry,
    force: boolean,
  ): Promise<QuotaSnapshot> {
    const cli = this._options.resolveCli?.()
    this._options.log?.info(
      `antigravity-acp: 额度取数（账号=${account.id}，force=${force}，credits=${creditsOn}，cli=${cli ? 'ready' : 'missing'}）`,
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
      const quotaCached = !force && sameRevision && entry.quota !== undefined && entry.quotaAt !== undefined
        && now - entry.quotaAt < QUOTA_CACHE_MS && entry.quota.status === 'ok'
      const creditsCached = !creditsOn
        ? true
        : (!force && sameRevision && entry.credits !== undefined && entry.creditsAt !== undefined
            && now - entry.creditsAt < QUOTA_CACHE_MS && entry.credits.status !== 'error')

      const disabledCredits: CreditsSnapshot = {
        status: 'unavailable',
        updatedAt: new Date(now).toISOString(),
        error: { code: 'cli-disabled', message: '未开启 cliCreditsEnabled，不查询 AI Credits' },
      }

      if (quotaCached && creditsCached) {
        return { ...entry.quota!, credits: creditsOn ? entry.credits : disabledCredits }
      }

      const cliHome = account.system ? undefined : account.home
      const [freshQuota, freshCredits] = await Promise.all([
        quotaCached
          ? Promise.resolve(entry.quota!)
          : fetchAgyUsage(cli.run, cli.cliPath, cliHome),
        !creditsOn
          ? Promise.resolve(disabledCredits)
          : creditsCached
            ? Promise.resolve(entry.credits!)
            : fetchAgyCredits(cli.run, cli.cliPath, cliHome),
      ])

      entry.revision = account.revision
      if (freshQuota.status === 'ok') {
        entry.quota = freshQuota
        if (!quotaCached) entry.quotaAt = now
      } else if (!sameRevision || !entry.quota || entry.quota.status !== 'ok') {
        entry.quota = freshQuota
        delete entry.quotaAt
      }

      if (creditsOn) {
        if (freshCredits.status !== 'error') {
          entry.credits = freshCredits
          if (!creditsCached) entry.creditsAt = now
        } else if (!sameRevision || !entry.credits || entry.credits.status === 'error') {
          entry.credits = freshCredits
          delete entry.creditsAt
        }
      }

      return { ...freshQuota, credits: freshCredits }
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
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
