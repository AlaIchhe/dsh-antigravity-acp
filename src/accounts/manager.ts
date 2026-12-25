/**
 * 多账号管理器（门面层）：
 * - 系统账号（原生 `~/.gemini` 与系统钥匙串，完全不碰凭据）；
 * - 隔离账号（官方 `--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）；
 * - 登录/RT 导入共享单一 `ActiveAuthOp` 事务与 `.dsh-isolation-unverified` fail-closed 隔离自证。
 */
import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { redactSensitiveText } from '../runtime/redact.js'
import type { AgyAuthDriver, AgyInteractiveLoginSession } from './agy-auth-driver.js'
import {
  type AccountsLogger,
  type ActiveAuthOp,
  abortAuthOp,
  cleanupStagingDirs,
  type LoginTarget,
  prepareLoginTarget,
  removePathQuietly,
  replaceAccountDir,
  settleAuthOpBounded,
} from './auth-tx.js'
import {
  clearIsolationUnverified,
  ensureAccountSubdirs,
  hasIsolatedStoreFile,
  hasUpdatedIsolatedStoreFile,
  hasVerifiedIsolatedSignIn,
  markIsolationUnverified,
  type StoreFileStat,
  snapshotIsolatedStoreFiles,
  writeRefreshTokenSeed,
} from './isolation.js'
import { accountsFilePath } from './paths.js'
import { extractRefreshTokenInput } from './rt-parser.js'
import { type AccountsFile, loadAccountsFile, saveAccountsFile } from './store.js'
import {
  type AccountAuthView,
  type AccountRecord,
  type AccountView,
  type ResolvedAccount,
  SYSTEM_ACCOUNT_ALIAS,
  SYSTEM_ACCOUNT_ID,
} from './types.js'

export { extractRefreshTokenInput }

export interface AccountsSnapshot {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
}

export interface AccountActionResult {
  snapshot: AccountsSnapshot
  message: string
  messageKey?: string
  messageParams?: Record<string, string | number>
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
  log?: AccountsLogger
}

export interface AccountChangeEvent {
  readonly kind: 'activate' | 'remove' | 'login'
  readonly accountId: string
}

const AUTH_TERMINAL_RESET_MS = 15_000
const SYSTEM_PROBE_CACHE_MS = 60_000
const SYSTEM_PROBE_ERROR_CACHE_MS = 5_000
const CANCEL_SETTLE_WAIT_MS = 150

type SystemProbeState = 'unknown' | 'signed-in' | 'signed-out'

export class AccountsManager {
  private file: AccountsFile
  private auth: AccountAuthView = { phase: 'idle' }
  private activeOp: ActiveAuthOp | undefined
  private authReset?: ReturnType<typeof setTimeout>
  private disposed = false
  private systemProbeState: SystemProbeState = 'unknown'
  private systemEmail: string | undefined
  private systemCheckedAt = 0
  private systemProbeCacheMs = SYSTEM_PROBE_CACHE_MS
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
  private readonly log: AccountsLogger | undefined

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
    cleanupStagingDirs(this.baseDir, this.log)
  }

  /** 订阅账号激活、删除或重登事件（返回退订函数），供额度缓存等联动失效。 */
  subscribe(listener: (event: AccountChangeEvent) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /**
   * 异步探测系统账号是否已通过本机官方 `agy` 登录（带 TTL 缓存与并发去重）。
   * - 探测明确回报未登录时立即失效旧状态与邮箱（即使磁盘仍残留过期 token 文件）；
   * - 探测遇到网络/代理抖动或超时等瞬时错误时保留既有状态，避免已登录的系统钥匙串账号
   *   退化为文件探测并误报 `ready: false`，同时改用短冷却以便故障恢复后尽快重探。
   */
  async refreshSystemReady(force = false): Promise<boolean> {
    if (!this.authDriver) {
      const filePresent = hasIsolatedStoreFile(this.homeDir)
      this.systemProbeState = 'unknown'
      if (!filePresent) this.systemEmail = undefined
      return filePresent
    }
    if (!force && this.systemCheckedAt > 0 && this.now() - this.systemCheckedAt < this.systemProbeCacheMs) {
      return this.isSystemReady()
    }
    if (this.systemProbeInflight) return this.systemProbeInflight
    const probe = (async () => {
      let cacheMs = SYSTEM_PROBE_CACHE_MS
      try {
        const outcome = await this.authDriver!.probeAccountStatus({})
        if (outcome.signedIn) {
          this.systemProbeState = 'signed-in'
          if (outcome.email) this.systemEmail = outcome.email
        } else if (!outcome.error) {
          this.systemProbeState = 'signed-out'
          this.systemEmail = undefined
        } else {
          cacheMs = SYSTEM_PROBE_ERROR_CACHE_MS
          this.log?.warn?.(`antigravity-acp: 系统账号登录态探测出错，保留既有状态：${outcome.error}`)
        }
      } catch (error) {
        cacheMs = SYSTEM_PROBE_ERROR_CACHE_MS
        this.log?.warn?.('antigravity-acp: 系统账号登录态探测失败', error)
      } finally {
        this.systemCheckedAt = this.now()
        this.systemProbeCacheMs = cacheMs
      }
      return this.isSystemReady()
    })()
    this.systemProbeInflight = probe
    try {
      return await probe
    } finally {
      if (this.systemProbeInflight === probe) this.systemProbeInflight = undefined
    }
  }

  /**
   * 由其他官方在线通道（例如实时 `agy usage --json` 成功）反向确认系统账号已登录。
   * 若尚未拿到邮箱则不拉长探测缓存，以便后续 `listAccounts()` 补齐邮箱。
   */
  markSystemSignedIn(): void {
    if (this.systemProbeState !== 'signed-in') {
      this.systemProbeState = 'signed-in'
    }
    if (this.systemEmail) {
      this.systemCheckedAt = this.now()
      this.systemProbeCacheMs = SYSTEM_PROBE_CACHE_MS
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
      ready: hasVerifiedIsolatedSignIn(row.dir),
      createdAt: row.createdAt,
    }))
    return { accounts: [system, ...isolated], activeAccountId: activeId, auth: { ...this.auth } }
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
    if (!found) return undefined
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
    this.assertReadyForAuth()
    const driver = this.requireAuthDriver()
    const target = prepareLoginTarget({
      mode: input.mode,
      id: input.id,
      alias: input.alias,
      stagingKind: 'login',
      systemReloginMessage: '系统账号使用本机官方 CLI 登录态，请在终端执行 agy acp --login',
      baseDir: this.baseDir,
      accounts: this.file.accounts,
      now: this.now,
      randomId: this.randomId,
    })

    const startingOp: Extract<ActiveAuthOp, { kind: 'starting' }> = {
      kind: 'starting',
      target,
      abort: new AbortController(),
      cancelled: false,
    }
    this.activeOp = startingOp
    this.setAuth({
      phase: 'preparing',
      message: '正在启动官方 agy 登录流程…',
      messageKey: 'rpc.auth.preparing',
      accountId: target.id,
      startedAt: this.now(),
    })

    let session: AgyInteractiveLoginSession
    let beforeStore: ReadonlyMap<string, StoreFileStat>
    try {
      ensureAccountSubdirs(target.staging)
      beforeStore = snapshotIsolatedStoreFiles(target.staging)
      markIsolationUnverified(target.staging)
      session = await driver.startInteractiveLogin({
        accountDir: target.staging,
        timeoutMs: this.loginTimeoutMs,
        signal: startingOp.abort.signal,
      })
    } catch (error) {
      if (this.activeOp === startingOp) this.activeOp = undefined
      void removePathQuietly(target.staging, this.log)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!startingOp.cancelled && !this.disposed) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
      }
      throw new Error(message)
    }

    if (startingOp.cancelled || this.disposed || this.activeOp !== startingOp) {
      if (this.activeOp === startingOp) this.activeOp = undefined
      session.cancel()
      void removePathQuietly(target.staging, this.log)
      throw new Error(this.disposed ? '账号服务已卸载' : '登录已取消')
    }

    const active: Extract<ActiveAuthOp, { kind: 'interactive' }> = {
      kind: 'interactive',
      target,
      abort: new AbortController(),
      session,
      cancelled: false,
    }
    this.activeOp = active

    const opened = await this.openBrowser?.(session.authUrl).catch(() => false)
    if (active.cancelled || this.disposed || this.activeOp !== active) {
      return {
        snapshot: this.snapshot(),
        message: this.auth.message ?? '已取消登录',
        messageKey: this.auth.messageKey ?? 'rpc.auth.cancelled',
        ...(this.auth.messageParams ? { messageParams: this.auth.messageParams } : {}),
      }
    }
    const waitingKey = opened ? 'rpc.auth.waitingBrowser' : 'rpc.auth.waitingManual'
    this.setAuth({
      phase: 'waiting',
      message: opened
        ? '已打开浏览器，请在页面完成 Google 授权并粘贴回调地址或授权码…'
        : '请点击授权链接在浏览器完成登录，再将回调页面 URL 或授权码粘贴到下方提交',
      messageKey: waitingKey,
      authUrl: session.authUrl,
      accountId: target.id,
      startedAt: this.auth.startedAt,
    })

    active.done = this.finishLogin(active, beforeStore)
    void active.done
    return {
      snapshot: this.snapshot(),
      message: this.auth.message ?? '等待 Google 授权…',
      messageKey: this.auth.messageKey ?? waitingKey,
    }
  }

  submitCallback(callbackUrl: string): AccountActionResult {
    if (this.activeOp?.kind !== 'interactive') throw new Error('当前没有等待中的登录流程')
    this.activeOp.session.submitCode(callbackUrl)
    this.setAuth({
      phase: 'exchanging',
      message: '已提交授权码，官方 agy 正在完成登录…',
      messageKey: 'rpc.auth.exchanging',
      authUrl: this.auth.authUrl,
      accountId: this.activeOp.target.id,
      startedAt: this.auth.startedAt,
    })
    return {
      snapshot: this.snapshot(),
      message: '已提交给官方 agy，正在完成登录…',
      messageKey: 'rpc.auth.callbackSubmitted',
    }
  }

  /**
   * 通过 refresh_token 导入隔离账号：写入最小过期种子 → 交由官方 `agy login --status` 刷新校验 →
   * 隔离自证通过后原子提交账号目录（支持取消信号透传与失败回滚）。
   */
  async importRefreshToken(input: {
    mode?: 'add' | 'relogin'
    id?: string
    alias?: string
    refreshToken: string
  }): Promise<AccountActionResult> {
    this.assertReadyForAuth()
    const driver = this.requireAuthDriver()
    const refreshToken = extractRefreshTokenInput(input.refreshToken)
    const target = prepareLoginTarget({
      mode: input.mode ?? 'add',
      id: input.id,
      alias: input.alias,
      stagingKind: 'rt',
      systemReloginMessage: '系统账号使用本机官方 CLI 登录态，不支持通过 RT 覆盖',
      baseDir: this.baseDir,
      accounts: this.file.accounts,
      now: this.now,
      randomId: this.randomId,
    })

    const op: Extract<ActiveAuthOp, { kind: 'importing' }> = {
      kind: 'importing',
      target,
      abort: new AbortController(),
      cancelled: false,
    }
    this.activeOp = op
    this.setAuth({
      phase: 'exchanging',
      message: '正在交由官方 agy 验证并刷新 refresh_token…',
      messageKey: 'rpc.auth.importingRt',
      accountId: target.id,
      startedAt: this.now(),
    })

    let resolveDone!: () => void
    op.done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const isStale = () => this.disposed || op.cancelled || this.activeOp !== op
    const ensureActive = (): void => {
      if (this.disposed) throw new Error('插件已停止，导入已取消')
      if (op.cancelled || this.activeOp !== op) throw new Error('导入已取消')
      if (target.kind === 'relogin') {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          throw new Error('目标账号已删除，导入已取消')
        }
      }
    }

    let movedToTarget = false
    try {
      ensureAccountSubdirs(target.staging)
      markIsolationUnverified(target.staging)
      await writeRefreshTokenSeed(target.staging, refreshToken)
      ensureActive()

      const probe = await driver.probeAccountStatus({
        accountDir: target.staging,
        timeoutMs: 25_000,
        signal: op.abort.signal,
      })
      ensureActive()
      if (!probe.signedIn) {
        throw new Error(
          probe.error
            ? `官方 agy 无法使用该 refresh_token 登录：${probe.error}`
            : 'refresh_token 无效、已过期，或不属于官方 Antigravity 客户端',
        )
      }
      if (!hasIsolatedStoreFile(target.staging)) {
        throw new Error('官方 agy 未在隔离目录保存登录态，已中止导入以保护系统登录')
      }
      clearIsolationUnverified(target.staging)

      const autoActivated = await this.commitStagedAccount(
        target,
        probe.email,
        isStale,
        () => {
          movedToTarget = true
        },
        true,
      )
      const doneMessage = autoActivated
        ? 'RT 导入成功（已由官方 agy 校验），已切换到该账号'
        : 'RT 导入成功（已由官方 agy 校验）；点「使用此账号」切换'
      const doneMessageKey = autoActivated ? 'rpc.auth.rtDoneActivated' : 'rpc.auth.rtDone'
      this.setAuth({ phase: 'done', message: doneMessage, messageKey: doneMessageKey, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
      return { snapshot: this.snapshot(), message: doneMessage, messageKey: doneMessageKey }
    } catch (error) {
      await removePathQuietly(target.staging, this.log)
      if (movedToTarget) await this.rollbackMovedTarget(target)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!isStale()) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
        this.log?.warn?.('antigravity-acp: RT 导入失败', message)
      }
      throw new Error(message)
    } finally {
      if (this.activeOp === op) this.activeOp = undefined
      resolveDone()
    }
  }

  async cancelLogin(): Promise<AccountActionResult> {
    const op = this.activeOp
    if (!op) return { snapshot: this.snapshot(), message: '当前没有进行中的登录', messageKey: 'rpc.auth.noActiveLogin' }
    this.activeOp = undefined
    const done = abortAuthOp(op)
    this.setAuth({
      phase: 'cancelled',
      message: '已取消登录',
      messageKey: 'rpc.auth.cancelled',
      accountId: op.target.id,
    })
    const settled = await settleAuthOpBounded(done, CANCEL_SETTLE_WAIT_MS)
    if (settled) await removePathQuietly(op.target.staging, this.log)
    return { snapshot: this.snapshot(), message: '已取消登录', messageKey: 'rpc.auth.cancelled' }
  }

  activate(id: string): AccountActionResult {
    this.syncFromDisk()
    if (id !== SYSTEM_ACCOUNT_ID && !this.file.accounts.some((row) => row.id === id)) {
      throw new Error('账号不存在或已删除')
    }
    this.file.activeAccountId = id
    this.persist()
    this.emitChange({ kind: 'activate', accountId: id })
    return {
      snapshot: this.snapshot(),
      message: '已切换当前账号（将在下次连接时生效）',
      messageKey: 'rpc.accounts.switched',
    }
  }

  async remove(id: string): Promise<AccountActionResult> {
    if (id === SYSTEM_ACCOUNT_ID) throw new Error('系统账号不可删除')
    this.syncFromDisk()
    const index = this.file.accounts.findIndex((row) => row.id === id)
    if (index < 0) throw new Error('账号不存在或已删除')
    let cancelledOp: ActiveAuthOp | undefined
    if (this.activeOp?.target.id === id) {
      cancelledOp = this.activeOp
      this.activeOp = undefined
      abortAuthOp(cancelledOp)
      this.setAuth({
        phase: 'cancelled',
        message: '目标账号已删除，登录已取消',
        messageKey: 'rpc.auth.targetRemovedCancelled',
        accountId: id,
      })
    }
    const [removed] = this.file.accounts.splice(index, 1)
    if (this.file.activeAccountId === id) this.file.activeAccountId = SYSTEM_ACCOUNT_ID
    this.persist()
    this.revisions.delete(id)
    if (cancelledOp) {
      await settleAuthOpBounded(cancelledOp.done, CANCEL_SETTLE_WAIT_MS)
      await removePathQuietly(cancelledOp.target.staging, this.log)
    }
    await this.runBeforeReplaceOrRemoveAccountDir(id)
    await removePathQuietly(removed?.dir, this.log)
    this.emitChange({ kind: 'remove', accountId: id })
    const removedName = removed?.alias ?? id
    return {
      snapshot: this.snapshot(),
      message: `已删除账号「${removedName}」`,
      messageKey: 'rpc.accounts.removed',
      messageParams: { name: removedName },
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.authReset) {
      clearTimeout(this.authReset)
      this.authReset = undefined
    }
    const op = this.activeOp
    this.activeOp = undefined
    if (op) {
      const done = abortAuthOp(op)
      await settleAuthOpBounded(done, CANCEL_SETTLE_WAIT_MS)
      await removePathQuietly(op.target.staging, this.log)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose()
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private assertReadyForAuth(): void {
    this.syncFromDisk()
    if (this.disposed) throw new Error('账号服务已卸载')
    if (this.activeOp) throw new Error('已有一条登录流程在进行中；请先完成或取消当前登录')
  }

  private requireAuthDriver(): AgyAuthDriver {
    if (!this.authDriver) {
      throw new Error('官方 agy 登录驱动未初始化，请先确认官方 CLI 已安装')
    }
    return this.authDriver
  }

  private async finishLogin(
    active: Extract<ActiveAuthOp, { kind: 'interactive' }>,
    beforeStore: ReadonlyMap<string, StoreFileStat>,
  ): Promise<void> {
    const { target } = active
    let movedToTarget = false
    const isStale = () => active.cancelled || this.disposed || this.activeOp !== active
    try {
      const outcome = await active.session.result
      if (isStale()) {
        await removePathQuietly(target.staging, this.log)
        return
      }
      const afterStore = snapshotIsolatedStoreFiles(target.staging)
      if (afterStore.size === 0 || !hasUpdatedIsolatedStoreFile(beforeStore, afterStore)) {
        throw new Error('官方 agy 未在隔离账号目录写入登录态，已中止以保护系统账号')
      }

      let email = outcome.email
      if (!email && this.authDriver) {
        const probe = await this.authDriver.probeAccountStatus({
          accountDir: target.staging,
          timeoutMs: 20_000,
          signal: active.abort.signal,
        })
        if (isStale()) {
          await removePathQuietly(target.staging, this.log)
          return
        }
        if (!probe.signedIn) {
          throw new Error(probe.error ? `隔离账号登录后验证失败：${probe.error}` : '隔离账号登录后未检测到有效登录态')
        }
        email = probe.email
      }
      if (isStale()) {
        await removePathQuietly(target.staging, this.log)
        return
      }

      clearIsolationUnverified(target.staging)
      const autoActivated = await this.commitStagedAccount(
        target,
        email,
        isStale,
        () => {
          movedToTarget = true
        },
        false,
      )
      if (autoActivated === undefined) return

      if (this.activeOp === active) this.activeOp = undefined
      const doneMessage = autoActivated ? '登录成功，已切换到该账号' : '登录成功；点「使用此账号」切换'
      const doneMessageKey = autoActivated ? 'rpc.auth.loginDoneActivated' : 'rpc.auth.loginDone'
      this.setAuth({ phase: 'done', message: doneMessage, messageKey: doneMessageKey, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
    } catch (error) {
      const ownedLock = this.activeOp === active
      if (ownedLock) this.activeOp = undefined
      await removePathQuietly(target.staging, this.log)
      if (movedToTarget) await this.rollbackMovedTarget(target)
      if (active.cancelled || this.disposed || !ownedLock) return
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this.setAuth({ phase: 'failed', message, accountId: target.id })
      this.log?.warn?.('antigravity-acp: 账号登录失败', message)
    }
  }

  /**
   * 统一的暂存目录提交事务（`finishLogin` 与 `importRefreshToken` 共用）：
   * 返回 `boolean` 表示是否自动切换为当前账号；仅在 `throwOnCancel=false` 且被取消/删除时返回 `undefined`。
   */
  private async commitStagedAccount(
    target: LoginTarget,
    email: string | undefined,
    isStale: () => boolean,
    onMoved: () => void,
    throwOnCancel: boolean,
  ): Promise<boolean | undefined> {
    const abortOrReturn = async (reason?: string): Promise<undefined> => {
      if (throwOnCancel) throw new Error(reason ?? (this.disposed ? '插件已停止，导入已取消' : '导入已取消'))
      await removePathQuietly(target.staging, this.log)
      if (reason) {
        if (this.activeOp?.target.id === target.id) this.activeOp = undefined
        this.setAuth({
          phase: 'cancelled',
          message: reason,
          messageKey: 'rpc.auth.targetRemovedCancelled',
          accountId: target.id,
        })
      }
      return undefined
    }

    if (target.kind === 'add') {
      if (this.activeRecordId() === SYSTEM_ACCOUNT_ID && !hasIsolatedStoreFile(this.homeDir) && this.authDriver) {
        await this.refreshSystemReady(true)
        if (isStale()) return abortOrReturn()
      }
    } else {
      this.syncFromDisk()
      if (!this.file.accounts.some((row) => row.id === target.id)) {
        return abortOrReturn('目标账号已删除，登录已取消')
      }
      this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      await this.runBeforeReplaceOrRemoveAccountDir(target.id)
      if (isStale()) return abortOrReturn()
      this.syncFromDisk()
      if (!this.file.accounts.some((row) => row.id === target.id)) {
        return abortOrReturn('目标账号已删除，登录已取消')
      }
    }

    await this.replaceAccountDir(target.staging, target.home)
    onMoved()
    if (isStale()) {
      await this.rollbackMovedTarget(target)
      return abortOrReturn()
    }

    let autoActivated = false
    if (target.kind === 'add') {
      autoActivated = this.commitNewAccount(target, target.home, email)
    } else {
      this.syncFromDisk()
      const record = this.file.accounts.find((row) => row.id === target.id)
      if (!record) {
        await removePathQuietly(target.home, this.log)
        return abortOrReturn('目标账号已删除，登录已取消')
      }
      if (email) record.email = email
      this.persist()
    }
    this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
    return autoActivated
  }

  private async rollbackMovedTarget(target: LoginTarget): Promise<void> {
    if (target.kind === 'add') {
      await removePathQuietly(target.home, this.log)
      return
    }
    this.syncFromDisk()
    if (!this.file.accounts.some((row) => row.id === target.id)) {
      await removePathQuietly(target.home, this.log)
    }
  }

  private commitNewAccount(target: LoginTarget, dir: string, email: string | undefined): boolean {
    this.syncFromDisk()
    const record: AccountRecord = {
      id: target.id,
      alias: target.alias ?? `账号 ${this.file.accounts.length + 2}`,
      ...(email ? { email } : {}),
      dir,
      createdAt: this.now(),
    }
    this.file.accounts.push(record)
    this.knownIds.add(record.id)
    const activeId = this.activeRecordId()
    const activeReady =
      activeId === SYSTEM_ACCOUNT_ID
        ? this.isSystemReady()
        : hasVerifiedIsolatedSignIn(this.file.accounts.find((row) => row.id === activeId)?.dir ?? '')
    if (!activeReady) this.file.activeAccountId = record.id
    this.persist()
    return !activeReady
  }

  private async runBeforeReplaceOrRemoveAccountDir(accountId: string): Promise<void> {
    if (!this.beforeReplaceOrRemoveAccountDir) return
    try {
      await this.beforeReplaceOrRemoveAccountDir(accountId)
    } catch (error) {
      this.log?.warn?.(`antigravity-acp: 账号 ${accountId} 替换/删除前退位钩子执行失败`, error)
    }
  }

  private setAuth(next: AccountAuthView): void {
    this.auth = next
    if (this.authReset) {
      clearTimeout(this.authReset)
      this.authReset = undefined
    }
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
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT' : `err:${this.now()}`
    }
  }

  private emitChange(event: AccountChangeEvent): void {
    this.onChange?.()
    for (const listener of this.changeListeners) {
      try {
        listener(event)
      } catch {
        /* 订阅方异常不影响账号状态机 */
      }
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
    if (this.systemProbeState === 'signed-in') return true
    if (this.systemProbeState === 'signed-out') return false
    return hasIsolatedStoreFile(this.homeDir)
  }

  private replaceAccountDir(staging: string, targetHome: string): Promise<void> {
    return replaceAccountDir(this.baseDir, staging, targetHome, this.now, this.log)
  }
}
