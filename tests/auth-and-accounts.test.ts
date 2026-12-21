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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgyAuthDriver, AgyInteractiveLoginSession } from '../src/accounts/agy-auth-driver.js'
import { createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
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
import { ACCOUNTS_DIR_ENV, resolveAccountsDir } from '../src/accounts/paths.js'
import { isContainedDir, loadAccountsFile } from '../src/accounts/store.js'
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
    const validUrl =
      'https://accounts.google.com/v3/signin/continue?dsh=S123&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini'
    expect(extractVerificationUrl(`VALIDATION_REQUIRED: Please verify your account at ${validUrl}.`)).toBe(validUrl)

    // 拒绝非 accounts.google.com、错误 continue 目标或不含验证提示的链接
    expect(
      extractVerificationUrl(
        `Please verify your account at https://evil.example.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini`,
      ),
    ).toBeUndefined()
    expect(
      extractVerificationUrl(
        `Please verify your account at https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fevil.example.com`,
      ),
    ).toBeUndefined()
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
          authUrl:
            'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',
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

    await vi.waitFor(() => expect(mgr.snapshot().auth.phase).toBe('done'))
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
    await vi.waitFor(() => expect(mgr2.snapshot().auth.phase).toBe('failed'))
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
    expect(extractRefreshTokenInput(JSON.stringify({ token: { refresh_token: '1//0g-nested-12345' } }))).toBe(
      '1//0g-nested-12345',
    )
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
    writeFileSync(
      join(baseDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeAccountId: accId,
        accounts: [{ id: accId, alias: '主力号', email: 'orig@example.com', dir: accDir, createdAt: Date.now() }],
      }),
    )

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
      openBrowser: async () => {
        await new Promise((r) => setTimeout(r, 40))
        return false
      },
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
    await vi.waitFor(() => expect(mgr.snapshot().auth.phase).toBe('failed'))
    expect(mgr.snapshot().auth.phase).toBe('failed')
    expect(mgr.snapshot().auth.message).toContain('隔离')
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(true)
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('original-valid-rt')

    // 3. openBrowser 等待期间登录进程提前崩溃：零 unhandledRejection，状态正确转 failed，原账号完好
    mode = 'early-crash'
    let unhandled: unknown
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await mgr.startLogin({ mode: 'relogin', id: accId })
      await vi.waitFor(() => expect(mgr.snapshot().auth.phase).toBe('failed'))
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
    await vi.waitFor(() => expect(mgr.snapshot().auth.phase).toBe('done'))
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
    let startEnteredPromise = new Promise<void>((r) => {
      startEntered = r
    })

    const makeSession = (): AgyInteractiveLoginSession => {
      let rejectResult!: (err: Error) => void
      const result = new Promise<{ email?: string }>((_resolve, reject) => {
        rejectResult = reject
      })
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
    startEnteredPromise = new Promise<void>((r) => {
      startEntered = r
    })
    openBrowserGate = new Promise<boolean>((r) => {
      releaseBrowser = r
    })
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
    startEnteredPromise = new Promise<void>((r) => {
      startEntered = r
    })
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

  it('finishLogin rechecks cancel/lock after refreshSystemReady(true) without committing cancelled account or wiping a newer login', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-finish-race-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-finish-race-sys-'))
    dirs.push(baseDir, sysHome)

    let seq = 0
    let probeSystemEntered!: () => void
    const probeSystemEnteredPromise = new Promise<void>((r) => {
      probeSystemEntered = r
    })
    let releaseSystemProbe!: (res: { signedIn: boolean; email?: string }) => void
    let systemProbeCount = 0

    const driver: AgyAuthDriver = {
      async startInteractiveLogin({ accountDir }) {
        const idx = ++seq
        let resolveLogin!: (v: { email?: string }) => void
        let rejectLogin!: (e: Error) => void
        const result = new Promise<{ email?: string }>((res, rej) => {
          resolveLogin = res
          rejectLogin = rej
        })
        void result.catch(() => undefined)
        return {
          authUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=login-${idx}`,
          submitCode() {
            ensureAccountSubdirs(accountDir)
            writeFileSync(join(accountDir, ...CLI_TOKEN_SUBPATH), `{"token":{"refresh_token":"rt-${idx}"}}`)
            resolveLogin({ email: `user${idx}@example.com` })
          },
          cancel() {
            rejectLogin(new Error('登录已取消'))
          },
          result,
        }
      },
      async probeAccountStatus(opts) {
        if (!opts.accountDir) {
          systemProbeCount += 1
          if (systemProbeCount === 1) {
            probeSystemEntered()
            return await new Promise((resolve) => {
              releaseSystemProbe = resolve
            })
          }
          return { signedIn: false }
        }
        return { signedIn: true }
      },
    }

    let idIdx = 0
    const mgr = new AccountsManager({
      baseDir,
      homeDir: sysHome,
      authDriver: driver,
      randomId: () => `acc_login_${++idIdx}`,
    })

    // 1. 启动首次登录并提交回调，进入 refreshSystemReady(true) 长时间等待
    await mgr.startLogin({ mode: 'add', alias: 'First Cancelled' })
    mgr.submitCallback('4/0A-first')
    await probeSystemEnteredPromise

    // 2. 在 refreshSystemReady(true) 等待期间取消首次登录，并立即发起第二次登录
    await mgr.cancelLogin()
    await mgr.startLogin({ mode: 'add', alias: 'Second Active' })
    expect(mgr.snapshot().auth.phase).toBe('waiting')
    expect(mgr.snapshot().auth.accountId).toBe('acc_login_2')

    // 3. 放行首次登录的 refreshSystemReady(true)：既不能落盘 acc_login_1，也不能抹掉 acc_login_2 的登录锁
    releaseSystemProbe({ signedIn: false })
    await new Promise((r) => setTimeout(r, 30))

    expect(mgr.snapshot().accounts.some((a) => a.id === 'acc_login_1')).toBe(false)
    expect(existsSync(join(baseDir, 'acc_login_1'))).toBe(false)
    expect(mgr.snapshot().auth.phase).toBe('waiting')
    expect(mgr.snapshot().auth.accountId).toBe('acc_login_2')

    // 4. 第二次登录仍持有锁，可以正常 submitCallback 并完成落盘
    mgr.submitCallback('4/0A-second')
    await vi.waitFor(() => expect(mgr.snapshot().auth.phase).toBe('done'))
    expect(mgr.snapshot().auth.phase).toBe('done')
    expect(mgr.snapshot().accounts.some((a) => a.id === 'acc_login_1')).toBe(false)
    expect(mgr.snapshot().accounts.some((a) => a.id === 'acc_login_2')).toBe(true)
    expect(existsSync(join(baseDir, 'acc_login_2'))).toBe(true)

    await mgr.dispose()
  })

  it('importRefreshToken(relogin) racing with remove(id) cleans up without leaving credential directories behind', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rt-remove-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-rt-remove-sys-'))
    dirs.push(baseDir, sysHome)

    let probeGate: Promise<void> | undefined
    let probeEntered: (() => void) | undefined
    const driver: AgyAuthDriver = {
      async startInteractiveLogin() {
        throw new Error('unused')
      },
      async probeAccountStatus(opts) {
        if (opts.accountDir && probeGate) {
          probeEntered?.()
          await probeGate
        }
        return { signedIn: true, email: 'rt@example.com' }
      },
    }

    let hookGate: Promise<void> | undefined
    let hookEntered: (() => void) | undefined
    const mgr = new AccountsManager({
      baseDir,
      homeDir: sysHome,
      authDriver: driver,
      beforeReplaceOrRemoveAccountDir: async () => {
        if (hookGate) {
          hookEntered?.()
          await hookGate
        }
      },
    })

    // 准备账号 1：在 probeAccountStatus 等待期间并发 remove(acc1)
    const added1 = await mgr.importRefreshToken({
      mode: 'add',
      alias: 'Acc1',
      refreshToken: '1//0g-rt-seed-acc1-12345',
    })
    const acc1Id = added1.snapshot.accounts.find((a) => !a.system)!.id
    const acc1Dir = mgr.resolve(acc1Id)!.dir!
    expect(existsSync(acc1Dir)).toBe(true)

    let releaseProbe!: () => void
    probeGate = new Promise<void>((r) => {
      releaseProbe = r
    })
    const probeEnteredPromise = new Promise<void>((r) => {
      probeEntered = r
    })

    const relogin1 = mgr.importRefreshToken({ mode: 'relogin', id: acc1Id, refreshToken: '1//0g-rt-relogin-1-12345' })
    await probeEnteredPromise
    await mgr.remove(acc1Id)
    releaseProbe()
    await expect(relogin1).rejects.toThrow(/取消|删除/)
    expect(existsSync(acc1Dir)).toBe(false)
    expect(mgr.snapshot().accounts.some((a) => a.id === acc1Id)).toBe(false)

    // 准备账号 2：在 beforeReplaceOrRemoveAccountDir 退位等待期间并发 remove(acc2)
    probeGate = undefined
    const added2 = await mgr.importRefreshToken({
      mode: 'add',
      alias: 'Acc2',
      refreshToken: '1//0g-rt-seed-acc2-12345',
    })
    const acc2Id = added2.snapshot.accounts.find((a) => !a.system)!.id
    const acc2Dir = mgr.resolve(acc2Id)!.dir!

    let releaseHook!: () => void
    hookGate = new Promise<void>((r) => {
      releaseHook = r
    })
    const hookEnteredPromise = new Promise<void>((r) => {
      hookEntered = r
    })

    const relogin2 = mgr.importRefreshToken({ mode: 'relogin', id: acc2Id, refreshToken: '1//0g-rt-relogin-2-12345' })
    await hookEnteredPromise
    hookGate = undefined // remove 自身的退位钩子直接放行
    await mgr.remove(acc2Id)
    releaseHook()
    await expect(relogin2).rejects.toThrow(/取消|删除/)
    expect(existsSync(acc2Dir)).toBe(false)
    expect(mgr.snapshot().accounts.some((a) => a.id === acc2Id)).toBe(false)

    // 准备账号 3：模拟 remove(acc3) 先删完目录，紧接着 replaceAccountDir 把 staging 移入 target.home 造成复活；
    // importRefreshToken 必须在 catch 中对已移入且已删除目标同步清理 target.home，零凭据残留。
    const added3 = await mgr.importRefreshToken({
      mode: 'add',
      alias: 'Acc3',
      refreshToken: '1//0g-rt-seed-acc3-12345',
    })
    const acc3Id = added3.snapshot.accounts.find((a) => !a.system)!.id
    const acc3Dir = mgr.resolve(acc3Id)!.dir!
    const mgrInternal = mgr as unknown as { replaceAccountDir: (s: string, t: string) => Promise<void> }
    const origReplace = mgrInternal.replaceAccountDir.bind(mgr)
    mgrInternal.replaceAccountDir = async (stagingPath, targetHome) => {
      const heldStaging = `${stagingPath}-in-flight`
      renameSync(stagingPath, heldStaging)
      await mgr.remove(acc3Id)
      expect(existsSync(targetHome)).toBe(false)
      await origReplace(heldStaging, targetHome)
      expect(existsSync(targetHome)).toBe(true)
    }
    await expect(
      mgr.importRefreshToken({ mode: 'relogin', id: acc3Id, refreshToken: '1//0g-rt-relogin-3-12345' }),
    ).rejects.toThrow(/取消|删除/)
    expect(existsSync(acc3Dir)).toBe(false)
    expect(mgr.snapshot().accounts.some((a) => a.id === acc3Id)).toBe(false)

    await mgr.dispose()
  })

  it('invokes and awaits beforeReplaceOrRemoveAccountDir before replacing dir on relogin (interactive + RT) and before deleting dir on remove', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-retire-hook-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-retire-hook-sys-'))
    dirs.push(baseDir, sysHome)

    let interactiveIdx = 0
    const driver: AgyAuthDriver = {
      async startInteractiveLogin({ accountDir }) {
        const n = ++interactiveIdx
        let resolveLogin!: (v: { email?: string }) => void
        const result = new Promise<{ email?: string }>((res) => {
          resolveLogin = res
        })
        return {
          authUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=hook-${n}`,
          submitCode() {
            ensureAccountSubdirs(accountDir)
            writeFileSync(join(accountDir, ...CLI_TOKEN_SUBPATH), `{"token":{"refresh_token":"interactive-rt-${n}"}}`)
            resolveLogin({ email: `interactive${n}@example.com` })
          },
          cancel() {},
          result,
        }
      },
      async probeAccountStatus() {
        return { signedIn: true, email: 'rt-updated@example.com' }
      },
    }

    const hookEvents: Array<{ accountId: string; dirExists: boolean; tokenContent: string }> = []
    let releaseHook: (() => void) | undefined
    let hookCalled: (() => void) | undefined
    let pauseNextHook = false

    const mgr = new AccountsManager({
      baseDir,
      homeDir: sysHome,
      authDriver: driver,
      beforeReplaceOrRemoveAccountDir: async (accountId) => {
        const accPath = join(baseDir, accountId)
        const tokenPath = join(accPath, ...CLI_TOKEN_SUBPATH)
        hookEvents.push({
          accountId,
          dirExists: existsSync(accPath),
          tokenContent: existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8') : '',
        })
        if (pauseNextHook) {
          pauseNextHook = false
          hookCalled?.()
          await new Promise<void>((r) => {
            releaseHook = r
          })
        }
      },
    })

    // 初始创建账号（add 不应触发退位钩子）
    const added = await mgr.importRefreshToken({
      mode: 'add',
      alias: 'Target',
      refreshToken: '1//0g-initial-token-12345',
    })
    const accId = added.snapshot.accounts.find((a) => !a.system)!.id
    const accDir = mgr.resolve(accId)!.dir!
    expect(hookEvents).toHaveLength(0)

    // 1. 交互式 relogin：必须在替换目录前先触发并等待退位钩子
    pauseNextHook = true
    let hookCalledPromise = new Promise<void>((r) => {
      hookCalled = r
    })
    await mgr.startLogin({ mode: 'relogin', id: accId })
    mgr.submitCallback('4/0A-relogin-hook')
    await hookCalledPromise
    expect(hookEvents).toHaveLength(1)
    expect(hookEvents[0]?.accountId).toBe(accId)
    expect(hookEvents[0]?.tokenContent).toContain('1//0g-initial-token-12345')
    // 钩子尚未放行，目录仍保留旧凭据
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('1//0g-initial-token-12345')
    releaseHook!()
    await vi.waitFor(() => expect(mgr.snapshot().auth.phase).toBe('done'))
    expect(mgr.snapshot().auth.phase).toBe('done')
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('interactive-rt-1')

    // 2. RT 导入 relogin：必须在替换目录前先触发并等待退位钩子
    pauseNextHook = true
    hookCalledPromise = new Promise<void>((r) => {
      hookCalled = r
    })
    const rtRelogin = mgr.importRefreshToken({
      mode: 'relogin',
      id: accId,
      refreshToken: '1//0g-rt-relogin-token-99999',
    })
    await hookCalledPromise
    expect(hookEvents).toHaveLength(2)
    expect(hookEvents[1]?.accountId).toBe(accId)
    expect(hookEvents[1]?.tokenContent).toContain('interactive-rt-1')
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('interactive-rt-1')
    releaseHook!()
    await rtRelogin
    expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('1//0g-rt-relogin-token-99999')

    // 3. remove：必须先从配置移除并触发等待退位钩子，再删除目录
    pauseNextHook = true
    hookCalledPromise = new Promise<void>((r) => {
      hookCalled = r
    })
    const removePromise = mgr.remove(accId)
    await hookCalledPromise
    expect(hookEvents).toHaveLength(3)
    expect(hookEvents[2]?.accountId).toBe(accId)
    expect(hookEvents[2]?.dirExists).toBe(true)
    // 钩子等待期间：accounts.json 已移除该账号，目录尚未被删
    expect(mgr.snapshot().accounts.some((a) => a.id === accId)).toBe(false)
    expect(existsSync(accDir)).toBe(true)
    releaseHook!()
    await removePromise
    expect(existsSync(accDir)).toBe(false)

    await mgr.dispose()
  })

  it('AgyAuthDriver redacts secrets before slicing tail and aborts interactive login immediately via signal', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agy-driver-abort-'))
    dirs.push(workDir)

    // 1. 先脱敏后截断：跨越 -300 截断边界的 refresh_token 绝不能泄露后半段
    const leakedToken = '1//0gSuperSecretTokenValueThatCrossesTheThreeHundredCharBoundary9876543210'
    const earlyExitSubprocess: SubprocessRuntime = {
      spawn: () => {
        const stdout = new EventEmitter()
        const stderr = new EventEmitter()
        let resolveDone!: (v: { exitCode: number | null }) => void
        const done = new Promise<{ exitCode: number | null }>((res) => {
          resolveDone = res
        })
        queueMicrotask(() => {
          // 构造使 "refresh_token=" 位于 -300 之前、但 token 后半段落在 -300 之内的输出
          const prefix = 'x'.repeat(80)
          const suffix = 'y'.repeat(260)
          stderr.emit('data', `${prefix} refresh_token=${leakedToken} ${suffix}`)
          resolveDone({ exitCode: 1 })
        })
        return {
          stdin: { write: () => true },
          stdout,
          stderr,
          done,
          collected: {},
          terminate: () => {},
          waitForExit: async () => ({ exitCode: 1 }),
        } as unknown as ReturnType<SubprocessRuntime['spawn']>
      },
    } as unknown as SubprocessRuntime

    const redactDriver = createAgyAuthDriver({
      subprocess: earlyExitSubprocess,
      resolveCliPath: () => '/usr/local/bin/agy',
    })
    await expect(redactDriver.startInteractiveLogin({ accountDir: workDir, timeoutMs: 5_000 })).rejects.toSatisfy(
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        return !msg.includes('Boundary9876543210') && !msg.includes('SuperSecretToken')
      },
    )

    // 2. 预中止 signal：直接抛取消错误，绝不 spawn 子进程
    let spawnCount = 0
    let terminateCalls = 0
    let spawnSignalAborted = false
    let releasePendingDone!: (v: { exitCode: number | null }) => void
    const abortableSubprocess: SubprocessRuntime = {
      spawn: (opts: { signal?: AbortSignal }) => {
        spawnCount += 1
        opts.signal?.addEventListener('abort', () => {
          spawnSignalAborted = true
        })
        const done = new Promise<{ exitCode: number | null }>((res) => {
          releasePendingDone = res
        })
        return {
          stdin: { write: () => true },
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          done,
          collected: {},
          terminate: () => {
            terminateCalls += 1
            releasePendingDone({ exitCode: null })
          },
          waitForExit: async () => ({ exitCode: null }),
        } as unknown as ReturnType<SubprocessRuntime['spawn']>
      },
    } as unknown as SubprocessRuntime

    const abortDriver = createAgyAuthDriver({
      subprocess: abortableSubprocess,
      resolveCliPath: () => '/usr/local/bin/agy',
    })
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      abortDriver.startInteractiveLogin({ accountDir: workDir, timeoutMs: 5_000, signal: preAborted.signal }),
    ).rejects.toThrow(/取消/)
    expect(spawnCount).toBe(0)

    // 3. 启动等待 URL 期间中止 signal：立即 terminate 子进程并中止内部 controller
    const liveAbort = new AbortController()
    const startPromise = abortDriver.startInteractiveLogin({
      accountDir: workDir,
      timeoutMs: 15_000,
      signal: liveAbort.signal,
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(spawnCount).toBe(1)
    const t0 = Date.now()
    liveAbort.abort()
    await expect(startPromise).rejects.toThrow(/取消/)
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(terminateCalls).toBeGreaterThanOrEqual(1)
    expect(spawnSignalAborted).toBe(true)
  })

  it('AccountsManager aborts startingLogin signal on cancel/remove/dispose, syncs disk in startLogin, and clears stale systemEmail on sign-out', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-p2-18-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-p2-18-sys-'))
    dirs.push(baseDir, sysHome)

    let lastSignal: AbortSignal | undefined
    let enteredStart!: () => void
    let probeOutcome: { signedIn: boolean; email?: string } = { signedIn: true, email: 'sys-old@example.com' }

    const driver: AgyAuthDriver = {
      startInteractiveLogin({ signal }) {
        lastSignal = signal
        enteredStart()
        return new Promise<AgyInteractiveLoginSession>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error('登录已取消'))
            return
          }
          signal?.addEventListener('abort', () => reject(new Error('登录已取消')), { once: true })
        })
      },
      async probeAccountStatus() {
        return probeOutcome
      },
    }

    const mgr = new AccountsManager({ baseDir, homeDir: sysHome, authDriver: driver })

    // 1. 系统账号登出后清空残留旧邮箱
    expect(await mgr.refreshSystemReady(true)).toBe(true)
    expect(mgr.snapshot().accounts[0]?.email).toBe('sys-old@example.com')
    probeOutcome = { signedIn: false }
    expect(await mgr.refreshSystemReady(true)).toBe(false)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(false)
    expect(mgr.snapshot().accounts[0]?.email).toBeUndefined()

    // 2. 占位启动期 cancelLogin 立即触发 signal.abort
    let enteredPromise = new Promise<void>((r) => {
      enteredStart = r
    })
    const addPending = mgr.startLogin({ mode: 'add', alias: 'PendingCancel' })
    const addAssertion = expect(addPending).rejects.toThrow(/取消/)
    await enteredPromise
    expect(lastSignal?.aborted).toBe(false)
    await mgr.cancelLogin()
    expect(lastSignal?.aborted).toBe(true)
    await addAssertion

    // 3. startLogin 入口 syncFromDisk：外部实例写入磁盘的新账号可被 relogin 识别，且 remove 同目标时立即 abort
    const peer = new AccountsManager({
      baseDir,
      homeDir: sysHome,
      authDriver: {
        startInteractiveLogin: driver.startInteractiveLogin,
        probeAccountStatus: async () => ({ signedIn: true, email: 'disk@example.com' }),
      },
      randomId: () => 'acc_from_disk',
    })
    await peer.importRefreshToken({ mode: 'add', alias: 'DiskAcc', refreshToken: '1//0g-disk-rt-12345' })
    await peer.dispose()

    enteredPromise = new Promise<void>((r) => {
      enteredStart = r
    })
    const reloginPending = mgr.startLogin({ mode: 'relogin', id: 'acc_from_disk' })
    const reloginAssertion = expect(reloginPending).rejects.toThrow(/取消/)
    await enteredPromise
    expect(lastSignal?.aborted).toBe(false)
    await mgr.remove('acc_from_disk')
    expect(lastSignal?.aborted).toBe(true)
    await reloginAssertion

    // 4. 占位启动期 dispose 立即触发 signal.abort
    enteredPromise = new Promise<void>((r) => {
      enteredStart = r
    })
    const disposePending = mgr.startLogin({ mode: 'add', alias: 'PendingDispose' })
    const disposeAssertion = expect(disposePending).rejects.toThrow(/取消|卸载/)
    await enteredPromise
    expect(lastSignal?.aborted).toBe(false)
    await mgr.dispose()
    expect(lastSignal?.aborted).toBe(true)
    await disposeAssertion
  })

  it('enforces symlink containment, schema version guard, relative env canonicalization, RT probe abort, and stale token invalidation', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-sec-base-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'agy-sec-out-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-sec-sys-'))
    dirs.push(baseDir, outsideDir, sysHome)

    // 1. resolveAccountsDir canonicalizes relative env override
    expect(resolveAccountsDir({ [ACCOUNTS_DIR_ENV]: './relative-accounts' }, sysHome)).toBe(
      resolve('./relative-accounts'),
    )

    // 2. isContainedDir rejects symlink escaping baseDir (direct and nested)
    const linkDir = join(baseDir, 'acc_escape')
    symlinkSync(outsideDir, linkDir)
    expect(isContainedDir(baseDir, linkDir)).toBe(false)
    expect(isContainedDir(baseDir, join(linkDir, 'nested'))).toBe(false)
    expect(isContainedDir(baseDir, join(baseDir, 'acc_ok'))).toBe(true)

    // 3. loadAccountsFile rejects unsupported future schema version
    const futureDir = mkdtempSync(join(tmpdir(), 'agy-future-'))
    dirs.push(futureDir)
    writeFileSync(join(futureDir, 'accounts.json'), JSON.stringify({ version: 99, accounts: [] }))
    expect(() => loadAccountsFile(futureDir)).toThrow(/版本 99/)

    // 4. probeAccountStatus abort signal is forwarded during importRefreshToken and cancelled by cancelLogin()
    //    AND isSystemReady invalidates stale disk token when probe reports signedIn=false
    ensureAccountSubdirs(sysHome)
    writeFileSync(join(sysHome, ...CLI_TOKEN_SUBPATH), '{"stale":true}')

    let probeSignal: AbortSignal | undefined
    let enteredProbe!: () => void
    const enteredProbePromise = new Promise<void>((r) => {
      enteredProbe = r
    })
    let systemSignedIn = false

    const driver: AgyAuthDriver = {
      async startInteractiveLogin() {
        throw new Error('unused')
      },
      async probeAccountStatus({ accountDir, signal }) {
        if (!accountDir) {
          return systemSignedIn ? { signedIn: true, email: 'live@example.com' } : { signedIn: false }
        }
        probeSignal = signal
        enteredProbe()
        return await new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve({ signedIn: false, error: '登录态探测已取消' }), {
            once: true,
          })
        })
      },
    }

    const mgr = new AccountsManager({ baseDir, homeDir: sysHome, authDriver: driver, randomId: () => 'acc_rt_abort' })
    // 探测前凭磁盘文件存在默认就绪；探测明确回报未登录后立即失效（即使磁盘仍有过期 token 文件）
    expect(mgr.snapshot().accounts[0]?.ready).toBe(true)
    expect(await mgr.refreshSystemReady(true)).toBe(false)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(false)
    systemSignedIn = true
    expect(await mgr.refreshSystemReady(true)).toBe(true)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(true)
    expect(mgr.snapshot().accounts[0]?.email).toBe('live@example.com')

    // RT 导入期间取消会触发 probeAccountStatus 的 signal.abort 并清理暂存目录
    const impPromise = mgr.importRefreshToken({ mode: 'add', alias: 'AbortRT', refreshToken: '1//0g-abort-rt-token' })
    const impReject = expect(impPromise).rejects.toThrow(/取消/)
    await enteredProbePromise
    expect(probeSignal?.aborted).toBe(false)
    // 并发第二次登录被单一 ActiveAuthOp 拦截
    await expect(mgr.startLogin({ mode: 'add', alias: 'Blocked' })).rejects.toThrow(/进行中/)
    await mgr.cancelLogin()
    expect(probeSignal?.aborted).toBe(true)
    await impReject
    expect(existsSync(join(baseDir, '.staging-rt-acc_rt_abort'))).toBe(false)
    await mgr[Symbol.asyncDispose]()
  })

  it('AgyAuthDriver probeAccountStatus uses agy login --status (>= 1.5.28), surfaces upgrade hint on legacy CLI, and honors abort signal', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'agy-drv-status-'))
    dirs.push(emptyDir)
    let mode: 'signed-in' | 'signed-out' | 'revoked' | 'network-eof' | 'legacy' | 'abort' = 'signed-in'
    let terminateCount = 0
    const fakeSubprocess = {
      spawn(opts: { argv: string[]; signal?: AbortSignal }) {
        expect(opts.argv.slice(1)).toEqual(['login', '--status'])
        if (mode === 'abort') {
          let finish!: (res: {
            exitCode: number | null
            signal: null
            timedOut: boolean
            aborted: boolean
            durationMs: number
          }) => void
          const done = new Promise<{
            exitCode: number | null
            signal: null
            timedOut: boolean
            aborted: boolean
            durationMs: number
          }>((r) => {
            finish = r
          })
          const terminate = () => {
            terminateCount += 1
            finish({ exitCode: null, signal: null, timedOut: false, aborted: true, durationMs: 1 })
          }
          opts.signal?.addEventListener('abort', terminate, { once: true })
          return {
            done,
            terminate,
            waitForExit: () => done.then(() => undefined),
            collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } },
          }
        }
        const out =
          mode === 'signed-in' ? 'Signed in as neon@example.com\n' : mode === 'signed-out' ? 'Not signed in.\n' : ''
        const err =
          mode === 'legacy'
            ? 'unknown subcommand "login"\n'
            : mode === 'revoked'
              ? 'Error: saved credentials are expired or revoked: oauth2: "invalid_grant"\n'
              : mode === 'network-eof'
                ? 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF\n'
                : ''
        const exitCode = mode === 'signed-in' ? 0 : mode === 'legacy' ? 2 : 1
        return {
          done: Promise.resolve({ exitCode, signal: null, timedOut: false, aborted: false, durationMs: 1 }),
          terminate() {},
          waitForExit: async () => undefined,
          collected: {
            stdout: { readFrom: () => ({ text: out }) },
            stderr: { readFrom: () => ({ text: err }) },
          },
        }
      },
    } as unknown as SubprocessRuntime

    const driver = createAgyAuthDriver({ subprocess: fakeSubprocess, resolveCliPath: () => '/usr/bin/agy' })
    expect(await driver.probeAccountStatus({ accountDir: emptyDir })).toEqual({
      signedIn: true,
      email: 'neon@example.com',
    })

    mode = 'signed-out'
    expect(await driver.probeAccountStatus({ accountDir: emptyDir })).toEqual({ signedIn: false })

    // 确定性凭据过期/吊销返回无 error 的 signedIn: false，避免 refreshSystemReady 误保留旧登录态
    mode = 'revoked'
    expect(await driver.probeAccountStatus({ accountDir: emptyDir })).toEqual({ signedIn: false })

    // 网络/代理瞬时故障保留 error，供 refreshSystemReady 走保态 + 短冷却逻辑
    mode = 'network-eof'
    const eofRes = await driver.probeAccountStatus({ accountDir: emptyDir })
    expect(eofRes.signedIn).toBe(false)
    expect(eofRes.error).toMatch(/could not verify saved credentials/i)

    mode = 'legacy'
    const legacyRes = await driver.probeAccountStatus({ accountDir: emptyDir })
    expect(legacyRes.signedIn).toBe(false)
    expect(legacyRes.error).toMatch(/1\.5\.28/)

    mode = 'abort'
    const ac = new AbortController()
    const pending = driver.probeAccountStatus({ accountDir: emptyDir, signal: ac.signal })
    ac.abort()
    const abortedRes = await pending
    expect(abortedRes.signedIn).toBe(false)
    expect(abortedRes.error).toMatch(/取消/)
    expect(terminateCount).toBeGreaterThanOrEqual(1)
  })

  it('refreshSystemReady preserves prior signed-in/signed-out state on transient probe errors and uses short error cache', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-probe-err-base-'))
    const sysHome = mkdtempSync(join(tmpdir(), 'agy-probe-err-sys-'))
    dirs.push(baseDir, sysHome)

    let clock = 1_000_000
    let probeCalls = 0
    let nextProbe: () => Promise<{ signedIn: boolean; email?: string; error?: string }> = async () => ({
      signedIn: true,
      email: 'keychain@example.com',
    })
    const driver: AgyAuthDriver = {
      async startInteractiveLogin() {
        throw new Error('unused')
      },
      async probeAccountStatus() {
        probeCalls += 1
        return nextProbe()
      },
    }

    const mgr = new AccountsManager({ baseDir, homeDir: sysHome, authDriver: driver, now: () => clock })

    // 1. 系统钥匙串账号（磁盘无 token 文件）首次探测成功
    expect(await mgr.refreshSystemReady()).toBe(true)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(true)
    expect(mgr.snapshot().accounts[0]?.email).toBe('keychain@example.com')
    expect(probeCalls).toBe(1)

    // 2. 60s 正常缓存到期后遇到瞬时网络错误（EOF）：保留 signed-in 与邮箱，不掉成 ready=false
    clock += 60_000
    nextProbe = async () => ({
      signedIn: false,
      error: 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF',
    })
    expect(await mgr.refreshSystemReady()).toBe(true)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(true)
    expect(mgr.snapshot().accounts[0]?.email).toBe('keychain@example.com')
    expect(probeCalls).toBe(2)

    // 3. 5s 错误短冷却期内命中缓存不重复探测；5s 到期后自动重试（无需苦等 60s）
    clock += 4_000
    expect(await mgr.refreshSystemReady()).toBe(true)
    expect(probeCalls).toBe(2)

    clock += 1_000
    nextProbe = async () => {
      throw new Error('socket hang up')
    }
    expect(await mgr.refreshSystemReady()).toBe(true)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(true)
    expect(mgr.snapshot().accounts[0]?.email).toBe('keychain@example.com')
    expect(probeCalls).toBe(3)

    // 4. 5s 后若真正登出（明确 signedIn=false 且无 error），仍立即失效并清空邮箱
    clock += 5_000
    nextProbe = async () => ({ signedIn: false })
    expect(await mgr.refreshSystemReady()).toBe(false)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(false)
    expect(mgr.snapshot().accounts[0]?.email).toBeUndefined()
    expect(probeCalls).toBe(4)

    // 5. 已确认 signed-out 后，即便磁盘存在残留 token 文件且探测遇临时错误，仍保持 signed-out
    ensureAccountSubdirs(sysHome)
    writeFileSync(join(sysHome, ...CLI_TOKEN_SUBPATH), '{"stale":true}')
    clock += 60_000
    nextProbe = async () => ({ signedIn: false, error: 'temporary timeout' })
    expect(await mgr.refreshSystemReady()).toBe(false)
    expect(mgr.snapshot().accounts[0]?.ready).toBe(false)
    expect(probeCalls).toBe(5)

    await mgr.dispose()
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
