/**
 * 多账号管理器：系统账号（原生 ~/.gemini 与系统钥匙串，完全不碰凭据）+
 * 隔离账号（官方 `--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）。
 *
 * 合规边界（Issue #7 / ToS §6）：
 * - 常规登录全部走官方 `agy acp --login`，由 `agy` 自身换发并写入凭据，插件零接触凭据文件；
 * - 账号状态与邮箱全部通过官方 `agy acp --log-file` 探测，不读凭据文件、不调系统钥匙串；
 * - RT 导入仅写入不含 `client_id`/`client_secret` 的过期种子文件，随即交由官方 `agy` 自身刷新校验；
 * - 登录/导入全程采用 `.dsh-isolation-unverified` fail-closed 隔离自证。
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { redactSensitiveText } from '../runtime/redact.js'
import type { AgyAuthDriver, AgyInteractiveLoginSession } from './agy-auth-driver.js'
import {
  clearIsolationUnverified,
  ensureAccountSubdirs,
  hasIsolatedStoreFile,
  hasUpdatedIsolatedStoreFile,
  hasVerifiedIsolatedSignIn,
  markIsolationUnverified,
  snapshotIsolatedStoreFiles,
  writeRefreshTokenSeed,
} from './isolation.js'
import type { StoreFileStat } from './isolation.js'
import { accountsFilePath } from './paths.js'
import { accountDirFor, isValidAccountId, loadAccountsFile, saveAccountsFile } from './store.js'
import type { AccountsFile } from './store.js'
import {
  SYSTEM_ACCOUNT_ALIAS,
  SYSTEM_ACCOUNT_ID,
  type AccountAuthView,
  type AccountRecord,
  type AccountView,
  type ResolvedAccount,
} from './types.js'

export interface AccountsSnapshot {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
}

export interface AccountActionResult {
  snapshot: AccountsSnapshot
  message: string
}

export interface AccountsManagerOptions {
  baseDir: string
  homeDir?: string
  now?: () => number
  randomId?: () => string
  /** 官方 `agy` 登录与登录态探测驱动；未注入时仅能管理已有目录与切换账号。 */
  authDriver?: AgyAuthDriver
  openBrowser?: (url: string) => Promise<boolean>
  loginTimeoutMs?: number
  /**
   * 替换（relogin）或删除隔离账号目录前的退位钩子：
   * 由宿主负责将持有该账号目录句柄的常驻 ACP 进程优雅退位并等待进程退出，
   * 避免 Windows 下 `EPERM/EBUSY` 导致替换失败或静默残留凭据目录。
   */
  beforeReplaceOrRemoveAccountDir?: (accountId: string) => Promise<void>
  onChange?: () => void
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface LoginTarget {
  kind: 'add' | 'relogin'
  id: string
  alias?: string
  staging?: string
  home: string
}

interface ActiveLogin {
  target: LoginTarget
  workDir: string
  session: AgyInteractiveLoginSession
  cancelled: boolean
}

interface PendingLoginStart {
  readonly target: LoginTarget
  readonly abort: AbortController
  cancelled: boolean
}

interface ActiveImport {
  readonly target: LoginTarget
  cancelled: boolean
}

const AUTH_TERMINAL_RESET_MS = 15_000
const SYSTEM_PROBE_CACHE_MS = 60_000

function readRefreshTokenField(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const nested = record.token && typeof record.token === 'object' && !Array.isArray(record.token)
    ? (record.token as Record<string, unknown>)
    : undefined
  for (const candidate of [
    record.refresh_token,
    record.refreshToken,
    nested?.refresh_token,
    nested?.refreshToken,
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return undefined
}

/**
 * 从用户输入提取 refresh_token：支持裸 token 字符串、`refresh_token=...` 键值行，
 * 以及包含 `refresh_token` / `refreshToken`（含嵌套 `token.{...}`）的 JSON 文本。
 */
export function extractRefreshTokenInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('请输入有效的 refresh_token')
  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error('JSON 格式不合法，无法解析 refresh_token')
    }
    const token = readRefreshTokenField(parsed)
    if (!token) throw new Error('JSON 中未找到 refresh_token 字段')
    return token
  }
  const kvMatch = /^refresh_token\s*[:=]\s*["']?([^\s"']+)["']?$/i.exec(trimmed)
  const candidate = kvMatch?.[1] ?? trimmed
  if (/\s/.test(candidate) || candidate.length < 8) {
    throw new Error('refresh_token 格式不合法（请粘贴纯 token 或完整 JSON）')
  }
  return candidate
}

export interface AccountChangeEvent {
  readonly kind: 'activate' | 'remove' | 'login'
  readonly accountId: string
}

export class AccountsManager {
  private file: AccountsFile
  private auth: AccountAuthView = { phase: 'idle' }
  private login: ActiveLogin | undefined
  private startingLogin: PendingLoginStart | undefined
  private importing: ActiveImport | undefined
  private authReset?: ReturnType<typeof setTimeout>
  private disposed = false
  private systemProbedReady = false
  private systemEmail: string | undefined
  private systemCheckedAt = 0
  private systemProbeInflight?: Promise<boolean>
  private lastDiskSig: string | undefined
  private readonly revisions = new Map<string, number>()
  private readonly knownIds = new Set<string>()
  private readonly changeListeners = new Set<(event: AccountChangeEvent) => void>()
  private readonly baseDir: string
  private readonly homeDir: string
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly authDriver: AgyAuthDriver | undefined
  private readonly openBrowser: AccountsManagerOptions['openBrowser']
  private readonly loginTimeoutMs: number
  private readonly beforeReplaceOrRemoveAccountDir: AccountsManagerOptions['beforeReplaceOrRemoveAccountDir']
  private readonly onChange: (() => void) | undefined
  private readonly log: AccountsManagerOptions['log']

  constructor(options: AccountsManagerOptions) {
    this.baseDir = options.baseDir
    this.homeDir = options.homeDir ?? homedir()
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? (() => `acc_${this.now()}_${randomBytes(4).toString('hex')}`)
    this.authDriver = options.authDriver
    this.openBrowser = options.openBrowser
    this.loginTimeoutMs = options.loginTimeoutMs ?? 300_000
    this.beforeReplaceOrRemoveAccountDir = options.beforeReplaceOrRemoveAccountDir
    this.onChange = options.onChange
    this.log = options.log
    this.file = loadAccountsFile(this.baseDir)
    this.lastDiskSig = this.readDiskSig()
    for (const row of this.file.accounts) this.knownIds.add(row.id)
    this.cleanupStagingDirs()
  }

  /** 订阅账号激活、删除或重登事件（返回退订函数），供额度缓存等联动失效。 */
  subscribe(listener: (event: AccountChangeEvent) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  /**
   * 异步探测系统账号是否已通过本机官方 `agy` 登录（带 TTL 缓存与并发去重）。
   * 绝不打开凭据文件、不调系统钥匙串命令；文件元数据命中时立即返回 `true`。
   */
  async refreshSystemReady(force = false): Promise<boolean> {
    const filePresent = hasIsolatedStoreFile(this.homeDir)
    if (filePresent) {
      this.systemProbedReady = true
      if (!force && (this.systemEmail || !this.authDriver)) {
        this.systemCheckedAt = this.now()
        return true
      }
    }
    if (!this.authDriver) {
      this.systemProbedReady = filePresent
      if (!filePresent) this.systemEmail = undefined
      return filePresent
    }
    if (!force && this.systemCheckedAt > 0 && this.now() - this.systemCheckedAt < SYSTEM_PROBE_CACHE_MS) {
      return this.isSystemReady()
    }
    if (this.systemProbeInflight) return this.systemProbeInflight
    const probe = (async () => {
      try {
        const outcome = await this.authDriver!.probeAccountStatus({})
        const hasStore = hasIsolatedStoreFile(this.homeDir)
        this.systemProbedReady = outcome.signedIn || hasStore
        if (outcome.email) {
          this.systemEmail = outcome.email
        } else if (!outcome.signedIn && !hasStore) {
          this.systemEmail = undefined
        }
      } catch (error) {
        this.log?.warn?.('antigravity-acp: 系统账号登录态探测失败', error)
        this.systemProbedReady = hasIsolatedStoreFile(this.homeDir)
      } finally {
        this.systemCheckedAt = this.now()
      }
      return this.systemProbedReady
    })()
    this.systemProbeInflight = probe
    try {
      return await probe
    } finally {
      if (this.systemProbeInflight === probe) this.systemProbeInflight = undefined
    }
  }

  snapshot(): AccountsSnapshot {
    this.syncFromDisk()
    const activeId = this.activeRecordId()
    const system: AccountView = {
      id: SYSTEM_ACCOUNT_ID,
      alias: SYSTEM_ACCOUNT_ALIAS,
      ...(this.systemEmail ? { email: this.systemEmail } : {}),
      system: true,
      active: activeId === SYSTEM_ACCOUNT_ID,
      ready: this.isSystemReady(),
      createdAt: 0,
    }
    const isolated: AccountView[] = this.file.accounts.map((row) => ({
      id: row.id,
      alias: row.alias,
      ...(row.email ? { email: row.email } : {}),
      system: false,
      active: activeId === row.id,
      ready: row.dir ? hasVerifiedIsolatedSignIn(row.dir) : false,
      createdAt: row.createdAt,
    }))
    return {
      accounts: [system, ...isolated],
      activeAccountId: activeId,
      auth: { ...this.auth },
    }
  }

  active(): ResolvedAccount {
    this.syncFromDisk()
    const id = this.activeRecordId()
    return this.resolve(id) ?? this.systemResolved()
  }

  resolve(id: string): ResolvedAccount | undefined {
    this.syncFromDisk()
    if (id === SYSTEM_ACCOUNT_ID) return this.systemResolved()
    const found = this.file.accounts.find((row) => row.id === id)
    if (!found || !found.dir) return undefined
    return {
      id: found.id,
      alias: found.alias,
      system: false,
      home: found.dir,
      dir: found.dir,
      revision: this.revisions.get(found.id) ?? 0,
    }
  }

  async startLogin(input: { mode: 'add' | 'relogin'; id?: string; alias?: string }): Promise<AccountActionResult> {
    this.syncFromDisk()
    if (this.disposed) throw new Error('账号服务已卸载')
    if (this.login || this.startingLogin || this.importing) {
      throw new Error('已有一条登录流程在进行中；请先完成或取消当前登录')
    }
    const driver = this.requireAuthDriver()

    let target: LoginTarget
    if (input.mode === 'relogin') {
      const id = input.id?.trim() ?? ''
      if (id === SYSTEM_ACCOUNT_ID) throw new Error('系统账号使用本机官方 CLI 登录态，请在终端执行 agy acp --login')
      const record = this.file.accounts.find((row) => row.id === id)
      if (!record || !record.dir) throw new Error('账号不存在或已删除')
      const staging = join(this.baseDir, `.staging-login-${record.id}-${this.now()}`)
      target = { kind: 'relogin', id: record.id, alias: record.alias, staging, home: record.dir }
    } else {
      const id = this.randomId()
      if (!isValidAccountId(id)) throw new Error('生成的账号标识不合法')
      const finalDir = accountDirFor(this.baseDir, id)
      const staging = join(this.baseDir, `.staging-${id}`)
      const alias = input.alias?.trim().slice(0, 80) || undefined
      target = { kind: 'add', id, ...(alias ? { alias } : {}), staging, home: finalDir }
    }

    const workDir = target.staging as string
    // 在首个 await 前同步占位，杜绝并发 startLogin / importRefreshToken 双开登录进程，
    // 并让启动等待期间的 cancelLogin / remove / dispose 能可靠中止后续流程。
    const pendingStart: PendingLoginStart = { target, abort: new AbortController(), cancelled: false }
    this.startingLogin = pendingStart
    this.setAuth({ phase: 'preparing', message: '正在启动官方 agy 登录流程…', accountId: target.id, startedAt: this.now() })

    let session: AgyInteractiveLoginSession
    let beforeStore: ReadonlyMap<string, StoreFileStat>
    try {
      ensureAccountSubdirs(workDir)
      beforeStore = snapshotIsolatedStoreFiles(workDir)
      markIsolationUnverified(workDir)
      session = await driver.startInteractiveLogin({
        accountDir: workDir,
        timeoutMs: this.loginTimeoutMs,
        signal: pendingStart.abort.signal,
      })
    } catch (error) {
      if (this.startingLogin === pendingStart) this.startingLogin = undefined
      void this.removePathQuietly(target.staging)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!pendingStart.cancelled && !this.disposed) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
      }
      throw new Error(message)
    }

    if (this.startingLogin === pendingStart) this.startingLogin = undefined
    if (pendingStart.cancelled || this.disposed) {
      session.cancel()
      void this.removePathQuietly(target.staging)
      throw new Error(this.disposed ? '账号服务已卸载' : '登录已取消')
    }

    const active: ActiveLogin = {
      target,
      workDir,
      session,
      cancelled: false,
    }
    this.login = active

    const opened = await this.openBrowser?.(session.authUrl).catch(() => false)
    if (active.cancelled || this.disposed || this.login !== active) {
      return {
        snapshot: this.snapshot(),
        message: this.auth.message ?? '已取消登录',
      }
    }
    this.setAuth({
      phase: 'waiting',
      message: opened
        ? '已打开浏览器，请在页面完成 Google 授权并粘贴回调地址或授权码…'
        : '请点击授权链接在浏览器完成登录，再将回调页面 URL 或授权码粘贴到下方提交',
      authUrl: session.authUrl,
      accountId: target.id,
      startedAt: this.auth.startedAt,
    })

    void this.finishLogin(active, beforeStore)
    return {
      snapshot: this.snapshot(),
      message: this.auth.message ?? '等待 Google 授权…',
    }
  }

  submitCallback(callbackUrl: string): AccountActionResult {
    if (!this.login) throw new Error('当前没有等待中的登录流程')
    this.login.session.submitCode(callbackUrl)
    this.setAuth({
      phase: 'exchanging',
      message: '已提交授权码，官方 agy 正在完成登录…',
      authUrl: this.auth.authUrl,
      accountId: this.login.target.id,
      startedAt: this.auth.startedAt,
    })
    return { snapshot: this.snapshot(), message: '已提交给官方 agy，正在完成登录…' }
  }

  /**
   * 通过 refresh_token 导入隔离账号（无 `client_secret` / 无插件直连 Google OAuth）：
   * 仅向暂存目录写入最小过期种子文件 → 拉起官方 `agy` 自身完成刷新校验并落盘 →
   * 从临时 `--log-file` 读取邮箱 → 隔离自证通过后原子提交账号目录。
   */
  async importRefreshToken(input: {
    mode?: 'add' | 'relogin'
    id?: string
    alias?: string
    refreshToken: string
  }): Promise<AccountActionResult> {
    this.syncFromDisk()
    if (this.disposed) throw new Error('账号服务已卸载')
    if (this.login || this.startingLogin || this.importing) {
      throw new Error('已有一条登录流程在进行中；请先完成或取消当前登录')
    }
    const driver = this.requireAuthDriver()
    const refreshToken = extractRefreshTokenInput(input.refreshToken)
    const mode = input.mode ?? 'add'

    let target: LoginTarget
    if (mode === 'relogin') {
      const id = input.id?.trim() ?? ''
      if (id === SYSTEM_ACCOUNT_ID) throw new Error('系统账号使用本机官方 CLI 登录态，不支持通过 RT 覆盖')
      const record = this.file.accounts.find((row) => row.id === id)
      if (!record || !record.dir) throw new Error('账号不存在或已删除')
      const staging = join(this.baseDir, `.staging-rt-${record.id}-${this.now()}`)
      target = { kind: 'relogin', id: record.id, alias: record.alias, staging, home: record.dir }
    } else {
      const id = this.randomId()
      if (!isValidAccountId(id)) throw new Error('生成的账号标识不合法')
      const finalDir = accountDirFor(this.baseDir, id)
      const staging = join(this.baseDir, `.staging-rt-${id}`)
      const alias = input.alias?.trim().slice(0, 80) || undefined
      target = { kind: 'add', id, ...(alias ? { alias } : {}), staging, home: finalDir }
    }

    const staging = target.staging as string
    const currentImport: ActiveImport = { target, cancelled: false }
    this.importing = currentImport
    this.setAuth({ phase: 'exchanging', message: '正在交由官方 agy 验证并刷新 refresh_token…', accountId: target.id, startedAt: this.now() })

    let movedToTarget = false
    const ensureImportStillActive = (): void => {
      if (this.disposed) throw new Error('插件已停止，导入已取消')
      if (currentImport.cancelled || this.importing !== currentImport) {
        throw new Error('导入已取消')
      }
      if (target.kind === 'relogin') {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          throw new Error('目标账号已删除，导入已取消')
        }
      }
    }

    try {
      ensureAccountSubdirs(staging)
      markIsolationUnverified(staging)
      await writeRefreshTokenSeed(staging, refreshToken)
      ensureImportStillActive()

      const probe = await driver.probeAccountStatus({ accountDir: staging, timeoutMs: 25_000 })
      ensureImportStillActive()
      if (!probe.signedIn) {
        throw new Error(
          probe.error
            ? `官方 agy 无法使用该 refresh_token 登录：${probe.error}`
            : 'refresh_token 无效、已过期，或不属于官方 Antigravity 客户端',
        )
      }
      if (!hasIsolatedStoreFile(staging)) {
        throw new Error('官方 agy 未在隔离目录保存登录态，已中止导入以保护系统登录')
      }
      clearIsolationUnverified(staging)

      if (target.kind === 'add') {
        // 将可能长达 20s 的系统账号探测提前到 replaceAccountDir 之前，避免等待期间取消/卸载时已污染目标目录。
        if (this.activeRecordId() === SYSTEM_ACCOUNT_ID && !hasIsolatedStoreFile(this.homeDir) && this.authDriver) {
          await this.refreshSystemReady(true)
          ensureImportStillActive()
        }
      } else {
        // relogin 替换目录前先递增修订号并触发退位钩子，等待持有旧目录句柄的 ACP 进程退出。
        this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
        await this.runBeforeReplaceOrRemoveAccountDir(target.id)
        ensureImportStillActive()
      }

      await this.replaceAccountDir(staging, target.home)
      movedToTarget = true
      ensureImportStillActive()

      let autoActivated = false
      if (target.kind === 'add') {
        autoActivated = this.commitNewAccount(target, target.home, probe.email)
      } else {
        this.syncFromDisk()
        const record = this.file.accounts.find((row) => row.id === target.id)
        if (!record) throw new Error('目标账号已删除，导入已取消')
        if (probe.email) record.email = probe.email
        this.persist()
      }

      this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      const doneMessage = autoActivated
        ? 'RT 导入成功（已由官方 agy 校验），已切换到该账号'
        : 'RT 导入成功（已由官方 agy 校验）；点「使用此账号」切换'
      this.setAuth({ phase: 'done', message: doneMessage, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
      return { snapshot: this.snapshot(), message: doneMessage }
    } catch (error) {
      await this.removePathQuietly(staging)
      if (movedToTarget) {
        if (target.kind === 'add') {
          await this.removePathQuietly(target.home)
        } else {
          this.syncFromDisk()
          if (!this.file.accounts.some((row) => row.id === target.id)) {
            await this.removePathQuietly(target.home)
          }
        }
      }
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!this.disposed && !currentImport.cancelled && this.importing === currentImport) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
        this.log?.warn?.('antigravity-acp: RT 导入失败', message)
      }
      throw new Error(message)
    } finally {
      if (this.importing === currentImport) this.importing = undefined
    }
  }

  async cancelLogin(): Promise<AccountActionResult> {
    const active = this.login
    if (active) {
      active.cancelled = true
      this.login = undefined
      active.session.cancel()
      void this.removePathQuietly(active.target.staging)
      this.setAuth({ phase: 'cancelled', message: '已取消登录', accountId: active.target.id })
      return { snapshot: this.snapshot(), message: '已取消登录' }
    }
    const starting = this.startingLogin
    if (starting) {
      starting.cancelled = true
      this.startingLogin = undefined
      starting.abort.abort()
      void this.removePathQuietly(starting.target.staging)
      this.setAuth({ phase: 'cancelled', message: '已取消登录', accountId: starting.target.id })
      return { snapshot: this.snapshot(), message: '已取消登录' }
    }
    const imp = this.importing
    if (imp) {
      imp.cancelled = true
      this.importing = undefined
      void this.removePathQuietly(imp.target.staging)
      this.setAuth({ phase: 'cancelled', message: '已取消登录', accountId: imp.target.id })
      return { snapshot: this.snapshot(), message: '已取消登录' }
    }
    return { snapshot: this.snapshot(), message: '当前没有进行中的登录' }
  }

  activate(id: string): AccountActionResult {
    this.syncFromDisk()
    if (id !== SYSTEM_ACCOUNT_ID) {
      const record = this.file.accounts.find((row) => row.id === id)
      if (!record) throw new Error('账号不存在或已删除')
    }
    this.file.activeAccountId = id
    this.persist()
    this.emitChange({ kind: 'activate', accountId: id })
    return { snapshot: this.snapshot(), message: '已切换当前账号（将在下次连接时生效）' }
  }

  async remove(id: string): Promise<AccountActionResult> {
    if (id === SYSTEM_ACCOUNT_ID) throw new Error('系统账号不可删除')
    this.syncFromDisk()
    const index = this.file.accounts.findIndex((row) => row.id === id)
    if (index < 0) throw new Error('账号不存在或已删除')
    let stagingToClean: string | undefined
    if (this.login?.target.id === id) {
      const active = this.login
      active.cancelled = true
      this.login = undefined
      active.session.cancel()
      stagingToClean = active.target.staging
      this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: id })
    } else if (this.startingLogin?.target.id === id) {
      const starting = this.startingLogin
      starting.cancelled = true
      this.startingLogin = undefined
      starting.abort.abort()
      stagingToClean = starting.target.staging
      this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: id })
    } else if (this.importing?.target.id === id) {
      const imp = this.importing
      imp.cancelled = true
      this.importing = undefined
      stagingToClean = imp.target.staging
      this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: id })
    }
    const [removed] = this.file.accounts.splice(index, 1)
    if (this.file.activeAccountId === id) {
      this.file.activeAccountId = SYSTEM_ACCOUNT_ID
    }
    this.persist()
    this.revisions.delete(id)
    if (stagingToClean) await this.removePathQuietly(stagingToClean)
    await this.runBeforeReplaceOrRemoveAccountDir(id)
    await this.removePathQuietly(removed?.dir)
    this.emitChange({ kind: 'remove', accountId: id })
    return { snapshot: this.snapshot(), message: `已删除账号「${removed?.alias ?? id}」` }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.authReset) { clearTimeout(this.authReset); this.authReset = undefined }
    const starting = this.startingLogin
    this.startingLogin = undefined
    if (starting) {
      starting.cancelled = true
      starting.abort.abort()
      await this.removePathQuietly(starting.target.staging)
    }
    const active = this.login
    this.login = undefined
    if (active) {
      active.cancelled = true
      active.session.cancel()
      await this.removePathQuietly(active.target.staging)
    }
    const imp = this.importing
    this.importing = undefined
    if (imp) {
      imp.cancelled = true
      await this.removePathQuietly(imp.target.staging)
    }
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private removePathQuietly(path: string | undefined): Promise<void> {
    if (!path) return Promise.resolve()
    return rm(path, { recursive: true, force: true }).catch(() => undefined)
  }

  private async runBeforeReplaceOrRemoveAccountDir(accountId: string): Promise<void> {
    if (!this.beforeReplaceOrRemoveAccountDir) return
    try {
      await this.beforeReplaceOrRemoveAccountDir(accountId)
    } catch (error) {
      this.log?.warn?.(`antigravity-acp: 账号 ${accountId} 替换/删除前退位钩子执行失败`, error)
    }
  }

  private requireAuthDriver(): AgyAuthDriver {
    if (!this.authDriver) {
      throw new Error('官方 agy 登录驱动未初始化：请先安装官方 agy CLI')
    }
    return this.authDriver
  }

  private async finishLogin(active: ActiveLogin, beforeStore: ReadonlyMap<string, StoreFileStat>): Promise<void> {
    const { target, workDir } = active
    let movedToTarget = false
    const isStale = (): boolean => active.cancelled || this.login !== active || this.disposed
    const cleanupTargetIfNeeded = async (): Promise<void> => {
      if (!movedToTarget) return
      if (target.kind === 'add') {
        await this.removePathQuietly(target.home)
        return
      }
      this.syncFromDisk()
      if (!this.file.accounts.some((row) => row.id === target.id)) {
        await this.removePathQuietly(target.home)
      }
    }
    try {
      const outcome = await active.session.result
      if (isStale()) {
        await this.removePathQuietly(target.staging)
        return
      }

      // Fail-closed 隔离自证：仅通过目录元数据检查官方 agy 是否确实在隔离暂存目录落盘，不打开凭据文件。
      // add 与 relogin 均使用全新空暂存目录，因此始终严格要求存在新写入的隔离凭据文件。
      const afterStore = snapshotIsolatedStoreFiles(workDir)
      if (afterStore.size === 0 || !hasUpdatedIsolatedStoreFile(beforeStore, afterStore)) {
        throw new Error('官方 agy 未在隔离账号目录写入登录态，已中止以保护系统账号')
      }

      let email = outcome.email
      if (!email && this.authDriver) {
        const probe = await this.authDriver.probeAccountStatus({ accountDir: workDir, timeoutMs: 20_000 })
        if (isStale()) {
          await this.removePathQuietly(target.staging)
          return
        }
        if (!probe.signedIn) {
          throw new Error(probe.error ? `隔离账号登录后验证失败：${probe.error}` : '隔离账号登录后未检测到有效登录态')
        }
        email = probe.email
      }

      if (isStale()) {
        await this.removePathQuietly(target.staging)
        return
      }

      clearIsolationUnverified(workDir)

      if (target.kind === 'add') {
        // 将可能长达 20s 的系统账号探测提前到 replaceAccountDir 之前，
        // 并在 await 返回后复检取消/切锁/卸载，避免已取消的账号落盘或抹掉新登录锁。
        if (this.activeRecordId() === SYSTEM_ACCOUNT_ID && !hasIsolatedStoreFile(this.homeDir) && this.authDriver) {
          await this.refreshSystemReady(true)
          if (isStale()) {
            await this.removePathQuietly(target.staging)
            return
          }
        }
      } else {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          if (this.login === active) this.login = undefined
          await this.removePathQuietly(target.staging)
          this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: target.id })
          return
        }
        // relogin 替换目录前先递增修订号并触发退位钩子，等待持有旧目录句柄的 ACP 进程退出。
        this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
        await this.runBeforeReplaceOrRemoveAccountDir(target.id)
        if (isStale()) {
          await this.removePathQuietly(target.staging)
          return
        }
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          if (this.login === active) this.login = undefined
          await this.removePathQuietly(target.staging)
          this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: target.id })
          return
        }
      }

      const finalHome = target.home
      await this.replaceAccountDir(target.staging as string, finalHome)
      movedToTarget = true

      if (isStale()) {
        await cleanupTargetIfNeeded()
        return
      }

      let autoActivated = false
      if (target.kind === 'add') {
        autoActivated = this.commitNewAccount(target, finalHome, email)
      } else {
        this.syncFromDisk()
        const record = this.file.accounts.find((row) => row.id === target.id)
        if (!record) {
          if (this.login === active) this.login = undefined
          await this.removePathQuietly(finalHome)
          this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: target.id })
          return
        }
        if (email) record.email = email
        this.persist()
      }

      this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      if (this.login === active) this.login = undefined
      const doneMessage = autoActivated
        ? '登录成功，已切换到该账号'
        : '登录成功；点「使用此账号」切换'
      this.setAuth({ phase: 'done', message: doneMessage, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
    } catch (error) {
      const ownedLock = this.login === active
      if (ownedLock) this.login = undefined
      await this.removePathQuietly(target.staging)
      await cleanupTargetIfNeeded()
      if (active.cancelled || this.disposed || !ownedLock) return
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this.setAuth({ phase: 'failed', message, accountId: target.id })
      this.log?.warn?.('antigravity-acp: 账号登录失败', message)
    }
  }

  private commitNewAccount(target: LoginTarget, dir: string, email: string | undefined): boolean {
    this.syncFromDisk()
    const count = this.file.accounts.length + 2
    const record: AccountRecord = {
      id: target.id,
      alias: target.alias ?? `账号 ${count}`,
      ...(email ? { email } : {}),
      dir,
      createdAt: this.now(),
    }
    this.file.accounts.push(record)
    this.knownIds.add(record.id)
    const activeId = this.activeRecordId()
    const activeReady = activeId === SYSTEM_ACCOUNT_ID
      ? this.isSystemReady()
      : hasVerifiedIsolatedSignIn(this.file.accounts.find((row) => row.id === activeId)?.dir ?? '')
    if (!activeReady) {
      this.file.activeAccountId = record.id
    }
    this.persist()
    return !activeReady
  }

  private setAuth(next: AccountAuthView): void {
    this.auth = next
    if (this.authReset) { clearTimeout(this.authReset); this.authReset = undefined }
    if (next.phase === 'done' || next.phase === 'cancelled') {
      this.authReset = setTimeout(() => {
        if (this.auth === next) this.auth = { phase: 'idle' }
      }, AUTH_TERMINAL_RESET_MS)
      this.authReset.unref?.()
    }
  }

  private readDiskSig(): string {
    try {
      const stat = statSync(accountsFilePath(this.baseDir))
      return `${stat.ino}:${stat.mtimeMs}:${stat.size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'ENOENT'
      return `err:${this.now()}`
    }
  }

  private emitChange(event: AccountChangeEvent): void {
    this.onChange?.()
    for (const listener of this.changeListeners) {
      try { listener(event) } catch { /* 订阅方异常不影响账号状态机 */ }
    }
  }

  private syncFromDisk(): void {
    const sig = this.readDiskSig()
    if (sig === this.lastDiskSig) return
    try {
      const latest = loadAccountsFile(this.baseDir)
      this.file = latest
      this.lastDiskSig = sig
      for (const row of latest.accounts) this.knownIds.add(row.id)
    } catch (error) {
      // 保留内存快照，避免瞬时读盘失败打断运行，同时留痕排查损坏或权限异常。
      this.log?.warn?.('antigravity-acp: 同步账号配置失败，继续沿用内存快照', error)
    }
  }

  private persist(): void {
    saveAccountsFile(this.baseDir, this.file, this.knownIds)
    this.lastDiskSig = this.readDiskSig()
  }

  private activeRecordId(): string {
    const id = this.file.activeAccountId
    if (id && id !== SYSTEM_ACCOUNT_ID && this.file.accounts.some((row) => row.id === id)) return id
    return SYSTEM_ACCOUNT_ID
  }

  private systemResolved(): ResolvedAccount {
    return {
      id: SYSTEM_ACCOUNT_ID,
      alias: SYSTEM_ACCOUNT_ALIAS,
      system: true,
      home: this.homeDir,
      revision: this.revisions.get(SYSTEM_ACCOUNT_ID) ?? 0,
    }
  }

  private isSystemReady(): boolean {
    return hasIsolatedStoreFile(this.homeDir) || this.systemProbedReady
  }

  private async replaceAccountDir(staging: string, targetHome: string): Promise<void> {
    await mkdir(this.baseDir, { recursive: true })
    if (!existsSync(targetHome)) {
      await rename(staging, targetHome)
      return
    }
    const backup = join(this.baseDir, `.staging-backup-${this.now()}-${randomBytes(4).toString('hex')}`)
    await rename(targetHome, backup)
    try {
      await rename(staging, targetHome)
    } catch (error) {
      await rename(backup, targetHome).catch(() => undefined)
      throw error
    }
    await this.removePathQuietly(backup)
  }

  private cleanupStagingDirs(): void {
    try {
      if (!existsSync(this.baseDir)) return
      for (const name of readdirSync(this.baseDir)) {
        if (name.startsWith('.staging-')) {
          rmSync(join(this.baseDir, name), { recursive: true, force: true })
        }
      }
    } catch { /* 清理失败不影响启动 */ }
  }
}
