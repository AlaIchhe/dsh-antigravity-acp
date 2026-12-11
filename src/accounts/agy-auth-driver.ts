/**
 * 官方 `agy` 登录与登录态探测驱动（全部经 `ctx.subprocess` 运行，零自管 OAuth / 零凭据文件读取）。
 *
 * - 常规登录：`agy acp --login --gemini-dir <dir>/.gemini --app-data-dir antigravity-cli --log-file <tmp>`
 *   + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`。官方 `agy` 输出 Google 授权链接并在 stdin 接收授权码或回调 URL，
 *   由 `agy` 自身换发并写入凭据；
 * - 登录态与邮箱探测：`agy acp --log-file <tmp>`（隔离账号加 `--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`），
 *   发送 `initialize` → `session/list` 验证已登录，并从临时 `--log-file` 读取 `OAuth: authenticated successfully as <email>`。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { AgentLink, agentStreamFromSubprocess, AGY_CLIENT_CAPABILITIES, AGY_CLIENT_INFO, AgentLinkError } from '../protocol/agent-link.js'
import { buildSubprocessEnv } from '../runtime/process-env.js'
import type { ProxySettings } from '../runtime/proxy.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { emailFromAgyLog, ensureAccountSubdirs, isolationArgsForAccount } from './isolation.js'

const OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/
const LOGIN_STATUS_EMAIL_RE = /Signed in as\s+([^\s()]+@[^\s()]+)/i
const LOGIN_STATUS_UNSUPPORTED_RE = /unknown (?:command|subcommand)|flags provided but not defined|Usage of agy/i
const MAX_LOGIN_OUTPUT_BYTES = 64 * 1024
const MAX_LOG_READ_BYTES = 1024 * 1024
const URL_WAIT_TIMEOUT_MS = 15_000
const DEFAULT_PROBE_TIMEOUT_MS = 20_000

export interface AgyInteractiveLoginSession {
  readonly authUrl: string
  /** 向 `agy acp --login` 的 stdin 提交浏览器回调 URL 或授权码。 */
  submitCode(raw: string): void
  cancel(): void
  /** 等待官方 `agy acp --login` 完成退出并返回日志中观测到的邮箱（若有）。 */
  readonly result: Promise<{ email?: string }>
}

export interface AgyAccountStatusProbe {
  readonly signedIn: boolean
  readonly email?: string
  readonly error?: string
}

export interface AgyAuthDriver {
  startInteractiveLogin(options: { accountDir: string; timeoutMs: number; signal?: AbortSignal }): Promise<AgyInteractiveLoginSession>
  probeAccountStatus(options: { accountDir?: string; timeoutMs?: number }): Promise<AgyAccountStatusProbe>
}

export interface AgyAuthDriverOptions {
  subprocess: SubprocessRuntime
  resolveCliPath: () => string | undefined
  readProxy?: () => ProxySettings | undefined
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

function readLogEmail(logFile: string): string | undefined {
  try {
    const text = readFileSync(logFile, 'utf8')
    return emailFromAgyLog(text.length > MAX_LOG_READ_BYTES ? text.slice(-MAX_LOG_READ_BYTES) : text)
  } catch {
    return undefined
  }
}

function isSignInRequiredError(error: unknown): boolean {
  if (error instanceof AgentLinkError && error.jsonRpc?.code === -32000) return true
  const message = error instanceof Error ? error.message : String(error)
  return /Authentication required|not logged (?:in|into)|unauthenticated/i.test(message)
}

function normalizeManualCodeInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('请粘贴浏览器回调地址或授权码')
  if (/[\r\n\u0000-\u001f]/.test(trimmed)) {
    throw new Error('回调地址或授权码不能包含换行或控制字符')
  }
  return trimmed
}

export function createAgyAuthDriver(options: AgyAuthDriverOptions): AgyAuthDriver {
  const requireCli = (): string => {
    const cliPath = options.resolveCliPath()
    if (!cliPath) {
      throw new Error('未找到官方 agy CLI：请先点击「安装官方 CLI」或在「连接与高级」中配置 agyCliPath')
    }
    return cliPath
  }

  const probeAccountStatus: AgyAuthDriver['probeAccountStatus'] = async ({
    accountDir,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  }) => {
    const cliPath = requireCli()
    if (accountDir) ensureAccountSubdirs(accountDir)
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-probe-'))
    const logFile = join(tmpDir, 'acp.log')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let handle: SubprocessHandle | undefined
    let link: AgentLink | undefined
    try {
      // 优先走 `agy 1.5.28+` 顶层 `agy login --status`（在线 OAuth 校验 + 直接输出邮箱，~1.8s，免起 ACP server）；
      // 旧版 CLI (<1.5.28) 报未知子命令时无缝降级回 `agy acp --log-file` 探测。
      const statusHandle = options.subprocess.spawn({
        argv: [cliPath, 'login', '--status'],
        cwd: dirname(cliPath),
        env: buildSubprocessEnv({
          binaryDir: dirname(cliPath),
          tmpDir,
          proxy: options.readProxy?.(),
          disableAutoUpdate: true,
          ...(accountDir ? { homeDir: accountDir, forceFileTokenStorage: true } : {}),
        }),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 32 * 1024 }, stderr: { maxBytes: 32 * 1024 } },
        graceMs: 3_000,
        signal: controller.signal,
      })
      handle = statusHandle
      const statusOutcome = await statusHandle.done
      handle = undefined
      const statusOut = statusHandle.collected.stdout?.readFrom(0).text ?? ''
      const statusErr = statusHandle.collected.stderr?.readFrom(0).text ?? ''
      const combined = `${statusOut}\n${statusErr}`
      if (statusOutcome.exitCode === 0) {
        const email = LOGIN_STATUS_EMAIL_RE.exec(combined)?.[1]
        return { signedIn: true, ...(email ? { email } : {}) }
      }
      if (/not signed in/i.test(combined)) {
        return { signedIn: false }
      }
      const unsupported = statusOutcome.exitCode === 2 || LOGIN_STATUS_UNSUPPORTED_RE.test(combined)
      if (!unsupported) {
        const detail = statusErr.trim() || statusOut.trim() || `agy login --status 退出码 ${String(statusOutcome.exitCode)}`
        return { signedIn: false, error: redactSensitiveText(detail) }
      }

      const argv = [
        cliPath,
        'acp',
        '--disable-telemetry',
        '--include-default-customizations=false',
        ...isolationArgsForAccount(accountDir),
        '--log-file',
        logFile,
      ]
      handle = options.subprocess.spawn({
        argv,
        cwd: dirname(cliPath),
        env: buildSubprocessEnv({
          binaryDir: dirname(cliPath),
          tmpDir,
          proxy: options.readProxy?.(),
          disableAutoUpdate: true,
          ...(accountDir ? { homeDir: accountDir, forceFileTokenStorage: true } : {}),
        }),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 32 * 1024 } },
        graceMs: 3_000,
        signal: controller.signal,
      })
      link = new AgentLink({
        stream: agentStreamFromSubprocess(handle),
        clientInfo: AGY_CLIENT_INFO,
        requestTimeoutMs: timeoutMs,
        handshakeTimeoutMs: timeoutMs,
        handlers: {},
      })
      link.start()
      await link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
      await link.request('session/list', { cwd: tmpDir })
      const email = readLogEmail(logFile)
      return { signedIn: true, ...(email ? { email } : {}) }
    } catch (error) {
      if (isSignInRequiredError(error)) {
        return { signedIn: false }
      }
      return {
        signedIn: false,
        error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    } finally {
      clearTimeout(timer)
      handle?.terminate()
      await link?.close().catch(() => undefined)
      if (handle) await handle.waitForExit(AbortSignal.timeout(3_000)).catch(() => undefined)
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  const startInteractiveLogin: AgyAuthDriver['startInteractiveLogin'] = async ({ accountDir, timeoutMs, signal }) => {
    if (signal?.aborted) {
      throw new Error('登录已取消')
    }
    const cliPath = requireCli()
    ensureAccountSubdirs(accountDir)
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-login-'))
    const logFile = join(tmpDir, 'login.log')
    const controller = new AbortController()
    const totalTimer = setTimeout(() => controller.abort(), timeoutMs)

    const argv = [
      cliPath,
      'acp',
      '--login',
      '--disable-telemetry',
      '--include-default-customizations=false',
      ...isolationArgsForAccount(accountDir),
      '--log-file',
      logFile,
    ]
    const handle = options.subprocess.spawn({
      argv,
      cwd: dirname(cliPath),
      env: {
        ...buildSubprocessEnv({
          binaryDir: dirname(cliPath),
          tmpDir,
          proxy: options.readProxy?.(),
          disableAutoUpdate: true,
          homeDir: accountDir,
          forceFileTokenStorage: true,
        }),
        // agy 的 oauthMethod.StartInteractive 在 SSH_CLIENT / SSH_TTY / SSH_CONNECTION 任一非空时
        // 跳过自动 OpenBrowser（Windows 下 rundll32 / Linux 下 xdg-open / macOS 下 open），
        // 避免在隔离 HOME/USERPROFILE 子进程中冷启动用户默认浏览器并污染配置或重复弹窗（docs/claims.md #60、Issue #18）。
        SSH_CONNECTION: '1',
      },
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 3_000,
      signal: controller.signal,
    })

    let combined = ''
    let cancelled = false
    let urlResolved = false
    let resolveUrl!: (url: string) => void
    let rejectUrl!: (err: Error) => void
    const urlPromise = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve
      rejectUrl = reject
    })

    const onChunk = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (combined.length < MAX_LOGIN_OUTPUT_BYTES) {
        combined += text.slice(0, MAX_LOGIN_OUTPUT_BYTES - combined.length)
      }
      if (!urlResolved) {
        const match = OAUTH_URL_RE.exec(combined)
        if (match?.[0]) {
          urlResolved = true
          resolveUrl(match[0])
        }
      }
    }

    handle.stdout?.on('data', onChunk)
    handle.stderr?.on('data', onChunk)

    const onExternalAbort = () => {
      cancelled = true
      if (!urlResolved) {
        urlResolved = true
        rejectUrl(new Error('登录已取消'))
      }
      controller.abort()
      handle.terminate()
    }
    if (signal) {
      if (signal.aborted) onExternalAbort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const cleanup = () => {
      clearTimeout(totalTimer)
      signal?.removeEventListener('abort', onExternalAbort)
      rmSync(tmpDir, { recursive: true, force: true })
    }

    const donePromise = handle.done.then(
      (outcome) => {
        if (!urlResolved) {
          urlResolved = true
          const tail = redactSensitiveText(combined.trim()).slice(-300)
          rejectUrl(new Error(tail ? `官方 agy 登录进程提前退出（${outcome.exitCode}）：${tail}` : `官方 agy 登录进程提前退出（${outcome.exitCode}）`))
        }
        return outcome
      },
      (error) => {
        if (!urlResolved) {
          urlResolved = true
          rejectUrl(error instanceof Error ? error : new Error(String(error)))
        }
        throw error
      },
    )

    const urlTimer = setTimeout(() => {
      if (!urlResolved) {
        urlResolved = true
        handle.terminate()
        rejectUrl(new Error('等待官方 agy 生成 Google 授权链接超时'))
      }
    }, URL_WAIT_TIMEOUT_MS)

    let authUrl: string
    try {
      authUrl = await urlPromise
    } catch (error) {
      clearTimeout(urlTimer)
      handle.terminate()
      await donePromise.catch(() => undefined)
      cleanup()
      throw error
    }
    clearTimeout(urlTimer)

    const result: Promise<{ email?: string }> = (async () => {
      try {
        const outcome = await donePromise
        if (cancelled) throw new Error('登录已取消')
        if (outcome.exitCode !== 0) {
          const tail = redactSensitiveText(combined.trim()).slice(-300)
          throw new Error(tail ? `官方 agy 登录失败（退出码 ${outcome.exitCode}）：${tail}` : `官方 agy 登录失败（退出码 ${outcome.exitCode}）`)
        }
        const email = readLogEmail(logFile)
        return { ...(email ? { email } : {}) }
      } finally {
        cleanup()
      }
    })()
    // 防止调用方在 await result 之前（例如等待打开浏览器期间）进程异常退出触发 Node unhandledRejection；
    // 仅标记已观测，不影响调用方后续 await result 时正常收到原始异常。
    void result.catch(() => undefined)

    return {
      authUrl,
      submitCode(raw: string) {
        const line = normalizeManualCodeInput(raw)
        if (!handle.stdin) throw new Error('官方 agy 登录进程输入流已关闭')
        handle.stdin.write(`${line}\n`)
      },
      cancel() {
        cancelled = true
        controller.abort()
        handle.terminate()
      },
      result,
    }
  }

  return {
    startInteractiveLogin,
    probeAccountStatus,
  }
}
