/**
 * 多账号管理器：系统账号（真实 HOME 只读导入）+ 隔离账号（独立 HOME + OAuth 登录）。
 *
 * v1.0 直接暴露清晰领域方法（startLogin / submitCallback / cancelLogin / activate / remove），
 * 不再经过字符串 action 联合分发，统一依赖 `src/auth/`。
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  buildAuthorizeUrl,
  CallbackRejected,
  exchangeCode,
  fetchUserEmail,
  generatePkce,
  OAUTH_CALLBACK_PATH,
  parseManualCallback,
  refreshAccessToken,
  resolveOAuthClient,
  startCallbackListener,
} from '../auth/oauth-client.js'
import type { CallbackListener, OAuthClientMeta, TokenSet } from '../auth/oauth-client.js'
import {
  ACP_HOME_SUBPATH,
  ACP_TOKEN_FILENAME,
  CLI_TOKEN_SUBPATH,
  parseTokenState,
  readCliTokenDetail,
  writeAcpCredentialFiles,
  writeCliTokenFile,
} from '../auth/token-store.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { KeyringReader } from '../auth/token-store.js'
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
  fetchImpl?: typeof fetch
  resolveClient?: () => OAuthClientMeta
  writeCredentials?: (input: { home: string; client: OAuthClientMeta; tokens: TokenSet }) => Promise<void>
  /** 仅系统账号使用：在 CLI token 文件缺失时只读探测系统钥匙串登录态。 */
  readKeyring?: KeyringReader
  openBrowser?: (url: string) => Promise<boolean>
  loginTimeoutMs?: number
  loginPort?: number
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
  verifier: string
  redirectUri: string
  listener: CallbackListener
  submit(raw: string): void
  cancel(): void
}

const AUTH_TERMINAL_RESET_MS = 15_000
const SYSTEM_KEYRING_CACHE_MS = 15_000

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
    const state = parseTokenState(parsed)
    const camel = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as { refreshToken?: unknown }).refreshToken
      : undefined
    const token = state.refreshToken ?? (typeof camel === 'string' && camel.trim() ? camel.trim() : undefined)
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
  private importing = false
  private authReset?: ReturnType<typeof setTimeout>
  private disposed = false
  private systemKeyringReady = false
  private systemKeyringCheckedAt = 0
  private systemKeyringInflight?: Promise<boolean>
  private lastDiskSig: string | undefined
  private readonly revisions = new Map<string, number>()
  private readonly knownIds = new Set<string>()
  private readonly changeListeners = new Set<(event: AccountChangeEvent) => void>()
  private readonly baseDir: string
  private readonly homeDir: string
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly fetchImpl: typeof fetch
  private readonly resolveClient: () => OAuthClientMeta
  private readonly writeCredentials: NonNullable<AccountsManagerOptions['writeCredentials']>
  private readonly readKeyring: KeyringReader | undefined
  private readonly openBrowser: AccountsManagerOptions['openBrowser']
  private readonly loginTimeoutMs: number
  private readonly loginPort: number | undefined
  private readonly onChange: (() => void) | undefined
  private readonly log: AccountsManagerOptions['log']

  constructor(options: AccountsManagerOptions) {
    this.baseDir = options.baseDir
    this.homeDir = options.homeDir ?? homedir()
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? (() => `acc_${this.now()}_${randomBytes(4).toString('hex')}`)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.resolveClient = options.resolveClient ?? (() => resolveOAuthClient())
    this.writeCredentials = options.writeCredentials ?? (async ({ home, client, tokens }) => {
      await writeAcpCredentialFiles(home, client, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        ...(tokens.expiresAt === undefined ? {} : { expiry: new Date(tokens.expiresAt).toISOString() }),
      })
    })
    this.readKeyring = options.readKeyring
    this.openBrowser = options.openBrowser
    this.loginTimeoutMs = options.loginTimeoutMs ?? 300_000
    this.loginPort = options.loginPort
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
   * 异步探测系统账号是否已通过本机文件或系统钥匙串登录（带短 TTL 缓存与并发去重）。
   * 若磁盘上已有 `antigravity-oauth-token` 文件则立即返回 `true`，不触发钥匙串子进程。
   */
  async refreshSystemReady(force = false): Promise<boolean> {
    if (this.tokenExists(this.homeDir, false)) {
      this.systemKeyringReady = true
      this.systemKeyringCheckedAt = this.now()
      return true
    }
    if (!this.readKeyring) {
      this.systemKeyringReady = false
      return false
    }
    if (!force && this.systemKeyringCheckedAt > 0 && this.now() - this.systemKeyringCheckedAt < SYSTEM_KEYRING_CACHE_MS) {
      return this.systemKeyringReady
    }
    if (this.systemKeyringInflight) return this.systemKeyringInflight
    const probe = (async () => {
      try {
        const detail = await readCliTokenDetail(this.homeDir, { readKeyring: this.readKeyring })
        this.systemKeyringReady = Boolean(detail.state?.accessToken || detail.state?.refreshToken)
      } catch {
        this.systemKeyringReady = false
      } finally {
        this.systemKeyringCheckedAt = this.now()
      }
      return this.systemKeyringReady
    })()
    this.systemKeyringInflight = probe
    try {
      return await probe
    } finally {
      if (this.systemKeyringInflight === probe) this.systemKeyringInflight = undefined
    }
  }

  snapshot(): AccountsSnapshot {
    this.syncFromDisk()
    const activeId = this.activeRecordId()
    const system: AccountView = {
      id: SYSTEM_ACCOUNT_ID,
      alias: SYSTEM_ACCOUNT_ALIAS,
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
      ready: row.dir ? this.tokenExists(row.dir, true) : false,
      createdAt: row.createdAt,
      ...(row.lastUsedAt === undefined ? {} : { lastUsedAt: row.lastUsedAt }),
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
    if (this.disposed) throw new Error('账号服务已卸载')
    if (this.login || this.importing) {
      throw new Error('已有一条登录流程在进行中；请先完成或取消当前登录')
    }
    let target: LoginTarget
    if (input.mode === 'relogin') {
      const id = input.id?.trim() ?? ''
      if (id === SYSTEM_ACCOUNT_ID) throw new Error('系统账号使用本机官方 CLI 登录态，请在终端执行 agy 登录')
      const record = this.file.accounts.find((row) => row.id === id)
      if (!record || !record.dir) throw new Error('账号不存在或已删除')
      target = { kind: 'relogin', id: record.id, alias: record.alias, home: record.dir }
    } else {
      const id = this.randomId()
      if (!isValidAccountId(id)) throw new Error('生成的账号标识不合法')
      const finalDir = accountDirFor(this.baseDir, id)
      const staging = join(this.baseDir, `.staging-${id}`)
      const alias = input.alias?.trim().slice(0, 80) || undefined
      target = { kind: 'add', id, ...(alias ? { alias } : {}), staging, home: finalDir }
    }

    this.setAuth({ phase: 'preparing', message: '正在准备授权流程…', accountId: target.id, startedAt: this.now() })
    const pkce = generatePkce()
    const state = randomBytes(16).toString('hex')
    const client = this.resolveClient()

    let listener: CallbackListener
    try {
      listener = await startCallbackListener({
        expectedState: state,
        ...(this.loginPort === undefined ? {} : { port: this.loginPort }),
        timeoutMs: this.loginTimeoutMs,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.setAuth({ phase: 'failed', message: `无法启动本机授权回调监听：${message}`, accountId: target.id })
      throw new Error(`无法启动本机授权回调监听：${message}`)
    }

    const redirectUri = `http://localhost:${listener.port}${OAUTH_CALLBACK_PATH}`
    const authUrl = buildAuthorizeUrl({ clientId: client.clientId, challenge: pkce.challenge, state, redirectUri })

    let manualResolve!: (code: string) => void
    const manualPromise = new Promise<{ code: string; state: string }>((resolve) => {
      manualResolve = (code) => resolve({ code, state })
    })

    const active: ActiveLogin = {
      target,
      verifier: pkce.verifier,
      redirectUri,
      listener,
      submit: (raw: string) => {
        const parsed = parseManualCallback(raw, state)
        if (!parsed.ok) throw new Error(parsed.reason)
        manualResolve(parsed.code)
      },
      cancel: () => {
        listener.cancel('登录已取消')
      },
    }
    this.login = active

    const opened = await this.openBrowser?.(authUrl).catch(() => false)
    this.setAuth({
      phase: 'waiting',
      message: opened
        ? '已打开浏览器，请在页面中完成 Google 授权…'
        : '请点击授权链接在浏览器中完成登录；无头主机可直接粘贴回调地址',
      authUrl,
      accountId: target.id,
      startedAt: this.auth.startedAt,
    })

    void this.finishLogin(active, client, Promise.race([listener.result, manualPromise]))
    return {
      snapshot: this.snapshot(),
      message: this.auth.message ?? '等待浏览器授权…',
    }
  }

  submitCallback(callbackUrl: string): AccountActionResult {
    if (!this.login) throw new Error('当前没有等待中的登录流程')
    this.login.submit(callbackUrl)
    return { snapshot: this.snapshot(), message: '已收到回调地址，正在完成登录…' }
  }

  /**
   * 通过 refresh_token 直接新增或覆盖隔离账号：
   * 换取 access_token 校验有效性 → 拉取邮箱 → 0600 原子落盘 CLI & ACP 凭据 → 提交账号记录。
   */
  async importRefreshToken(input: {
    mode?: 'add' | 'relogin'
    id?: string
    alias?: string
    refreshToken: string
  }): Promise<AccountActionResult> {
    this.syncFromDisk()
    if (this.login || this.importing) {
      throw new Error('已有一条登录流程在进行中；请先完成或取消当前登录')
    }
    const refreshToken = extractRefreshTokenInput(input.refreshToken)
    const mode = input.mode ?? 'add'

    let target: LoginTarget
    if (mode === 'relogin') {
      const id = input.id?.trim() ?? ''
      if (id === SYSTEM_ACCOUNT_ID) throw new Error('系统账号使用本机官方 CLI 登录态，不支持通过 RT 覆盖')
      const record = this.file.accounts.find((row) => row.id === id)
      if (!record || !record.dir) throw new Error('账号不存在或已删除')
      target = { kind: 'relogin', id: record.id, alias: record.alias, home: record.dir }
    } else {
      const id = this.randomId()
      if (!isValidAccountId(id)) throw new Error('生成的账号标识不合法')
      const finalDir = accountDirFor(this.baseDir, id)
      const staging = join(this.baseDir, `.staging-${id}`)
      const alias = input.alias?.trim().slice(0, 80) || undefined
      target = { kind: 'add', id, ...(alias ? { alias } : {}), staging, home: finalDir }
    }

    this.importing = true
    this.setAuth({ phase: 'exchanging', message: '正在验证 refresh_token 并换取登录态…', accountId: target.id, startedAt: this.now() })
    const client = this.resolveClient()

    try {
      const tokens = await refreshAccessToken({
        refreshToken,
        client,
        fetchImpl: this.fetchImpl,
        now: this.now,
      })
      if (this.disposed) throw new Error('插件已停止，导入已取消')

      const finalTokens: TokenSet = {
        ...tokens,
        refreshToken: tokens.refreshToken ?? refreshToken,
      }
      const email = await fetchUserEmail(finalTokens.accessToken, this.fetchImpl)

      if (target.kind === 'relogin') {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          throw new Error('目标账号已删除，导入已取消')
        }
      }

      let tokenHome = target.staging ?? target.home
      await mkdir(join(tokenHome, '.gemini'), { recursive: true })
      await writeCliTokenFile(tokenHome, finalTokens)

      if (target.kind === 'add') {
        await rm(target.home, { recursive: true, force: true }).catch(() => undefined)
        await mkdir(this.baseDir, { recursive: true })
        await rename(target.staging as string, target.home)
        tokenHome = target.home
      }

      let credNote: string | undefined
      try {
        await this.writeCredentials({ home: tokenHome, client, tokens: finalTokens })
      } catch (error) {
        credNote = redactSensitiveText(error instanceof Error ? error.message : String(error))
      }

      let autoActivated = false
      if (target.kind === 'add') {
        if (this.activeRecordId() === SYSTEM_ACCOUNT_ID && !this.tokenExists(this.homeDir, false) && this.readKeyring) {
          await this.refreshSystemReady(true)
        }
        autoActivated = this.commitNewAccount(target, tokenHome, email)
      } else {
        this.syncFromDisk()
        const record = this.file.accounts.find((row) => row.id === target.id)
        if (!record) throw new Error('目标账号已删除，导入已取消')
        if (email) record.email = email
        this.persist()
      }

      this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      const doneMessage = credNote
        ? `RT 导入成功，但 ACP 登录态写入失败：${credNote}`
        : autoActivated
          ? 'RT 导入成功，已切换到该账号'
          : 'RT 导入成功；点「使用此账号」切换'
      this.setAuth({ phase: 'done', message: doneMessage, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
      return { snapshot: this.snapshot(), message: doneMessage }
    } catch (error) {
      if (target.staging) void rm(target.staging, { recursive: true, force: true }).catch(() => undefined)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!this.disposed) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
        this.log?.warn?.('antigravity-acp: RT 导入失败', message)
      }
      throw new Error(message)
    } finally {
      this.importing = false
    }
  }

  async cancelLogin(): Promise<AccountActionResult> {
    const active = this.login
    if (!active) return { snapshot: this.snapshot(), message: '当前没有进行中的登录' }
    this.login = undefined
    active.cancel()
    await active.listener.close().catch(() => undefined)
    if (active.target.staging) void rm(active.target.staging, { recursive: true, force: true }).catch(() => undefined)
    this.setAuth({ phase: 'cancelled', message: '已取消登录', accountId: active.target.id })
    return { snapshot: this.snapshot(), message: '已取消登录' }
  }

  activate(id: string): AccountActionResult {
    this.syncFromDisk()
    if (id !== SYSTEM_ACCOUNT_ID) {
      const record = this.file.accounts.find((row) => row.id === id)
      if (!record) throw new Error('账号不存在或已删除')
      record.lastUsedAt = this.now()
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
    // 若该账号正在重新登录，先中止并清理监听与临时目录，防止换码完成后把凭据写回已删目录。
    if (this.login?.target.id === id) {
      const active = this.login
      this.login = undefined
      active.cancel()
      await active.listener.close().catch(() => undefined)
      if (active.target.staging) {
        await rm(active.target.staging, { recursive: true, force: true }).catch(() => undefined)
      }
      this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: id })
    }
    const [removed] = this.file.accounts.splice(index, 1)
    if (this.file.activeAccountId === id) {
      this.file.activeAccountId = SYSTEM_ACCOUNT_ID
    }
    this.persist()
    this.revisions.delete(id)
    if (removed?.dir) {
      await rm(removed.dir, { recursive: true, force: true }).catch(() => undefined)
    }
    this.emitChange({ kind: 'remove', accountId: id })
    return { snapshot: this.snapshot(), message: `已删除账号「${removed?.alias ?? id}」` }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.authReset) { clearTimeout(this.authReset); this.authReset = undefined }
    const active = this.login
    this.login = undefined
    if (active) {
      active.cancel()
      await active.listener.close().catch(() => undefined)
      if (active.target.staging) await rm(active.target.staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private async finishLogin(
    active: ActiveLogin,
    client: OAuthClientMeta,
    callbackPromise: Promise<{ code: string; state: string }>,
  ): Promise<void> {
    const { target, verifier, redirectUri } = active
    try {
      const callback = await callbackPromise
      await active.listener.close().catch(() => undefined)
      if (this.login !== active || this.disposed) return

      this.setAuth({ phase: 'exchanging', message: '已收到授权，正在换取登录态…', accountId: target.id, startedAt: this.auth.startedAt })
      const tokens = await exchangeCode({
        code: callback.code,
        verifier,
        client,
        fetchImpl: this.fetchImpl,
        redirectUri,
        now: this.now,
      })
      if (this.login !== active || this.disposed) {
        if (target.staging) void rm(target.staging, { recursive: true, force: true }).catch(() => undefined)
        return
      }
      if (!tokens.refreshToken) {
        throw new Error('Google 未返回 refresh_token；请重新授权并确认 consent')
      }
      const email = await fetchUserEmail(tokens.accessToken, this.fetchImpl)

      if (target.kind === 'relogin') {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          if (this.login === active) this.login = undefined
          this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: target.id })
          return
        }
      }

      let tokenHome = target.staging ?? target.home
      await mkdir(join(tokenHome, '.gemini'), { recursive: true })
      await writeCliTokenFile(tokenHome, tokens)

      if (target.kind === 'add') {
        await rm(target.home, { recursive: true, force: true }).catch(() => undefined)
        await mkdir(this.baseDir, { recursive: true })
        await rename(target.staging as string, target.home)
        tokenHome = target.home
      }

      let credNote: string | undefined
      try {
        await this.writeCredentials({ home: tokenHome, client, tokens })
      } catch (error) {
        credNote = error instanceof Error ? error.message : String(error)
      }

      if (this.login !== active || this.disposed) {
        if (target.kind === 'add') void rm(tokenHome, { recursive: true, force: true }).catch(() => undefined)
        return
      }

      let autoActivated = false
      if (target.kind === 'add') {
        if (this.activeRecordId() === SYSTEM_ACCOUNT_ID && !this.tokenExists(this.homeDir, false) && this.readKeyring) {
          await this.refreshSystemReady(true)
        }
        autoActivated = this.commitNewAccount(target, tokenHome, email)
      } else {
        this.syncFromDisk()
        const record = this.file.accounts.find((row) => row.id === target.id)
        if (!record) {
          this.login = undefined
          void rm(tokenHome, { recursive: true, force: true }).catch(() => undefined)
          this.setAuth({ phase: 'cancelled', message: '目标账号已删除，登录已取消', accountId: target.id })
          return
        }
        if (email) record.email = email
        this.persist()
      }
      this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      this.login = undefined
      const doneMessage = credNote
        ? `登录成功，但 ACP 登录态写入失败：${credNote}`
        : autoActivated
          ? '登录成功，已切换到该账号'
          : '登录成功；点「使用此账号」切换'
      this.setAuth({ phase: 'done', message: doneMessage, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
    } catch (error) {
      if (this.login === active) this.login = undefined
      await active.listener.close().catch(() => undefined)
      if (target.staging) void rm(target.staging, { recursive: true, force: true }).catch(() => undefined)
      if (this.disposed) return
      if (error instanceof CallbackRejected && error.reason === 'cancelled') return
      const message = error instanceof Error ? error.message : String(error)
      this.setAuth({ phase: 'failed', message, accountId: target.id })
      this.log?.warn?.('antigravity-acp: 账号登录失败', error)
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
      : this.tokenExists(this.file.accounts.find((row) => row.id === activeId)?.dir ?? '', true)
    if (!activeReady) {
      this.file.activeAccountId = record.id
      record.lastUsedAt = this.now()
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
    } catch {
      // 保留内存快照，避免瞬时读盘失败打断运行。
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
    return this.tokenExists(this.homeDir, false) || this.systemKeyringReady
  }

  private tokenExists(home: string, checkAcpToken: boolean): boolean {
    if (!home) return false
    if (existsSync(join(home, ...CLI_TOKEN_SUBPATH))) return true
    return checkAcpToken && existsSync(join(home, ...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME))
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
