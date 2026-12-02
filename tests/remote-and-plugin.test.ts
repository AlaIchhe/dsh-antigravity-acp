/**
 * Host `AntigravityRemoteService` 与插件装配根测试：零 mock fetch、零假模型。
 * 使用本机真实凭据、真实 Cloud Code Assist HTTP 端点与真实官方 `agy` CLI。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AccountsManager } from '../src/accounts/manager.js'
import { AntigravityRemoteService, registerAntigravityRemote } from '../src/remote/service.js'
import { createSubprocessCliRun, fetchAgyModels } from '../src/runtime/agy-cli.js'
import { resolveHttpsProxy } from '../src/runtime/proxy.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { ROUTE_FINGERPRINT_VERSION, outputHash, prefixHash, routeBaseFingerprint, routeFingerprint } from '../src/session/session-reuse.js'
import { readSessionMap, writeSessionMap } from '../src/session/session-store.js'
import { apply } from '../src/index.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from '../src/settings.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from '../src/shared/rpc-contract.js'
import {
  createRealProxiedFetch,
  createRealSubprocessRuntime,
  REAL_AGY_BIN,
  REAL_CLI_TOKEN_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('AntigravityRemoteService & plugin composition root', () => {
  it('registers host Typert contribution and wires apply() cleanly', async () => {
    const registeredContributions: unknown[] = []
    const cleanups: Array<() => void | Promise<void>> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const registerAdapter = vi.fn(() => vi.fn())
    const emit = vi.fn()

    const ctx = {
      subprocess: { spawn: vi.fn() },
      llm: { registerAdapter },
      logger: { info: vi.fn(), warn: vi.fn() },
      emit,
      get: (name: string) => name === 'typert'
        ? { register: (c: unknown) => { registeredContributions.push(c); return () => {} } }
        : name === 'settings'
          ? { configure: vi.fn(() => () => {}) }
          : undefined,
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      inject: (_deps: string[], fn: (scope: unknown) => void) => {
        if (_deps.includes('typert') || _deps.includes('settings')) fn(ctx)
      },
      plugin: vi.fn(),
      fiber: {},
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        else cleanups.push(...res)
      },
    } as unknown as Context

    registerAntigravityRemote(ctx)
    expect(registeredContributions).toHaveLength(1)
    expect(registeredContributions[0]).toMatchObject({
      package: PACKAGE_NAME,
      face: 'host',
      invocations: ANTIGRAVITY_REMOTE_INVOCATIONS,
    })

    const parsed = Config({ hiddenModels: [] })
    apply(ctx, parsed)
    expect(registerAdapter).toHaveBeenCalledWith(['antigravity-acp'], expect.anything())

    for (const fn of listeners.get('loader/volatile-update') ?? []) {
      fn([['hiddenModels']])
      fn([['agyCliPath']])
      fn([['proxyUrl']])
      fn([['idleRecycleMs']])
    }
    expect(emit).toHaveBeenCalledWith('llm/models-updated', 'antigravity-acp')
    expect(emit.mock.calls.filter((call) => call[0] === 'llm/models-updated').length).toBeGreaterThanOrEqual(2)

    for (const release of cleanups.reverse()) await release()
    expect(REMOTE_SERVICE_NAME).toBe('antigravity')
  })

  it('retries remote registration while the previous HMR instance still owns it, then re-registers after release', async () => {
    // 复现线上报错：HMR 先 apply 新实例、后 dispose 旧实例。旧实例占用期间注册必然失败，
    // 若直接放弃，旧实例撤销后 endpoint 永久缺失（Gateway: its strict definition was withdrawn…）。
    const cleanups: Array<() => void | Promise<void>> = []
    let attempt = 0
    let activeDisposers = 0
    const warn = vi.fn()
    const info = vi.fn()

    const ctx = {
      subprocess: { spawn: vi.fn() },
      logger: { info, warn },
      get: (name: string) => name === 'typert'
        ? {
            register: (_c: unknown) => {
              attempt += 1
              // 前两次模拟「旧实例仍持有注册」
              if (attempt <= 2) throw new Error('typert: package face "dsh-bundle-antigravity-acp#host" is already registered')
              activeDisposers += 1
              return () => { activeDisposers -= 1 }
            },
          }
        : undefined,
      inject: (_deps: string[], fn: (scope: unknown) => void) => fn(ctx),
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        else cleanups.push(...res)
      },
    } as unknown as Context

    registerAntigravityRemote(ctx)
    expect(activeDisposers).toBe(0)
    expect(warn).not.toHaveBeenCalled()

    await new Promise((r) => setTimeout(r, 500))
    expect(attempt).toBeGreaterThanOrEqual(3)
    expect(activeDisposers).toBe(1)

    // 唯一失败日志只出现在首次占用时，且级别是 info（属于预期重载过程），不是 warn
    expect(info).toHaveBeenCalledWith(expect.stringContaining('HMR 重载中'))

    for (const release of cleanups.reverse()) await release()
    expect(activeDisposers).toBe(0)
  })

  it('fails loud immediately when remote registration throws a non-conflict error instead of retrying as HMR', () => {
    let attempts = 0
    const warn = vi.fn()
    const info = vi.fn()
    const ctx = {
      subprocess: { spawn: vi.fn() },
      logger: { info, warn },
      get: (name: string) => name === 'typert'
        ? {
            register: () => {
              attempts += 1
              throw new Error('typert: invocation "antigravity/broken" strict codec has no create() factory')
            },
          }
        : undefined,
      inject: (_deps: string[], fn: (scope: unknown) => void) => fn(ctx),
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        cb()
      },
    } as unknown as Context

    expect(() => registerAntigravityRemote(ctx)).toThrow(/strict codec has no create\(\) factory/)
    expect(attempts).toBe(1)
    expect(info).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('preserves persisted sessions.json mapping on session/disposed and plugin teardown (restart resume)', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'agy-dsh-home-'))
    dirs.push(dshHome)
    const cacheDir = join(dshHome, 'cache', 'antigravity-acp')
    const msg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const entry = {
      sessionId: 'acp-sess-restart',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([msg]),
      outputHash: outputHash([{ type: 'text', text: 'ok' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    expect(await writeSessionMap(cacheDir, { 'session-34d91994::chat': entry })).toBe(true)

    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    try {
      const cleanups: Array<() => void | Promise<void>> = []
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
      const ctx = {
        subprocess: { spawn: vi.fn() },
        llm: { registerAdapter: vi.fn(() => vi.fn()) },
        logger: { info: vi.fn(), warn: vi.fn() },
        emit: vi.fn(),
        get: (name: string) => name === 'typert'
          ? { register: () => () => {} }
          : name === 'settings'
            ? { configure: vi.fn(() => () => {}) }
            : undefined,
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
        },
        inject: (_deps: string[], fn: (scope: unknown) => void) => {
          if (_deps.includes('typert') || _deps.includes('settings')) fn(ctx)
        },
        plugin: vi.fn(),
        fiber: {},
        effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
          const res = cb()
          if (typeof res === 'function') cleanups.push(res)
          else cleanups.push(...res)
        },
      } as unknown as Context

      apply(ctx, Config({ hiddenModels: [] }))

      // 模拟 DSH 关闭/重启或 live→cold 切换时对活会话派发 session/disposed，随后插件完整卸载
      for (const fn of listeners.get('session/disposed') ?? []) fn({ id: 'session-34d91994' })
      for (const release of cleanups.reverse()) await release()

      // 重启后 sessions.json 中的映射必须完好保留，不能被 session/disposed 清空
      const persisted = await readSessionMap(cacheDir)
      expect(persisted['session-34d91994::chat']).toMatchObject({
        sessionId: 'acp-sess-restart',
        cwd: '/work',
        sentCount: 1,
        sentHash: entry.sentHash,
        route: entry.route,
      })
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)(
    'drives official agy CLI quota (/usage), optional /credits, real agy models, and caching without HTTP fallback',
    async () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-acc-'))
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-rem-cache-'))
      dirs.push(baseDir, cacheDir)

      const realAccount = REAL_CLI_TOKEN_ACCOUNTS[0]!
      const accounts = new AccountsManager({ baseDir, homeDir: realAccount.home })
      const { runtime, killAll } = createRealSubprocessRuntime()
      const cliRun = createSubprocessCliRun(runtime, () => resolveHttpsProxy(undefined))

      let creditsEnabled = false
      let exposeCli = false

      const catalog = new CatalogStore({
        cacheDir,
        acpVersion: '1.4.0',
        loadCliModels: () => fetchAgyModels(cliRun, REAL_AGY_BIN!, realAccount.dir),
      })

      const svc = new AntigravityRemoteService(new Context(), {
        accounts,
        cliCreditsEnabled: () => creditsEnabled,
        resolveCli: () => (exposeCli && REAL_AGY_BIN ? { run: cliRun, cliPath: REAL_AGY_BIN } : undefined),
        listModels: async (force) => {
          await catalog.refreshCliModels(force)
          const models = await catalog.listAllModels('antigravity-acp')
          return { status: 'ok', models: models.map(({ id, name }) => ({ id, name })) }
        },
        installCli: async () => ({ installed: false, message: `官方 CLI 已存在：${REAL_AGY_BIN}` }),
      })

      try {
        // 1. 找不到 agy CLI → 必须显式报错（cli-missing），绝不回落直连 HTTP
        const failed = await svc.readQuota()
        expect(failed.status).toBe('error')
        expect(failed.error?.code).toBe('cli-missing')

        // 2. 开启真实 agy CLI（默认 cliCreditsEnabled=false）→ 仅运行 `agy --output-format json --print /usage` 并缓存
        exposeCli = true
        const ok1 = await svc.readQuota({ model: 'gemini-4-neon' })
        expect(ok1.status, `真实 agy /usage 失败: ${ok1.error?.message ?? ''}`).toBe('ok')
        expect(ok1.requestedModel).toBe('gemini-4-neon')
        expect(ok1.groups.length).toBeGreaterThan(0)
        expect(ok1.credits?.error?.code).toBe('cli-disabled')

        const ok2 = await svc.readQuota({ model: 'gemini-4-neon' })
        expect(ok2.status).toBe('ok')
        expect(ok2.updatedAt).toBe(ok1.updatedAt) // 命中内存缓存

        // 3. 开启 cliCreditsEnabled → 强制刷新同时获取 AI Credits
        creditsEnabled = true
        const withCredits = await svc.readQuota({ force: true })
        expect(withCredits.status, `真实 agy /usage+/credits 失败: ${withCredits.error?.message ?? ''}`).toBe('ok')
        expect(withCredits.groups.length).toBeGreaterThan(0)
        expect(withCredits.credits?.error?.code).not.toBe('cli-disabled')

        // 4. listModels 走真实 `agy models`，且按模型暴露精确档位
        const modelsRes = await svc.listModels({ force: true })
        expect(modelsRes.status).toBe('ok')
        expect(modelsRes.models.some((m) => m.id === 'gemini-4-neon')).toBe(true)

        const neon = await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')
        const claude = await catalog.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
        const orchestrator = await catalog.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
        expect(neon.reasoning?.efforts.map((e) => e.id.toString())).toContain('xhigh')
        expect(claude.reasoning?.efforts.map((e) => e.id.toString())).not.toContain('xhigh')
        expect(orchestrator.reasoning).toBeUndefined()

        // 5. listAccounts 无参返回真实账号与 cliInstalled=true
        const listed = await svc.listAccounts()
        expect(listed.cliInstalled).toBe(true)
        expect(listed.accounts[0]?.system).toBe(true)
      } finally {
        killAll()
        await accounts.dispose()
      }
    },
    120_000,
  )
})
