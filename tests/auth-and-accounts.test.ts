/**
 * 账号域与合规路径回归测试：
 * - 官方 `--gemini-dir` 隔离元数据、fail-closed 隔离标记、日志邮箱解析与 RT 种子写入（零 `client_secret`）；
 * - `extractVerificationUrl` 严格白名单（仅 `accounts.google.com/v3/signin/continue` → `auth_success_gemini`）
 *   与 `fetchAgyUsage` 的 `VALIDATION_REQUIRED` / `token-missing` 处理；
 * - `AccountsManager` 完整状态机（官方 `agy acp --login`、fail-closed 隔离自证、RT 官方校验导入、并发/取消/删除）；
 * - 实机测试（本机有官方 `agy` 时运行）：真实 `agy acp --login` URL 生成、空目录隔离验证、
 *   系统账号 `--log-file` 状态与邮箱探测、真实 `agy --output-format json --print /usage` 与未登录快速中止。
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import type { AgyAuthDriver, AgyInteractiveLoginSession } from '../src/accounts/agy-auth-driver.js'
import {
  CLI_TOKEN_SUBPATH,
  clearIsolationUnverified,
  emailFromAgyLog,
  ensureAccountSubdirs,
  hasIsolatedStoreFile,
  hasUpdatedIsolatedStoreFile,
  hasVerifiedIsolatedSignIn,
  isIsolationUnverified,
  isolationArgsForAccount,
  markIsolationUnverified,
  snapshotIsolatedStoreFiles,
  writeRefreshTokenSeed,
} from '../src/accounts/isolation.js'
import { AccountsManager, extractRefreshTokenInput } from '../src/accounts/manager.js'
import { createSubprocessCliRun, extractVerificationUrl, fetchAgyUsage } from '../src/runtime/agy-cli.js'
import { resolveHttpsProxy } from '../src/runtime/proxy.js'
import {
  createRealSubprocessRuntime,
  REAL_AGY_BIN,
  REAL_CLI_TOKEN_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('accounts isolation, verification whitelist & AccountsManager', () => {
  it('isolation helpers enforce metadata-only checks, fail-closed marker, log email parsing, and secret-free RT seed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-iso-unit-'))
    dirs.push(dir)

    ensureAccountSubdirs(dir)
    expect(hasIsolatedStoreFile(dir)).toBe(false)
    expect(hasVerifiedIsolatedSignIn(dir)).toBe(false)

    // 非凭据文件（含 agy 新增缓存文件）均不得误判为已登录
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'installation_id'), 'uuid-1')
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'cli.log'), 'hello')
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'mcp_oauth_tokens.json'), '{}')
    expect(hasIsolatedStoreFile(dir)).toBe(false)

    const before = snapshotIsolatedStoreFiles(dir)
    markIsolationUnverified(dir)
    expect(isIsolationUnverified(dir)).toBe(true)

    // 写入 RT 种子（不含 client_id / client_secret）
    const seedPath = await writeRefreshTokenSeed(dir, '1//0g-sample-rt-token')
    const raw = JSON.parse(readFileSync(seedPath, 'utf8')) as Record<string, unknown>
    expect(raw.client_id).toBeUndefined()
    expect(raw.client_secret).toBeUndefined()
    expect((raw.token as { refresh_token?: string }).refresh_token).toBe('1//0g-sample-rt-token')
    expect((raw.token as { expiry?: string }).expiry).toBe('1970-01-01T00:00:00Z')

    const after = snapshotIsolatedStoreFiles(dir)
    expect(hasUpdatedIsolatedStoreFile(before, after)).toBe(true)
    // 仍带 unverified 标记时，fail-closed 视为未就绪
    expect(hasVerifiedIsolatedSignIn(dir)).toBe(false)

    clearIsolationUnverified(dir)
    expect(isIsolationUnverified(dir)).toBe(false)
    expect(hasVerifiedIsolatedSignIn(dir)).toBe(true)

    // 参数构造：隔离账号带 --gemini-dir / --app-data-dir，系统账号为空
    expect(isolationArgsForAccount(dir)).toEqual([
      '--gemini-dir',
      join(dir, '.gemini'),
      '--app-data-dir',
      'antigravity-cli',
    ])
    expect(isolationArgsForAccount(undefined)).toEqual([])

    // 日志邮箱提取（取最后一次合法匹配，忽略非邮箱）
    const log = [
      'I1201 21:00:00 server_oauth.go:221] applyAuthResult: email=first@example.com, authMethod=consumer',
      'I1201 21:00:01 server_oauth.go:226] OAuth: authenticated successfully as real.user@gmail.com',
    ].join('\n')
    expect(emailFromAgyLog(log)).toBe('real.user@gmail.com')
    expect(emailFromAgyLog('OAuth: authenticated successfully as not-an-email')).toBeUndefined()
  })

  it('extractVerificationUrl strictly whitelists Google sign-in continuation URLs and fetchAgyUsage surfaces verification-required', async () => {
    const validUrl = 'https://accounts.google.com/v3/signin/continue?dsh=S123&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini'
    expect(extractVerificationUrl(`VALIDATION_REQUIRED: Please verify your account at ${validUrl}.`)).toBe(validUrl)

    // 拒绝非 accounts.google.com、错误 continue 目标或不含验证提示的链接
    expect(extractVerificationUrl(`Please verify your account at https://evil.example.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini`)).toBeUndefined()
    expect(extractVerificationUrl(`Please verify your account at https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fevil.example.com`)).toBeUndefined()
    expect(extractVerificationUrl(`Normal text mentioning ${validUrl}`)).toBeUndefined()

    const quota = await fetchAgyUsage(
      async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          status: 'ERROR',
          error: `Please verify your account to continue: ${validUrl}`,
        }),
        stderr: '',
      }),
      '/usr/local/bin/agy',
    )
    expect(quota.status).toBe('error')
    expect(quota.error?.code).toBe('verification-required')
    expect(quota.error?.verificationUrl).toBe(validUrl)
  })

  it('AccountsManager drives official agy interactive login with fail-closed isolation verification and cancel/remove cleanup', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-mgr-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-mgr-sys-'))
    dirs.push(baseDir, sysHome)

    let simulateLeak = false
    let submittedCode: string | undefined
    let resolveLogin!: (v: { email?: string }) => void
    let rejectLogin!: (e: Error) => void

    const driver: AgyAuthDriver = {
      async startInteractiveLogin({ accountDir }) {
        const result = new Promise<{ email?: string }>((resolve, reject) => {
          resolveLogin = resolve
          rejectLogin = reject
        })
        const session: AgyInteractiveLoginSession = {
          authUrl: 'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',
          submitCode(raw) {
            submittedCode = raw
            if (!simulateLeak) {
              ensureAccountSubdirs(accountDir)
              writeFileSync(join(accountDir, ...CLI_TOKEN_SUBPATH), '{"token":{"refresh_token":"rt-written-by-agy"}}')
            }
            resolveLogin({ email: 'alice@gmail.com' })
          },
          cancel() {
            rejectLogin(new Error('登录已取消'))
          },
          result,
        }
        return session
      },
      async probeAccountStatus({ accountDir }) {
        if (!accountDir) return { signedIn: false }
        return { signedIn: true, email: 'alice@gmail.com' }
      },
    }

    const mgr = new AccountsManager({ baseDir, homeDir: sysHome, authDriver: driver, randomId: () => 'acc_test_1' })

    // 1. 正常登录流程：等待 → 提交回调 → 隔离自证通过 → 落盘并自动激活（因系统账号未登录）
    const started = await mgr.startLogin({ mode: 'add', alias: '工作号' })
    expect(started.snapshot.auth.phase).toBe('waiting')
    expect(started.snapshot.auth.authUrl).toContain('antigravity.google%2Foauth-callback')

    mgr.submitCallback('https://antigravity.google/oauth-callback?code=4/0A-demo-code')
    expect(submittedCode).toBe('https://antigravity.google/oauth-callback?code=4/0A-demo-code')

    await new Promise((r) => setTimeout(r, 30))
    const snap = mgr.snapshot()
    expect(snap.auth.phase).toBe('done')
    expect(snap.activeAccountId).toBe('acc_test_1')
    const added = snap.accounts.find((a) => a.id === 'acc_test_1')
    expect(added?.email).toBe('alice@gmail.com')
    expect(added?.ready).toBe(true)

    // 2. Fail-closed：若 agy 未向隔离目录写凭据，登录必须失败且不新增账号
    simulateLeak = true
    const mgr2 = new AccountsManager({ baseDir, homeDir: sysHome, authDriver: driver, randomId: () => 'acc_leak' })
    await mgr2.startLogin({ mode: 'add', alias: '泄露测试' })
    mgr2.submitCallback('4/0A-leak-code')
    await new Promise((r) => setTimeout(r, 30))
    const snap2 = mgr2.snapshot()
    expect(snap2.auth.phase).toBe('failed')
    expect(snap2.auth.message).toContain('隔离')
    expect(snap2.accounts.some((a) => a.id === 'acc_leak')).toBe(false)

    await mgr.dispose()
    await mgr2.dispose()
  })

  it('AccountsManager imports refresh_token via official agy probe without client_secret and protects existing account on failure', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rt-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-rt-sys-'))
    dirs.push(baseDir, sysHome)

    expect(extractRefreshTokenInput('1//0g-raw-token-12345')).toBe('1//0g-raw-token-12345')
    expect(extractRefreshTokenInput('refresh_token=1//0g-kv-token-12345')).toBe('1//0g-kv-token-12345')
    expect(extractRefreshTokenInput(JSON.stringify({ token: { refresh_token: '1//0g-nested-12345' } }))).toBe('1//0g-nested-12345')
    expect(() => extractRefreshTokenInput('   ')).toThrow()
    expect(() => extractRefreshTokenInput('{}')).toThrow()

    let nextProbe: { signedIn: boolean; email?: string; error?: string } = { signedIn: true, email: 'bob@gmail.com' }
    let observedSeedJson: Record<string, unknown> | undefined

    const driver: AgyAuthDriver = {
      async startInteractiveLogin() {
        throw new Error('not used')
      },
      async probeAccountStatus({ accountDir }) {
        if (!accountDir) return { signedIn: false }
        const seedFile = join(accountDir, ...CLI_TOKEN_SUBPATH)
        if (existsSync(seedFile)) {
          observedSeedJson = JSON.parse(readFileSync(seedFile, 'utf8')) as Record<string, unknown>
        }
        return nextProbe
      },
    }

    const mgr = new AccountsManager({ baseDir, homeDir: sysHome, authDriver: driver, randomId: () => 'acc_rt_1' })
    const res = await mgr.importRefreshToken({
      alias: 'RT账号',
      refreshToken: JSON.stringify({ token: { refresh_token: '1//0g-valid-rt-token' } }),
    })
    expect(res.snapshot.activeAccountId).toBe('acc_rt_1')
    expect(res.snapshot.accounts.find((a) => a.id === 'acc_rt_1')?.email).toBe('bob@gmail.com')
    expect(res.snapshot.accounts.find((a) => a.id === 'acc_rt_1')?.ready).toBe(true)
    expect(observedSeedJson?.client_secret).toBeUndefined()
    expect((observedSeedJson?.token as { refresh_token?: string })?.refresh_token).toBe('1//0g-valid-rt-token')

    // 重登传入无效 RT 时必须报错且不能破坏已有可用账号
    nextProbe = { signedIn: false }
    await expect(
      mgr.importRefreshToken({ mode: 'relogin', id: 'acc_rt_1', refreshToken: '1//0g-bad-rt-token' }),
    ).rejects.toThrow(/无效|过期/)
    expect(mgr.snapshot().accounts.find((a) => a.id === 'acc_rt_1')?.ready).toBe(true)

    await mgr.dispose()
  })

  it('AccountsManager relogin uses staging dir so cancel/leak/failure never bricks existing account, and avoids unhandledRejection during openBrowser', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-relogin-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-relogin-sys-'))
    dirs.push(baseDir, sysHome)

    const accId = 'acc_relogin_1'
    const accDir = join(baseDir, accId)
    ensureAccountSubdirs(accDir)
    writeFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), '{"token":{"refresh_token":"original-valid-rt"}}')
    writeFileSync(join(baseDir, 'accounts.json'), JSON.stringify({
      version: 1,
      activeAccountId: accId,
      accounts: [{ id: accId, alias: '主力号', email: 'orig@example.com', dir: accDir, createdAt: Date.now() }],
    }))

    let mode: 'cancel' | 'leak' | 'success' | 'early-crash' = 'cancel'
    let resolveLogin!: (v: { email?: string }) => void
    let rejectLogin!: (e: Error) => void

    const driver: AgyAuthDriver = {
      async startInteractiveLogin({ accountDir }) {
        // 必须运行在独立 staging 目录，绝不可直接碰线上 accDir
        expect(accountDir).not.toBe(accDir)
        if (mode === 'early-crash') {
          const result = (async () => {
            await new Promise((r) => setTimeout(r, 10))
            throw new Error('官方 agy 登录失败（退出码 1）')
          })()
          void result.catch(() => undefined)
          return {
            authUrl: 'https://accounts.google.com/o/oauth2/auth?x=crash',
            submitCode() {},
            cancel() {},
            result,
          }
        }
        const result = new Promise<{ email?: string }>((resolve, reject) => {
          resolveLogin = resolve
          rejectLogin = reject
        })
        void result.catch(() => undefined)
        return {
          authUrl: 'https://accounts.google.com/o/oauth2/auth?x=relogin',
          submitCode() {
            if (mode === 'success') {
              ensureAccountSubdirs(accountDir)
              writeFileSync(join(accountDir, ...CLI_TOKEN_SUBPATH), '{"token":{"refresh_token":"new-valid-rt"}}')
            }
            resolveLogin({ email: 'new@example.com' })
          },
          cancel() {
            rejectLogin(new Error('登录已取消'))
          },
          result,
        }
      },
      async probeAccountStatus() {
        return { signedIn: true, email: 'new@example.com' }
      },
    }

    const mgr = new AccountsManager({
      baseDir,
      homeDir: sysHome,
      authDriver: driver,
      openBrowser: async () => { await new Promise((r) => setTimeout(r, 40)); return false },
    })

    // 1. 取消 relogin：原账号目录必须保持 ready=true 且凭据原封不动
    await mgr.startLogin({ mode: 'relogin', id: accId })
    await mgr.cancelLogin()
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(true)
    expect(mgr.snapshot().accounts.find((a) => a.id === accId)?.ready).toBe(true)
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('original-valid-rt')

    // 2. relogin 时 agy 未在 staging 写入凭据（模拟泄露回系统钥匙串）：必须被隔离自证拦截且保留原账号
    mode = 'leak'
    await mgr.startLogin({ mode: 'relogin', id: accId })
    mgr.submitCallback('4/0A-leak-relogin')
    await new Promise((r) => setTimeout(r, 30))
    expect(mgr.snapshot().auth.phase).toBe('failed')
    expect(mgr.snapshot().auth.message).toContain('隔离')
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(true)
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('original-valid-rt')

    // 3. openBrowser 等待期间登录进程提前崩溃：零 unhandledRejection，状态正确转 failed，原账号完好
    mode = 'early-crash'
    let unhandled: unknown
    const onUnhandled = (reason: unknown) => { unhandled = reason }
    process.on('unhandledRejection', onUnhandled)
    try {
      await mgr.startLogin({ mode: 'relogin', id: accId })
      await new Promise((r) => setTimeout(r, 40))
      expect(unhandled).toBeUndefined()
      expect(mgr.snapshot().auth.phase).toBe('failed')
      expect(hasVerifiedIsolatedSignIn(accDir)).toBe(true)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // 4. 正常 relogin 成功：原子替换新凭据并更新邮箱
    mode = 'success'
    await mgr.startLogin({ mode: 'relogin', id: accId })
    mgr.submitCallback('4/0A-ok-relogin')
    await new Promise((r) => setTimeout(r, 40))
    expect(mgr.snapshot().auth.phase).toBe('done')
    expect(mgr.snapshot().accounts.find((a) => a.id === accId)?.email).toBe('new@example.com')
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(true)
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('new-valid-rt')

    await mgr.dispose()
  })

  it('AccountsManager blocks concurrent startLogin/importRefreshToken during startup and cleans up when cancelled or disposed mid-start', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-login-race-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-login-race-sys-'))
    dirs.push(baseDir, sysHome)

    let startCalls = 0
    let cancelCalls = 0
    let openBrowserCalls = 0
    let releaseStart!: (session: AgyInteractiveLoginSession) => void
    let startEntered!: () => void
    let startEnteredPromise = new Promise<void>((r) => { startEntered = r })

    const makeSession = (): AgyInteractiveLoginSession => {
      let rejectResult!: (err: Error) => void
      const result = new Promise<{ email?: string }>((_resolve, reject) => { rejectResult = reject })
      void result.catch(() => undefined)
      return {
        authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=race',
        submitCode() {},
        cancel() {
          cancelCalls += 1
          rejectResult(new Error('cancelled'))
        },
        result,
      }
    }

    const driver: AgyAuthDriver = {
      startInteractiveLogin() {
        startCalls += 1
        startEntered()
        return new Promise<AgyInteractiveLoginSession>((resolve) => {
          releaseStart = resolve
        })
      },
      async probeAccountStatus() {
        return { signedIn: false }
      },
    }

    let openBrowserGate: Promise<boolean> | undefined
    let releaseBrowser!: (ok: boolean) => void
    const mgr = new AccountsManager({
      baseDir,
      homeDir: sysHome,
      authDriver: driver,
      openBrowser: async () => {
        openBrowserCalls += 1
        return openBrowserGate ? await openBrowserGate : true
      },
    })

    // 1. startInteractiveLogin 尚未返回前，并发 startLogin / importRefreshToken 必须被同步锁拒绝
    const firstStart = mgr.startLogin({ mode: 'add', alias: 'First' })
    await startEnteredPromise
    expect(startCalls).toBe(1)
    await expect(mgr.startLogin({ mode: 'add', alias: 'Second' })).rejects.toThrow(/进行中/)
    await expect(mgr.importRefreshToken({ refreshToken: '1//0g-concurrent-rt-12345' })).rejects.toThrow(/进行中/)
    expect(startCalls).toBe(1)

    // 2. 启动等待期间 cancelLogin()：后续 driver 返回的 session 必须立刻被 cancel()，且不得打开浏览器
    const cancelled = await mgr.cancelLogin()
    expect(cancelled.snapshot.auth.phase).toBe('cancelled')
    releaseStart(makeSession())
    await expect(firstStart).rejects.toThrow(/取消/)
    expect(cancelCalls).toBe(1)
    expect(openBrowserCalls).toBe(0)
    expect(mgr.snapshot().auth.phase).toBe('cancelled')

    // 3. openBrowser 等待期间 cancelLogin()：不能把已取消状态覆盖回 waiting
    startEnteredPromise = new Promise<void>((r) => { startEntered = r })
    openBrowserGate = new Promise<boolean>((r) => { releaseBrowser = r })
    const secondStart = mgr.startLogin({ mode: 'add', alias: 'Second' })
    await startEnteredPromise
    releaseStart(makeSession())
    await new Promise((r) => setTimeout(r, 10))
    expect(openBrowserCalls).toBe(1)
    await mgr.cancelLogin()
    expect(cancelCalls).toBe(2)
    releaseBrowser(true)
    await secondStart
    expect(mgr.snapshot().auth.phase).toBe('cancelled')

    // 4. 启动等待期间 dispose()：driver 返回后必须立即终止孤儿 session 且不打开浏览器
    openBrowserGate = undefined
    startEnteredPromise = new Promise<void>((r) => { startEntered = r })
    const thirdStart = mgr.startLogin({ mode: 'add', alias: 'Third' })
    await startEnteredPromise
    await mgr.dispose()
    releaseStart(makeSession())
    await expect(thirdStart).rejects.toThrow(/卸载/)
    expect(cancelCalls).toBe(3)
    expect(openBrowserCalls).toBe(1)
  })

  it('startInteractiveLogin sets SSH_CONNECTION=1 to suppress agy internal OpenBrowser in isolated HOME (Issue #18)', async () => {
    const accountDir = mkdtempSync(join(tmpdir(), 'agy-ssh-env-'))
    dirs.push(accountDir)

    let spawnedEnv: Record<string, string | undefined> | undefined
    let spawnedArgv: string[] | undefined
    let resolveDone!: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void

    const subprocess = {
      spawn(opts: { argv: string[]; env?: Record<string, string | undefined> }) {
        spawnedArgv = opts.argv
        spawnedEnv = opts.env
        const stdout = new EventEmitter()
        const stderr = new EventEmitter()
        const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          resolveDone = resolve
        })
        queueMicrotask(() => {
          stdout.emit(
            'data',
            'Visit https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code\n',
          )
        })
        return {
          stdout,
          stderr,
          stdin: { write() {} },
          done,
          terminate() {
            resolveDone({ exitCode: null, signal: 'SIGTERM' })
          },
          waitForExit: () => done,
        }
      },
    } as unknown as SubprocessRuntime

    const driver = createAgyAuthDriver({
      subprocess,
      resolveCliPath: () => '/fake/bin/agy',
    })

    const session = await driver.startInteractiveLogin({ accountDir, timeoutMs: 10_000 })
    expect(spawnedArgv).toContain('--login')
    expect(spawnedEnv?.SSH_CONNECTION).toBe('1')
    expect(session.authUrl).toBe(
      'https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code',
    )
    session.cancel()
    resolveDone({ exitCode: 1, signal: null })
    await expect(session.result).rejects.toThrow(/取消/)
  })

  it.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)(
    'real agy 1.5+: interactive --login prints official URL, empty --gemini-dir is isolated, system probe reads email, and /usage aborts fast when unauthenticated',
    async () => {
      const emptyDir = mkdtempSync(join(tmpdir(), 'agy-real-empty-'))
      const loginDir = mkdtempSync(join(tmpdir(), 'agy-real-login-'))
      dirs.push(emptyDir, loginDir)

      const { runtime, killAll } = createRealSubprocessRuntime()
      const proxy = resolveHttpsProxy(undefined)
      const driver = createAgyAuthDriver({
        subprocess: runtime,
        resolveCliPath: () => REAL_AGY_BIN,
        readProxy: () => proxy,
      })
      const cliRun = createSubprocessCliRun(runtime, () => proxy)

      try {
        // 1. 官方 agy acp --login 在隔离目录迅速吐出官方 Google OAuth URL 并干净取消
        const loginSession = await driver.startInteractiveLogin({ accountDir: loginDir, timeoutMs: 30_000 })
        expect(loginSession.authUrl).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\//)
        loginSession.cancel()
        await expect(loginSession.result).rejects.toThrow()

        // 2. 空隔离目录必须严格未登录（证明 --gemini-dir + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 绝不穿透系统登录）
        const emptyProbe = await driver.probeAccountStatus({ accountDir: emptyDir, timeoutMs: 15_000 })
        expect(emptyProbe.signedIn).toBe(false)

        // 3. 系统账号通过官方 agy acp --log-file 探测已登录与邮箱（零打开凭据文件）
        const sysProbe = await driver.probeAccountStatus({ timeoutMs: 20_000 })
        expect(sysProbe.signedIn).toBe(true)
        expect(sysProbe.email).toMatch(/@/)

        // 4. 未登录隔离目录跑 agy /usage 必须快速中止（< 15s，不得卡满 45s 超时）
        mkdirSync(join(emptyDir, '.gemini', 'antigravity-cli'), { recursive: true })
        const t0 = Date.now()
        const unauthQuota = await fetchAgyUsage(cliRun, REAL_AGY_BIN!, emptyDir)
        expect(Date.now() - t0).toBeLessThan(15_000)
        expect(unauthQuota.status).toBe('error')
        expect(unauthQuota.error?.code).toBe('token-missing')
      } finally {
        killAll()
      }
    },
    60_000,
  )
})
