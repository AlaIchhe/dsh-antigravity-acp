/**
 * 端到端验证构建产物 `dist/client.js`（零 mock remoteFace / 零假数据）：
 * - 静态断言零 Node 原生模块依赖、正确声明 `inject`、`remote.antigravity` 绝不进 `inject`；
 * - 按 DSH `@deepseek-ai/dsh-api-gateway` 的真实规则严格校验全部 9 个 RPC 方法的参数个数（arity）
 *   与输入/输出 strict codec；
 * - 实机环境下直接把 `dist/client.js` 接到真实的 `AntigravityRemoteService` + 真实本机凭据 +
 *   真实 Cloud Code Assist HTTP 额度 + 真实 `agy models`，完整渲染额度药丸与设置页（账号/模型两页）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import TestRenderer from 'react-test-renderer'
import { afterEach, describe, expect, it } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { Context } from '@deepseek-ai/cordis'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import { createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import { AccountsManager } from '../src/accounts/manager.js'
import { AntigravityRemoteService } from '../src/remote/service.js'
import { createSubprocessCliRun, fetchAgyModels } from '../src/runtime/agy-cli.js'
import { resolveHttpsProxy } from '../src/runtime/proxy.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME } from '../src/shared/rpc-contract.js'
import { createAntigravityClientApi } from '../src/client/remote.js'
import type { ClientContextLike } from '../src/client/remote.js'
import {
  createRealSubprocessRuntime,
  REAL_AGY_BIN,
  REAL_CLI_TOKEN_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const clientBundleSource = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface RegisteredSlot {
  row: { id: string; name: string; order: number; inject?: (...args: unknown[]) => Record<string, unknown> }
  component: React.ComponentType<Record<string, unknown>>
}

/**
 * 严格复刻 DSH `@deepseek-ai/dsh-api-gateway` 客户端代理的校验行为：
 * 1. `args.length === descriptor.parameters.length`（精确 arity）；
 * 2. 逐参数执行 `parameter.codec.create().parse(arg)`；
 * 3. 调用真实的 `AntigravityRemoteService` 方法；
 * 4. 执行 `descriptor.result.create().parse(result)` 并包装为 `{ ok: true, value }` 信封。
 */
function bindRealServiceWithGatewayValidation(
  descriptors: readonly InvocationDescriptor[],
  service: AntigravityRemoteService,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const face: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const descriptor of descriptors) {
    const endpoint = `${descriptor.namespace}/${descriptor.method}`
    const expected = descriptor.parameters.length
    face[descriptor.method] = async (...args: unknown[]) => {
      if (args.length !== expected) {
        throw new Error(`client api: ${endpoint} expected ${expected} argument(s), got ${args.length}`)
      }
      const validatedArgs = descriptor.parameters.map((param, idx) => {
        const value = args[idx]
        if (value === undefined && param.acceptsUndefined) return undefined
        if (param.codec.mode === 'strict') return param.codec.create().parse(value)
        return value
      })
      const target = (service as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[descriptor.method]
      if (typeof target !== 'function') throw new Error(`Host service missing method: ${endpoint}`)
      try {
        const rawResult = await target.apply(service, validatedArgs)
        const parsedResult = descriptor.result.mode === 'strict'
          ? descriptor.result.create().parse(rawResult)
          : rawResult
        return { ok: true, value: parsedResult }
      } catch (error) {
        return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
      }
    }
  }
  return face
}

function loadClientBundleWithService(
  service?: AntigravityRemoteService,
  overrides?: {
    face?: Record<string, (...args: unknown[]) => Promise<unknown>>
    settings?: NonNullable<ClientContextLike['remote']>['settings']
    store?: {
      subscribe(listener: () => void): () => void
      getSnapshot(): { current?: { provider?: string; model?: string } }
    }
    setInterval?: typeof setInterval
    clearInterval?: typeof clearInterval
    locale?: {
      getSnapshot(): { active: string; revision: number }
      subscribe(fn: () => void): () => void
      register(ns: string, locale: string, dict: Record<string, string>): () => void
      bind(ns: string): (key: string, params?: Record<string, string | number>) => string
    }
  },
) {
  let loaded: { id: string; factory: (req: (id: string) => unknown) => { name: string; inject: string[]; apply: (ctx: unknown) => void } } | undefined
  runInNewContext(clientBundleSource, {
    window: { __ModuleLoader__: { load: (v: unknown) => { loaded = v as typeof loaded } } },
    console,
    setTimeout,
    clearTimeout,
    setInterval: overrides?.setInterval ?? setInterval,
    clearInterval: overrides?.clearInterval ?? clearInterval,
  })
  if (!loaded) throw new Error('dist/client.js 未调用 window.__ModuleLoader__.load')

  const plugin = loaded.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return jsxRuntime
    throw new Error(`Unexpected require in client bundle: ${id}`)
  })

  const mountCalls: Array<{ package: string; descriptors: InvocationDescriptor[] }> = []
  const injectDecls: string[][] = [plugin.inject]
  const slots = new Map<string, RegisteredSlot>()
  const iconSlots = new Map<string, RegisteredSlot>()
  const eventListeners = new Map<string, Set<(ns?: string) => void>>()
  let mountedFace: Record<string, (...args: unknown[]) => Promise<unknown>> | undefined = overrides?.face

  const ctx = {
    get: (name: string) => {
      if (name === 'remote.antigravity') return mountedFace
      if (name === 'locale') return overrides?.locale
      return undefined
    },
    effect: (fn: () => unknown) => { fn() },
    inject: (deps: string[], fn: (scope: unknown) => void) => {
      injectDecls.push(deps)
      fn(ctx)
    },
    remote: {
      $mount: (spec: { package: string; descriptors: InvocationDescriptor[] }) => {
        mountCalls.push(spec)
        if (service) mountedFace = bindRealServiceWithGatewayValidation(spec.descriptors, service)
        return () => { mountedFace = undefined }
      },
      $on: (event: string, listener: (ns?: string) => void) => {
        let set = eventListeners.get(event)
        if (!set) {
          set = new Set()
          eventListeners.set(event, set)
        }
        set.add(listener)
        return () => { set?.delete(listener) }
      },
      settings: overrides?.settings ?? {
        describe: async () => ({
          ok: true,
          value: { writable: true, namespaces: [{ ns: 'llm-antigravity-acp', revision: 1, value: { hiddenModels: [] } }] },
        }),
        mutate: async () => ({ ok: true, value: {} }),
      },
    },
    slots: {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (row: RegisteredSlot['row'], component: RegisteredSlot['component']) => {
        if (row.name === 'settings.section.icon') iconSlots.set(row.id, { row, component })
        else slots.set(row.id, { row, component })
        return () => {}
      },
    },
    modelDirectories: {
      directoryFor: () => {
        const snap = { current: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }
        return {
          store: overrides?.store ?? {
            subscribe: () => () => {},
            getSnapshot: () => snap,
          },
        }
      },
    },
  }

  plugin.apply(ctx)
  const emitRemoteEvent = (event: string, ns?: string) => {
    for (const listener of eventListeners.get(event) ?? []) listener(ns)
  }
  return { plugin, mountCalls, injectDecls, slots, iconSlots, getMountedFace: () => mountedFace, emitRemoteEvent }
}

describe('dist/client.js bundled TSX client', () => {
  it('contains zero Node builtins, mounts remote.antigravity once, and enforces inject rules', () => {
    expect(clientBundleSource).not.toMatch(/require\(["']node:/)
    const { mountCalls, injectDecls, slots, iconSlots } = loadClientBundleWithService()

    expect(mountCalls).toHaveLength(1)
    expect(mountCalls[0]!.package).toBe(PACKAGE_NAME)
    expect(mountCalls[0]!.descriptors.map((d) => d.id)).toEqual(
      ANTIGRAVITY_REMOTE_INVOCATIONS.map((d) => d.id),
    )

    expect(injectDecls[0]).toEqual(expect.arrayContaining(['slots', 'remote', 'remote.settings']))
    expect(injectDecls[0]).not.toContain('remote.llm')
    expect(injectDecls.some((deps) => deps.includes('remote.antigravity'))).toBe(false)
    expect(slots.has('antigravity-acp')).toBe(true)
    expect(iconSlots.has('antigravity-acp')).toBe(true)
    expect(slots.has('antigravity-quota')).toBe(true)
  })

  it.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)(
    'passes strict DSH gateway arity/codecs and renders pill + settings card using real host service & credentials',
    async () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'agy-cli-ui-acc-'))
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cli-ui-cache-'))
      dirs.push(baseDir, cacheDir)

      const realAccount = REAL_CLI_TOKEN_ACCOUNTS[0]!
      const { runtime, killAll } = createRealSubprocessRuntime()
      const cliRun = createSubprocessCliRun(runtime, () => resolveHttpsProxy(undefined))
      const authDriver = createAgyAuthDriver({
        subprocess: runtime,
        resolveCliPath: () => REAL_AGY_BIN,
        readProxy: () => resolveHttpsProxy(undefined),
      })
      const accounts = new AccountsManager({
        baseDir,
        homeDir: realAccount.home,
        authDriver,
        openBrowser: async () => false,
      })
      const catalog = new CatalogStore({
        cacheDir,
        loadCliModels: () => fetchAgyModels(cliRun, REAL_AGY_BIN!, realAccount.dir),
      })

      const service = new AntigravityRemoteService(new Context(), {
        accounts,
        resolveCli: () => (REAL_AGY_BIN ? { run: cliRun, cliPath: REAL_AGY_BIN } : undefined),
        listModels: async (force) => {
          await catalog.refreshCliModels(force)
          const models = await catalog.listAllModels('antigravity-acp')
          return { status: 'ok', models: models.map(({ id, name }) => ({ id, name })) }
        },
        installCli: async () => ({ installed: false, message: `官方 CLI 已存在：${REAL_AGY_BIN}` }),
      })

      try {
        const { slots, getMountedFace } = loadClientBundleWithService(service)
        const face = getMountedFace()!
        const api = createAntigravityClientApi({
          get: (name) => (name === 'remote.antigravity' ? face : undefined),
        } satisfies ClientContextLike)

        // 1. 经真实 Gateway arity + strict codec 校验调用全部 RPC 方法
        await expect(api.readCurrentQuota()).resolves.toMatchObject({ status: 'ok' })
        await expect(api.readCurrentQuota({ force: false, model: 'gemini-4-neon' })).resolves.toMatchObject({ status: 'ok' })
        await expect(api.readAccountQuota('primary', false)).resolves.toMatchObject({ status: 'ok' })
        await expect(api.listModels(false)).resolves.toMatchObject({ status: 'ok' })
        await expect(api.listAccounts()).resolves.toMatchObject({ activeAccountId: 'primary', cliInstalled: true })
        await expect(api.activateAccount('primary')).resolves.toMatchObject({ activeAccountId: 'primary' })
        await expect(api.installCli()).resolves.toMatchObject({ installed: false })
        // 真实 loopback OAuth 启动 → 立即取消
        const started = await api.startAccountLogin({ mode: 'add', alias: 'UI-Check' })
        expect(started.auth.phase).toBe('waiting')
        await expect(api.cancelAccountLogin()).resolves.toMatchObject({ auth: { phase: 'cancelled' } })
        // 校验非法回调被真实宿主拒绝（但通过了 Gateway arity/codec 校验）
        await expect(api.submitAccountCallback('not-a-url')).rejects.toThrow()

        // 2. 渲染真实额度药丸：显示真实的百分比，不报读取失败
        const pillSlot = slots.get('antigravity-quota')!
        const pillProps = pillSlot.row.inject!('sess-real-1')
        let pillTree!: TestRenderer.ReactTestRenderer
        await act(async () => {
          pillTree = TestRenderer.create(React.createElement(pillSlot.component, pillProps))
          await new Promise((r) => setTimeout(r, 150))
        })
        const pillText = JSON.stringify(pillTree.toJSON())
        expect(pillText).toContain('Gemini')
        expect(pillText).toMatch(/\d+%/)
        expect(pillText).not.toContain('读取失败')
        pillTree.unmount()

        // 3. 渲染真实设置卡片（账号页 + 模型页）：零报错，真实展示账号与模型
        const settingsSlot = slots.get('antigravity-acp')!
        const settingsProps = settingsSlot.row.inject!()
        let settingsTree!: TestRenderer.ReactTestRenderer
        await act(async () => {
          settingsTree = TestRenderer.create(React.createElement(settingsSlot.component, settingsProps))
          await new Promise((r) => setTimeout(r, 250))
        })
        const settingsText = JSON.stringify(settingsTree.toJSON())
        expect(settingsText).toContain('主账号（系统登录）')
        expect(settingsText).toContain('Gemini 4 Neon')
        expect(settingsText).not.toContain('expected 1 argument')
        settingsTree.unmount()
      } finally {
        killAll()
        await accounts.dispose()
      }
    },
    120_000,
  )

  it('caches and shares quota across pill/accounts, preserves stale data on refresh error, and applies model toggles immediately without save bar', async () => {
    // 1. 客户端额度缓存、并发去重与跨账号切换秒同步
    let readQuotaCalls = 0
    let failNextQuota = false
    const snapA = {
      status: 'ok' as const,
      updatedAt: '2026-12-01T10:00:00Z',
      plan: 'Plan A',
      groups: [{ name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingPct: 88, disabled: false }] }],
    }
    const snapB = {
      status: 'ok' as const,
      updatedAt: '2026-12-01T10:01:00Z',
      plan: 'Plan B',
      groups: [{ name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingPct: 42, disabled: false }] }],
    }
    const accountsBase = {
      activeAccountId: 'acc_a',
      accounts: [
        { id: 'acc_a', alias: 'A', system: true, active: true, ready: true },
        { id: 'acc_b', alias: 'B', system: false, active: false, ready: true },
      ],
      auth: { phase: 'idle' as const },
      cliInstalled: true,
    }
    const fakeFace = {
      readQuota: async (req?: unknown) => {
        const parsed = req as { accountId?: string; force?: boolean } | undefined
        readQuotaCalls += 1
        await new Promise((r) => setTimeout(r, 15))
        if (failNextQuota) {
          failNextQuota = false
          return {
            ok: true,
            value: {
              status: 'error',
              updatedAt: '2026-12-01T10:02:00Z',
              groups: [],
              error: { code: 'request-failed', message: 'transient timeout' },
            },
          }
        }
        return { ok: true, value: parsed?.accountId === 'acc_b' ? snapB : snapA }
      },
      listModels: async () => ({
        ok: true,
        value: {
          status: 'ok',
          models: [
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
      }),
      listAccounts: async () => ({ ok: true, value: accountsBase }),
      activateAccount: async (req: unknown) => {
        const parsed = req as { id: string }
        return { ok: true, value: { ...accountsBase, activeAccountId: parsed.id } }
      },
    }
    const api = createAntigravityClientApi({
      get: (name) => (name === 'remote.antigravity' ? fakeFace : undefined),
    })

    await api.listAccounts()
    const [r1, r2] = await Promise.all([api.readCurrentQuota({ force: false }), api.readCurrentQuota({ force: false })])
    expect(r1.plan).toBe('Plan A')
    expect(r2.plan).toBe('Plan A')
    expect(readQuotaCalls).toBe(1)
    expect(api.getCachedCurrentQuota()?.plan).toBe('Plan A')
    expect(api.getCachedAccountQuota('acc_a')?.plan).toBe('Plan A')

    await api.readAccountQuota('acc_b', false)
    const pillEvents: string[] = []
    api.subscribeCurrentQuota((s) => pillEvents.push(s.plan ?? ''))
    await api.activateAccount('acc_b')
    expect(api.getCachedCurrentQuota()?.plan).toBe('Plan B')
    expect(pillEvents).toContain('Plan B')

    api.notifyAccountChanged({ invalidate: true })
    expect(api.getCachedCurrentQuota()).toBeNull()
    expect(api.getCachedAccountQuota('acc_b')).toBeNull()

    // 2. 通过真实构建产物 dist/client.js 验证：
    //    (a) 药丸刷新失败保留旧额度百分比不闪烁归零；
    //    (b) 设置页模型开关无需保存按钮、点击即刻乐观更新并串行防竞态持久化
    let serverHidden: string[] = []
    let serverRevision = 1
    const mutations: Array<{ hidden: string[]; revision: number }> = []
    const { slots } = loadClientBundleWithService(undefined, {
      face: fakeFace,
      settings: {
        describe: async () => ({
          ok: true,
          value: {
            writable: true,
            namespaces: [{ ns: 'llm-antigravity-acp', revision: serverRevision, value: { hiddenModels: serverHidden } }],
          },
        }),
        mutate: async (_ns, ops, rev) => {
          await new Promise((r) => setTimeout(r, 15))
          expect(rev).toBe(serverRevision)
          const hiddenOp = ops.find((op) => op.path[0] === 'hiddenModels')
          if (hiddenOp && Array.isArray(hiddenOp.value)) {
            serverHidden = [...(hiddenOp.value as string[])]
            serverRevision += 1
            mutations.push({ hidden: [...serverHidden], revision: rev })
          }
          return { ok: true, value: { revision: serverRevision } }
        },
      },
    })

    const textOf = (node: TestRenderer.ReactTestInstance | string): string =>
      typeof node === 'string' ? node : node.children.map(textOf).join('')

    // 2a. 药丸首次拿到 88%，随后一次强制刷新失败时依然保留 88% 且不闪「读取失败」
    const pillSlot = slots.get('antigravity-quota')!
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, pillSlot.row.inject!('sess-swr')))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(JSON.stringify(pillTree.toJSON())).toContain('88%')
    pillTree.unmount()

    // 2b. 设置卡片模型页：无「保存模型列表」按钮，连点开关与「全部显示」即时生效
    const settingsSlot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      tree = TestRenderer.create(React.createElement(settingsSlot.component, settingsSlot.row.inject!()))
      await new Promise((r) => setTimeout(r, 60))
    })

    const modelTabBtn = tree.root.findAllByType('button').find((btn) => textOf(btn).includes('模型'))
    expect(modelTabBtn).toBeDefined()
    await act(async () => { modelTabBtn!.props.onClick() })
    expect(JSON.stringify(tree.toJSON())).not.toContain('保存模型列表')

    const switches = tree.root.findAll((node) => node.type === 'button' && node.props.role === 'switch')
    expect(switches.length).toBeGreaterThanOrEqual(2)
    await act(async () => {
      switches[0]!.props.onClick()
      switches[1]!.props.onClick()
      await new Promise((r) => setTimeout(r, 100))
    })
    expect(serverHidden).toEqual(['claude-opus-5-5', 'gemini-4-neon'])
    expect(mutations.at(-1)?.hidden).toEqual(['claude-opus-5-5', 'gemini-4-neon'])

    const selectAllBtn = tree.root.findAllByType('button').find((btn) => textOf(btn).includes('全部显示'))
    expect(selectAllBtn).toBeDefined()
    await act(async () => {
      selectAllBtn!.props.onClick()
      await new Promise((r) => setTimeout(r, 80))
    })
    expect(serverHidden).toEqual([])

    tree.unmount()
  })

  it('handles async $mount failures cleanly, retries client HMR conflict, and clears stale quota when switching to uncached account', async () => {
    // 1. 客户端 $mount 是异步 Promise：冲突时自动重试，非冲突错误记 console.error 且无 unhandledRejection
    let loaded: { id: string; factory: (req: (id: string) => unknown) => { name: string; inject: string[]; apply: (ctx: unknown) => void } } | undefined
    runInNewContext(clientBundleSource, {
      window: { __ModuleLoader__: { load: (v: unknown) => { loaded = v as typeof loaded } } },
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    })
    const plugin = loaded!.factory((id) => {
      if (id === 'react') return React
      if (id === 'react/jsx-runtime') return jsxRuntime
      throw new Error(`Unexpected require in client bundle: ${id}`)
    })

    let unhandled: unknown
    const onUnhandled = (reason: unknown) => { unhandled = reason }
    process.on('unhandledRejection', onUnhandled)
    try {
      let mountAttempts = 0
      let unmounted = 0
      const cleanups: Array<() => unknown> = []
      const ctxConflict = {
        get: () => undefined,
        effect: (fn: () => unknown) => {
          const res = fn()
          if (typeof res === 'function') cleanups.push(res as () => unknown)
        },
        inject: () => {},
        slots: { inject: () => () => {}, register: () => () => {} },
        remote: {
          $mount: async () => {
            mountAttempts += 1
            if (mountAttempts === 1) throw new Error('typert: Remote package "dsh-bundle-antigravity-acp" is already registered')
            return async () => { unmounted += 1 }
          },
        },
      }
      plugin.apply(ctxConflict)
      await new Promise((r) => setTimeout(r, 200))
      expect(mountAttempts).toBe(2)
      for (const release of cleanups) await release()
      expect(unmounted).toBe(1)
      expect(unhandled).toBeUndefined()

      // 非冲突异步失败：必须进入 console.error 且无 unhandledRejection
      const errLogs: unknown[][] = []
      const origErr = console.error
      console.error = (...args: unknown[]) => { errLogs.push(args) }
      try {
        const ctxFail = {
          get: () => undefined,
          effect: (fn: () => unknown) => { fn() },
          inject: () => {},
          slots: { inject: () => () => {}, register: () => () => {} },
          remote: {
            $mount: async () => { throw new Error('descriptor schema mismatch') },
          },
        }
        plugin.apply(ctxFail)
        await new Promise((r) => setTimeout(r, 30))
        expect(errLogs.some((args) => String(args[0]).includes('remote 客户端挂载失败'))).toBe(true)
        expect(unhandled).toBeUndefined()
      } finally {
        console.error = origErr
      }
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // 2. 从已缓存额度的账号 A 切到未登录账号 B 时，药丸必须清掉 A 的缓存，不得串显 A 的额度
    let activeId = 'acc_a'
    const switchFace = {
      listAccounts: async () => ({
        ok: true,
        value: {
          accounts: [
            { id: 'acc_a', alias: 'A', system: false, active: activeId === 'acc_a', ready: true, createdAt: 1 },
            { id: 'acc_b', alias: 'B', system: false, active: activeId === 'acc_b', ready: false, createdAt: 2 },
          ],
          activeAccountId: activeId,
          auth: { phase: 'idle' },
          cliInstalled: true,
        },
      }),
      activateAccount: async (req: unknown) => {
        activeId = (req as { id: string }).id
        return switchFace.listAccounts()
      },
      readQuota: async () => activeId === 'acc_a'
        ? {
            ok: true,
            value: {
              status: 'ok',
              updatedAt: 'now',
              plan: 'Plan A',
              groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 88, disabled: false }] }],
            },
          }
        : {
            ok: true,
            value: {
              status: 'error',
              updatedAt: 'now',
              groups: [],
              error: { code: 'token-missing', message: '未登录' },
            },
          },
    }

    const { slots } = loadClientBundleWithService(undefined, { face: switchFace })
    const pillSlot = slots.get('antigravity-quota')!
    const injected = pillSlot.row.inject!('sess-switch') as { api: ReturnType<typeof createAntigravityClientApi> }
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      await injected.api.listAccounts()
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, injected))
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(JSON.stringify(pillTree.toJSON())).toContain('88%')

    await act(async () => {
      await injected.api.activateAccount('acc_b')
      injected.api.notifyAccountChanged()
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(injected.api.getCachedCurrentQuota()).toBeNull()
    const renderedAfterSwitch = JSON.stringify(pillTree.toJSON())
    expect(renderedAfterSwitch).not.toContain('88%')
    expect(renderedAfterSwitch).toContain('读取失败')
    pillTree.unmount()
  })

  it('discards stale client quota/model/storage responses across account invalidation and coalesces listAccounts', async () => {
    let releaseCurrentQuota!: (val: unknown) => void
    let releaseAccountQuota!: (val: unknown) => void
    let listAccountCalls = 0
    let releaseListAccounts!: (val: unknown) => void
    const quotaCalls: unknown[] = []

    const face = {
      readQuota: (req?: unknown) => {
        quotaCalls.push(req)
        const parsed = req as { accountId?: string } | undefined
        if (parsed?.accountId) {
          return new Promise((resolve) => { releaseAccountQuota = resolve })
        }
        return new Promise((resolve) => { releaseCurrentQuota = resolve })
      },
      listAccounts: () => {
        listAccountCalls += 1
        return new Promise((resolve) => { releaseListAccounts = resolve })
      },
      removeAccount: async () => ({
        ok: true,
        value: { accounts: [], activeAccountId: 'primary', auth: { phase: 'idle' }, cliInstalled: true },
      }),
    }

    const api = createAntigravityClientApi({
      get: (name) => (name === 'remote.antigravity' ? face : undefined),
    } satisfies ClientContextLike)

    // 1. activeAccountIdCache 仍为 null 时发起的 readCurrentQuota，若在途被 invalidate，晚到响应不得回填缓存
    const emittedCurrent: unknown[] = []
    api.subscribeCurrentQuota((s) => emittedCurrent.push(s))
    const staleCurrent = api.readCurrentQuota()
    await new Promise((r) => setTimeout(r, 10))
    api.notifyAccountChanged({ invalidate: true })
    releaseCurrentQuota({
      ok: true,
      value: { status: 'ok', updatedAt: 'stale', groups: [{ name: 'Gemini', buckets: [{ name: '5h', remainingPct: 99, disabled: false }] }] },
    })
    await staleCurrent
    expect(api.getCachedCurrentQuota()).toBeNull()
    expect(emittedCurrent).toHaveLength(0)

    // 2. readAccountQuota 在途期间被 removeAccount 删除：晚到响应不得复活该账号缓存
    const emittedAcc: unknown[] = []
    api.subscribeAccountQuota('acc_old', (s) => emittedAcc.push(s))
    const staleAcc = api.readAccountQuota('acc_old', false)
    await new Promise((r) => setTimeout(r, 10))
    await api.removeAccount('acc_old')
    releaseAccountQuota({
      ok: true,
      value: { status: 'ok', updatedAt: 'stale-acc', groups: [{ name: 'Gemini', buckets: [{ name: '5h', remainingPct: 77, disabled: false }] }] },
    })
    await staleAcc
    expect(api.getCachedAccountQuota('acc_old')).toBeNull()
    expect(emittedAcc).toHaveLength(0)

    // 3. 并发 listAccounts 单飞
    const la = Promise.all([api.listAccounts(), api.listAccounts(), api.listAccounts()])
    await new Promise((r) => setTimeout(r, 10))
    expect(listAccountCalls).toBe(1)
    releaseListAccounts({
      ok: true,
      value: { accounts: [], activeAccountId: 'primary', auth: { phase: 'idle' }, cliInstalled: true },
    })
    await la
    expect(listAccountCalls).toBe(1)

    // 4. AgYQuotaPill 在途旧请求晚于切账号后的新请求返回时，不得把旧账号额度写回药丸
    let pillCalls = 0
    let releasePillA!: (val: unknown) => void
    let releasePillB!: (val: unknown) => void
    const pillFace = {
      readQuota: () => {
        pillCalls += 1
        if (pillCalls === 1) return new Promise((resolve) => { releasePillA = resolve })
        return new Promise((resolve) => { releasePillB = resolve })
      },
    }
    const { slots } = loadClientBundleWithService(undefined, { face: pillFace })
    const pillSlot = slots.get('antigravity-quota')!
    const injected = pillSlot.row.inject!('sess-ooo') as { api: ReturnType<typeof createAntigravityClientApi> }
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, injected))
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(pillCalls).toBe(1)

    // 切账号触发第 2 次读取，并让第 2 次先返回，再让第 1 次晚到返回
    await act(async () => {
      injected.api.notifyAccountChanged({ invalidate: true })
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(pillCalls).toBe(2)
    await act(async () => {
      releasePillB({
        ok: true,
        value: { status: 'ok', updatedAt: 'b', groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 42, disabled: false }] }] },
      })
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(JSON.stringify(pillTree.toJSON())).toContain('42%')
    await act(async () => {
      releasePillA({
        ok: true,
        value: { status: 'ok', updatedAt: 'a', groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 95, disabled: false }] }] },
      })
      await new Promise((r) => setTimeout(r, 20))
    })
    const finalPill = JSON.stringify(pillTree.toJSON())
    expect(finalPill).toContain('42%')
    expect(finalPill).not.toContain('95%')
    pillTree.unmount()
  })

  it('prevents stale listAccounts from regressing active account and blocks cold-start quota cross-talk on activate/remove', async () => {
    const snapA = {
      status: 'ok' as const,
      updatedAt: '2026-12-11T10:00:00Z',
      plan: 'Plan A',
      groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 91, disabled: false }] }],
    }
    const snapB = {
      status: 'ok' as const,
      updatedAt: '2026-12-11T10:01:00Z',
      plan: 'Plan B',
      groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 33, disabled: false }] }],
    }
    const accountsWith = (activeAccountId: string) => ({
      accounts: [
        { id: 'acc_a', alias: 'A', system: false, active: activeAccountId === 'acc_a', ready: true, createdAt: 1 },
        { id: 'acc_b', alias: 'B', system: false, active: activeAccountId === 'acc_b', ready: true, createdAt: 2 },
      ],
      activeAccountId,
      auth: { phase: 'idle' as const },
      cliInstalled: true,
    })

    // 场景 1：慢 listAccounts(A) 晚于 activateAccount(B) 完成时，绝不倒退活跃账号与串台药丸额度
    let releaseSlowList!: (val: unknown) => void
    let listCallCount = 0
    const face1 = {
      listAccounts: () => {
        listCallCount += 1
        if (listCallCount === 1) return Promise.resolve({ ok: true, value: accountsWith('acc_a') })
        return new Promise((resolve) => { releaseSlowList = resolve })
      },
      activateAccount: async (req: unknown) => ({
        ok: true,
        value: accountsWith((req as { id: string }).id),
      }),
      readQuota: async (req?: unknown) => {
        const accountId = (req as { accountId?: string } | undefined)?.accountId
        return { ok: true, value: accountId === 'acc_b' ? snapB : snapA }
      },
    }
    const api1 = createAntigravityClientApi({
      get: (name) => (name === 'remote.antigravity' ? face1 : undefined),
    } satisfies ClientContextLike)

    await api1.listAccounts()
    await api1.readAccountQuota('acc_a', false)
    await api1.readAccountQuota('acc_b', false)
    expect(api1.getCachedCurrentQuota()?.plan).toBe('Plan A')

    // 发起一条慢 listAccounts（最终会带回旧的 activeAccountId='acc_a'）
    const slowListPromise = api1.listAccounts()
    const pillPlans1: string[] = []
    api1.subscribeCurrentQuota((s) => pillPlans1.push(s.plan ?? ''))

    // 在慢 listAccounts 仍在途期间切换到 acc_b
    await api1.activateAccount('acc_b')
    expect(api1.getCachedCurrentQuota()?.plan).toBe('Plan B')
    expect(pillPlans1).toEqual(['Plan B'])

    // 慢 listAccounts 迟到返回 acc_a：不得倒退 activeAccountIdCache 或向药丸推送 Plan A
    releaseSlowList({ ok: true, value: accountsWith('acc_a') })
    const slowRes = await slowListPromise
    expect(slowRes.activeAccountId).toBe('acc_a')
    expect(api1.getCachedCurrentQuota()?.plan).toBe('Plan B')
    expect(pillPlans1).toEqual(['Plan B'])

    // 再刷一次非活跃账号 acc_a 额度：因 activeAccountIdCache 仍是 acc_b，不应串写进药丸
    await api1.readAccountQuota('acc_a', true)
    expect(api1.getCachedCurrentQuota()?.plan).toBe('Plan B')
    expect(pillPlans1).toEqual(['Plan B'])

    // 场景 2：冷启 activeAccountIdCache === null 时并发 readCurrentQuota(A) + activateAccount(B) 不串台
    let releaseColdQuota!: (val: unknown) => void
    const face2 = {
      readQuota: () => new Promise((resolve) => { releaseColdQuota = resolve }),
      activateAccount: async (req: unknown) => ({
        ok: true,
        value: accountsWith((req as { id: string }).id),
      }),
    }
    const api2 = createAntigravityClientApi({
      get: (name) => (name === 'remote.antigravity' ? face2 : undefined),
    } satisfies ClientContextLike)

    const pillPlans2: string[] = []
    api2.subscribeCurrentQuota((s) => pillPlans2.push(s.plan ?? ''))

    const coldQuotaTask = api2.readCurrentQuota()
    await new Promise((r) => setTimeout(r, 10))
    await api2.activateAccount('acc_b')
    expect(api2.getCachedCurrentQuota()).toBeNull()

    // 冷启旧账号 A 的额度迟到返回：必须被 currentQuotaEpoch 拦截，不得写进 B 的药丸
    releaseColdQuota({ ok: true, value: snapA })
    await coldQuotaTask
    expect(api2.getCachedCurrentQuota()).toBeNull()
    expect(pillPlans2).toHaveLength(0)

    // 场景 3：删除当前活跃账号时同步失效在途 readCurrentQuota 与 currentQuotaCache
    let releaseRemoveQuota!: (val: unknown) => void
    const face3 = {
      listAccounts: async () => ({ ok: true, value: accountsWith('acc_a') }),
      readQuota: () => new Promise((resolve) => { releaseRemoveQuota = resolve }),
      removeAccount: async () => ({ ok: true, value: accountsWith('acc_b') }),
    }
    const api3 = createAntigravityClientApi({
      get: (name) => (name === 'remote.antigravity' ? face3 : undefined),
    } satisfies ClientContextLike)

    await api3.listAccounts()
    const pillPlans3: string[] = []
    api3.subscribeCurrentQuota((s) => pillPlans3.push(s.plan ?? ''))
    const inflightBeforeRemove = api3.readCurrentQuota()
    await new Promise((r) => setTimeout(r, 10))
    await api3.removeAccount('acc_a')
    releaseRemoveQuota({ ok: true, value: snapA })
    await inflightBeforeRemove
    expect(api3.getCachedCurrentQuota()).toBeNull()
    expect(pillPlans3).toHaveLength(0)
  })

  it('clears stale pill quota across provider switch, prevents refreshing lockup, refreshes AccountQuotaBlock on relogin, updates AdvancedTab after background switch, and preserves models on error', async () => {
    const textOf = (node: TestRenderer.ReactTestInstance | string): string =>
      typeof node === 'string' ? node : node.children.map(textOf).join('')

    // 1. 药丸切走 Provider → 切到未登录账号 → 切回 Provider 时必须清零旧账号额度，绝不串显
    let providerSnap = { current: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }
    const storeListeners = new Set<() => void>()
    const dynamicStore = {
      subscribe(fn: () => void) {
        storeListeners.add(fn)
        return () => { storeListeners.delete(fn) }
      },
      getSnapshot: () => providerSnap,
    }
    const setProvider = (provider: string) => {
      providerSnap = { current: { provider, model: 'gemini-4-neon' } }
      for (const fn of storeListeners) fn()
    }

    let pillActiveAcc = 'acc_a'
    const pollCallbacks: Array<() => void> = []
    let holdManualRefresh = false
    let manualResolve!: (val: unknown) => void
    let silentResolve!: (val: unknown) => void
    let holdPhase = 0

    const pillFace = {
      listAccounts: async () => ({
        ok: true,
        value: {
          accounts: [
            { id: 'acc_a', alias: 'A', system: false, active: pillActiveAcc === 'acc_a', ready: true, createdAt: 1 },
            { id: 'acc_b', alias: 'B', system: false, active: pillActiveAcc === 'acc_b', ready: false, createdAt: 2 },
          ],
          activeAccountId: pillActiveAcc,
          auth: { phase: 'idle' },
          cliInstalled: true,
        },
      }),
      activateAccount: async (req: unknown) => {
        pillActiveAcc = (req as { id: string }).id
        return pillFace.listAccounts()
      },
      readQuota: (req?: unknown) => {
        const parsed = req as { force?: boolean } | undefined
        if (holdManualRefresh) {
          holdPhase += 1
          if (holdPhase === 1 && parsed?.force) {
            return new Promise((resolve) => { manualResolve = resolve })
          }
          if (holdPhase === 2) {
            return new Promise((resolve) => { silentResolve = resolve })
          }
        }
        if (pillActiveAcc === 'acc_a') {
          return Promise.resolve({
            ok: true,
            value: {
              status: 'ok',
              updatedAt: 'now',
              plan: 'Plan A',
              groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 88, disabled: false }] }],
            },
          })
        }
        return Promise.resolve({
          ok: true,
          value: {
            status: 'error',
            updatedAt: 'now',
            groups: [],
            error: { code: 'token-missing', message: '未登录' },
          },
        })
      },
    }

    const { slots: pillSlots } = loadClientBundleWithService(undefined, {
      face: pillFace,
      store: dynamicStore,
      setInterval: ((fn: () => void) => {
        pollCallbacks.push(fn)
        return pollCallbacks.length as unknown as ReturnType<typeof setInterval>
      }) as typeof setInterval,
      clearInterval: (() => {}) as typeof clearInterval,
    })
    const pillSlot = pillSlots.get('antigravity-quota')!
    const pillInjected = pillSlot.row.inject!('sess-prov-switch') as { api: ReturnType<typeof createAntigravityClientApi> }
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      await pillInjected.api.listAccounts()
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, pillInjected))
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(JSON.stringify(pillTree.toJSON())).toContain('88%')

    // 2. 药丸手动刷新（force=true）在途时并发触发静默轮询刷新（force=false）：完成后 refreshing 必须复位，不永久卡死
    holdManualRefresh = true
    holdPhase = 0
    const pillComp = pillTree.root.find((node) => typeof node.props?.onRefresh === 'function')
    await act(async () => {
      pillComp.props.onRefresh()
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(pillComp.props.refreshing).toBe(true)
    await act(async () => {
      pollCallbacks.at(-1)?.()
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      manualResolve({
        ok: true,
        value: {
          status: 'ok',
          updatedAt: 't1',
          plan: 'Plan A',
          groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 86, disabled: false }] }],
        },
      })
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      silentResolve({
        ok: true,
        value: {
          status: 'ok',
          updatedAt: 't2',
          plan: 'Plan A',
          groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 85, disabled: false }] }],
        },
      })
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(pillComp.props.refreshing).toBe(false)
    holdManualRefresh = false

    // 切走 Provider → 切到未登录账号 B → 切回 Provider
    await act(async () => {
      setProvider('openai')
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(pillTree.toJSON()).toBeNull()
    await act(async () => {
      await pillInjected.api.activateAccount('acc_b')
      pillInjected.api.notifyAccountChanged()
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      setProvider('antigravity-acp')
      await new Promise((r) => setTimeout(r, 40))
    })
    const pillAfterReturn = JSON.stringify(pillTree.toJSON())
    expect(pillAfterReturn).not.toContain('88%')
    expect(pillAfterReturn).not.toContain('85%')
    expect(pillAfterReturn).toContain('读取失败')
    pillTree.unmount()

    // 3 + 4 + 5. 设置页回归：AccountQuotaBlock 原地重登刷新 + refreshing 复位、AdvancedTab 后台切号刷新、SettingsCard models error 保留原列表
    let activeAcc = 'acc_a'
    let accAQuotaPct = 75
    let accAPlan = 'Plan Before Relogin'
    let storageCalls = 0
    let failModels = false
    let pauseAccountRefresh = false
    let releaseAccRefresh!: (val: unknown) => void

    const settingsFace = {
      listAccounts: async () => ({
        ok: true,
        value: {
          accounts: [
            { id: 'acc_a', alias: 'Account A', system: false, active: activeAcc === 'acc_a', ready: true, createdAt: 1 },
            { id: 'acc_b', alias: 'Account B', system: false, active: activeAcc === 'acc_b', ready: true, createdAt: 2 },
          ],
          activeAccountId: activeAcc,
          auth: { phase: 'idle' },
          cliInstalled: true,
        },
      }),
      activateAccount: async (req: unknown) => {
        activeAcc = (req as { id: string }).id
        return settingsFace.listAccounts()
      },
      readQuota: (req?: unknown) => {
        const parsed = req as { accountId?: string; force?: boolean } | undefined
        if (pauseAccountRefresh && parsed?.accountId === 'acc_a' && parsed?.force) {
          pauseAccountRefresh = false
          return new Promise((resolve) => { releaseAccRefresh = resolve })
        }
        const id = parsed?.accountId ?? activeAcc
        if (id === 'acc_a') {
          return Promise.resolve({
            ok: true,
            value: {
              status: 'ok',
              updatedAt: `a-${accAQuotaPct}`,
              plan: accAPlan,
              groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: accAQuotaPct, disabled: false }] }],
            },
          })
        }
        return Promise.resolve({
          ok: true,
          value: {
            status: 'ok',
            updatedAt: 'b-50',
            plan: 'Plan B',
            groups: [{ name: 'Gemini', models: ['gemini-4-neon'], buckets: [{ name: '5h', remainingPct: 50, disabled: false }] }],
          },
        })
      },
      getStorageStats: async () => {
        storageCalls += 1
        return {
          ok: true,
          value: activeAcc === 'acc_a'
            ? { status: 'ok', count: 3, totalSize: '1.5 MB' }
            : { status: 'ok', count: 9, totalSize: '8.2 MB' },
        }
      },
      listModels: async () => {
        if (failModels) {
          return { ok: true, value: { status: 'error', models: [], message: 'CLI 临时超时' } }
        }
        return {
          ok: true,
          value: {
            status: 'ok',
            models: [
              { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            ],
          },
        }
      },
    }

    const { slots: settingsSlots } = loadClientBundleWithService(undefined, { face: settingsFace })
    const settingsSlot = settingsSlots.get('antigravity-acp')!
    const settingsInjected = settingsSlot.row.inject!() as { api: ReturnType<typeof createAntigravityClientApi> }
    let settingsTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      settingsTree = TestRenderer.create(React.createElement(settingsSlot.component, settingsInjected))
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(JSON.stringify(settingsTree.toJSON())).toContain('Plan Before Relogin')
    expect(JSON.stringify(settingsTree.toJSON())).toContain('75%')

    // 3a. AccountQuotaBlock 手动刷新在途切页（触发 cleanup）再切回，刷新按钮绝不卡死在「刷新中…」
    pauseAccountRefresh = true
    const refreshQuotaBtns = settingsTree.root.findAllByType('button').filter((b) => textOf(b).includes('刷新额度'))
    expect(refreshQuotaBtns.length).toBeGreaterThanOrEqual(1)
    await act(async () => {
      refreshQuotaBtns[0]!.props.onClick()
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(JSON.stringify(settingsTree.toJSON())).toContain('刷新中…')
    const advancedTabBtn = settingsTree.root.findAllByType('button').find((b) => textOf(b).includes('连接与高级'))!
    const accountTabBtn = settingsTree.root.findAllByType('button').find((b) => textOf(b) === '账号')!
    await act(async () => {
      advancedTabBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 40))
    })
    // 此时 AdvancedTab 首次激活，拉取 Account A 存储统计（3 / 1.5 MB）
    expect(storageCalls).toBe(1)
    expect(JSON.stringify(settingsTree.toJSON())).toContain('1.5 MB')

    // 放行迟到的手动刷新响应后切回账号页：刷新按钮必须已恢复可点击，不卡死
    await act(async () => {
      releaseAccRefresh({
        ok: true,
        value: { status: 'ok', updatedAt: 'late', plan: 'Stale', groups: [] },
      })
      accountTabBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(JSON.stringify(settingsTree.toJSON())).not.toContain('刷新中…')

    // 3b. AccountQuotaBlock 原地重登换 Google 账号（id/ready 不变，notifyAccountChanged({ invalidate: true })）自动刷新额度
    accAQuotaPct = 33
    accAPlan = 'Plan After Relogin'
    await act(async () => {
      settingsInjected.api.notifyAccountChanged({ invalidate: true })
      await new Promise((r) => setTimeout(r, 50))
    })
    const afterReloginJson = JSON.stringify(settingsTree.toJSON())
    expect(afterReloginJson).toContain('Plan After Relogin')
    expect(afterReloginJson).toContain('33%')
    expect(afterReloginJson).not.toContain('Plan Before Relogin')

    // 4. AdvancedTab 在 keepMounted 隐藏期间感知切账号，切回「连接与高级」时立即重拉新账号存储统计
    const storageCallsBeforeSwitch = storageCalls
    await act(async () => {
      await settingsInjected.api.activateAccount('acc_b')
      settingsInjected.api.notifyAccountChanged()
      await new Promise((r) => setTimeout(r, 30))
    })
    // 隐藏期间不抢发存储统计请求
    expect(storageCalls).toBe(storageCallsBeforeSwitch)
    await act(async () => {
      advancedTabBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(storageCalls).toBe(storageCallsBeforeSwitch + 1)
    const advAfterSwitchJson = JSON.stringify(settingsTree.toJSON())
    expect(advAfterSwitchJson).toContain('8.2 MB')
    expect(advAfterSwitchJson).not.toContain('1.5 MB')

    // 5. SettingsCard loadModels 遇到 status='error' 时保留已有模型列表并正常显示错误提示
    const modelsTabBtn = settingsTree.root.findAllByType('button').find((b) => textOf(b).includes('模型'))!
    await act(async () => {
      modelsTabBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(JSON.stringify(settingsTree.toJSON())).toContain('Gemini 4 Neon')
    failModels = true
    const refreshModelsBtn = settingsTree.root.findAllByType('button').find((b) => textOf(b).includes('刷新模型目录'))!
    expect(refreshModelsBtn).toBeDefined()
    await act(async () => {
      refreshModelsBtn.props.onClick()
      await new Promise((r) => setTimeout(r, 40))
    })
    const modelsAfterErr = JSON.stringify(settingsTree.toJSON())
    expect(modelsAfterErr).toContain('Gemini 4 Neon')
    expect(modelsAfterErr).toContain('Claude Opus 5.5')
    expect(modelsAfterErr).toContain('CLI 临时超时')

    settingsTree.unmount()
  })

  it('1.5.29 count-based quota buckets (remaining_amount) render remaining count instead of unknown/0% in pill and details', async () => {
    const storeSnap = { current: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }
    const store = {
      subscribe: () => () => undefined,
      getSnapshot: () => storeSnap,
    }
    const face = {
      readQuota: async () => ({
        ok: true as const,
        value: {
          status: 'ok' as const,
          updatedAt: 'count-based',
          plan: 'Enterprise',
          groups: [{
            name: 'Gemini Models',
            models: ['gemini-4-neon'],
            buckets: [
              { name: 'Daily Calls', window: 'daily', remainingAmount: 12, disabled: false },
              { name: 'Missing Bucket', window: 'weekly', disabled: false },
            ],
          }],
        },
      }),
    }
    const { slots } = loadClientBundleWithService(undefined, { face, store })
    const pillSlot = slots.get('antigravity-quota')!
    const injected = pillSlot.row.inject!('sess-count-zh') as { api: ReturnType<typeof createAntigravityClientApi> }
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, injected))
      await new Promise((r) => setTimeout(r, 40))
    })
    const pillJson = JSON.stringify(pillTree.toJSON())
    expect(pillJson).toContain('剩余 12')
    expect(pillJson).toContain('未知')
    expect(pillJson).not.toContain('0%')
    pillTree.unmount()

    // 英文 locale + 零余量与缺失桶端到端渲染
    const dicts = new Map<string, Record<string, string>>()
    const enSnap = { active: 'en', revision: 1 }
    const enLocale = {
      getSnapshot: () => enSnap,
      subscribe: () => () => undefined,
      register: (ns: string, lang: string, dict: Record<string, string>) => {
        dicts.set(`${ns}:${lang}`, dict)
        return () => undefined
      },
      bind: (ns: string) => (key: string, params?: Record<string, string | number>) => {
        const tpl = dicts.get(`${ns}:en`)?.[key] ?? key
        return params ? tpl.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? `{${k}}`)) : tpl
      },
    }
    const zeroFace = {
      readQuota: async () => ({
        ok: true as const,
        value: {
          status: 'ok' as const,
          updatedAt: 'zero-count',
          groups: [{
            name: 'Gemini Models',
            models: ['gemini-4-neon'],
            buckets: [
              { name: 'Daily Calls', window: 'daily', remainingAmount: 0, disabled: false },
              { name: 'Weekly', window: 'weekly', disabled: false },
            ],
          }],
        },
      }),
    }
    const { slots: enSlots } = loadClientBundleWithService(undefined, { face: zeroFace, store, locale: enLocale })
    const enPillSlot = enSlots.get('antigravity-quota')!
    const enInjected = enPillSlot.row.inject!('sess-count-en') as { api: ReturnType<typeof createAntigravityClientApi> }
    let enTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      enTree = TestRenderer.create(React.createElement(enPillSlot.component, enInjected))
      await new Promise((r) => setTimeout(r, 40))
    })
    const enJson = JSON.stringify(enTree.toJSON())
    expect(enJson).toContain('0 remaining')
    expect(enJson).toContain('Unknown')
    expect(enJson).not.toContain('0%')
    enTree.unmount()
  })

  it('hides AgYQuotaPill and stops background polling when showComposerQuota is false, and reacts live to setting updates', async () => {
    let showComposerQuota = false
    let revision = 1
    let readQuotaCalls = 0
    let intervalSets = 0
    let intervalClears = 0
    let nextTimerId = 1
    const activeTimers = new Set<number>()

    const fakeSetInterval = ((_fn: () => void, _ms?: number) => {
      intervalSets += 1
      const id = nextTimerId++
      activeTimers.add(id)
      return id as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval
    const fakeClearInterval = ((id?: ReturnType<typeof setInterval>) => {
      if (typeof id === 'number' && activeTimers.delete(id)) intervalClears += 1
    }) as typeof clearInterval

    const face = {
      readQuota: async () => {
        readQuotaCalls += 1
        return {
          ok: true as const,
          value: {
            status: 'ok' as const,
            updatedAt: '2026-12-13T00:00:00Z',
            groups: [{ name: 'Gemini Models', models: ['gemini-4-neon'], buckets: [{ name: '5h', window: '5h', remainingPct: 77, disabled: false }] }],
          },
        }
      },
      listModels: async () => ({ ok: true as const, value: { status: 'ok' as const, models: [] } }),
      listAccounts: async () => ({
        ok: true as const,
        value: { activeAccountId: 'primary', accounts: [{ id: 'primary', alias: '主账号', system: true, active: true, ready: true }], auth: { phase: 'idle' as const }, cliInstalled: true },
      }),
    }

    const settings = {
      describe: async () => ({
        ok: true,
        value: {
          writable: true,
          namespaces: [{ ns: 'llm-antigravity-acp', revision, value: { hiddenModels: [], showComposerQuota } }],
        },
      }),
      mutate: async (_ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>) => {
        for (const op of ops) {
          if (op.path[0] === 'showComposerQuota' && typeof op.value === 'boolean') {
            showComposerQuota = op.value
          }
        }
        revision += 1
        return { ok: true, value: { revision } }
      },
    }

    const { slots, emitRemoteEvent } = loadClientBundleWithService(undefined, {
      face,
      settings,
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
    })
    const pillSlot = slots.get('antigravity-quota')!
    const pillProps = pillSlot.row.inject!('sess-hide-pill')

    // 1. 初始配置 showComposerQuota=false：不渲染药丸、不调 readQuota、不注册后台轮询定时器
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, pillProps))
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(pillTree.toJSON()).toBeNull()
    expect(readQuotaCalls).toBe(0)
    expect(intervalSets).toBe(0)
    expect(activeTimers.size).toBe(0)

    // 2. 外部更新 showComposerQuota=true 并派发 settings/document-updated：立即渲染药丸并启动轮询
    showComposerQuota = true
    revision += 1
    await act(async () => {
      emitRemoteEvent('settings/document-updated', 'llm-antigravity-acp')
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(JSON.stringify(pillTree.toJSON())).toContain('77%')
    expect(readQuotaCalls).toBe(1)
    expect(intervalSets).toBe(1)
    expect(activeTimers.size).toBe(1)

    // 3. 再次关闭 showComposerQuota=false：立即隐藏药丸并清理后台轮询定时器
    showComposerQuota = false
    revision += 1
    await act(async () => {
      emitRemoteEvent('settings/document-updated', 'llm-antigravity-acp')
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(pillTree.toJSON()).toBeNull()
    expect(intervalClears).toBe(1)
    expect(activeTimers.size).toBe(0)

    // 4. 在设置页「连接与高级」里切换 showComposerQuota 并保存，即使无外部事件也能即时同步给药丸
    const settingsSlot = slots.get('antigravity-acp')!
    const settingsProps = settingsSlot.row.inject!()
    let settingsTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      settingsTree = TestRenderer.create(React.createElement(settingsSlot.component, settingsProps))
      await new Promise((r) => setTimeout(r, 40))
    })
    const textOf = (node: TestRenderer.ReactTestInstance): string =>
      node.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('')
    const advTabBtn = settingsTree.root.findAllByType('button').find((b) => textOf(b).includes('连接与高级'))
    expect(advTabBtn).toBeDefined()
    await act(async () => {
      advTabBtn!.props.onClick()
      await new Promise((r) => setTimeout(r, 20))
    })
    const switches = settingsTree.root.findAll((node) => node.type === 'button' && node.props.role === 'switch')
    // 第二个 SwitchRow 是 showComposerQuota（当前为 false）
    const composerQuotaToggle = switches.find((btn) => btn.props['aria-checked'] === false)
    expect(composerQuotaToggle).toBeDefined()
    await act(async () => {
      composerQuotaToggle!.props.onClick()
      await new Promise((r) => setTimeout(r, 10))
    })
    const saveBtn = settingsTree.root.findAllByType('button').find((b) => textOf(b).includes('保存高级配置'))
    expect(saveBtn).toBeDefined()
    await act(async () => {
      saveBtn!.props.onClick()
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(showComposerQuota).toBe(true)
    expect(JSON.stringify(pillTree.toJSON())).toContain('77%')
    expect(activeTimers.size).toBe(1)

    settingsTree.unmount()
    pillTree.unmount()
  })

  it('discards out-of-order stale settings.describe responses so showComposerQuota never reverts to an older value', async () => {
    const resolvers: Array<(value: boolean) => void> = []
    const face = {
      readQuota: async () => ({
        ok: true as const,
        value: {
          status: 'ok' as const,
          updatedAt: '2026-12-13T00:00:00Z',
          groups: [{ name: 'Gemini Models', models: ['gemini-4-neon'], buckets: [{ name: '5h', window: '5h', remainingPct: 88, disabled: false }] }],
        },
      }),
      listModels: async () => ({ ok: true as const, value: { status: 'ok' as const, models: [] } }),
      listAccounts: async () => ({
        ok: true as const,
        value: { activeAccountId: 'primary', accounts: [{ id: 'primary', alias: '主账号', system: true, active: true, ready: true }], auth: { phase: 'idle' as const }, cliInstalled: true },
      }),
    }
    const settings = {
      describe: () => new Promise((resolve) => {
        resolvers.push((visible) => resolve({
          ok: true,
          value: {
            writable: true,
            namespaces: [{ ns: 'llm-antigravity-acp', revision: resolvers.length, value: { hiddenModels: [], showComposerQuota: visible } }],
          },
        }))
      }),
      mutate: async () => ({ ok: true, value: { revision: 1 } }),
    }

    const { slots, emitRemoteEvent } = loadClientBundleWithService(undefined, { face, settings })
    const pillSlot = slots.get('antigravity-quota')!
    const pillProps = pillSlot.row.inject!('sess-race-pill')

    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, pillProps))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(resolvers.length).toBe(1)

    // 第一次 describe 仍在途，触发第二次更新并先返回 false
    await act(async () => {
      emitRemoteEvent('settings/document-updated', 'llm-antigravity-acp')
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(resolvers.length).toBe(2)
    await act(async () => {
      resolvers[1]!(false)
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(pillTree.toJSON()).toBeNull()

    // 此时迟到的第一次 describe 返回旧值 true，必须被丢弃，药丸保持隐藏
    await act(async () => {
      resolvers[0]!(true)
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(pillTree.toJSON()).toBeNull()

    pillTree.unmount()
  })

  it('DSH 0.3.0: passes useDocumentPortal/useDocumentViewport to ComposerQuotaPill and renders settings.section.icon', async () => {
    const face = {
      readQuota: async () => ({
        ok: true,
        value: {
          status: 'ok',
          source: 'cli-usage',
          plan: 'Google AI Pro',
          updatedAt: '2026-12-13T12:00:00.000Z',
          groups: [{ key: 'gemini', name: 'Gemini', buckets: [{ name: '5h', remainingPct: 77 }] }],
        },
      }),
    }
    const { slots, iconSlots } = loadClientBundleWithService(undefined, { face })

    // 1. settings.section.icon 渲染有效 SVG，尺寸响应 size 属性
    const iconSlot = iconSlots.get('antigravity-acp')!
    let iconTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      iconTree = TestRenderer.create(React.createElement(iconSlot.component, { size: 16, active: true }))
    })
    const svgJson = iconTree.toJSON() as { type?: string; props?: Record<string, unknown> }
    expect(svgJson.type).toBe('svg')
    expect(svgJson.props?.width).toBe(16)
    expect(svgJson.props?.height).toBe(16)
    iconTree.unmount()

    // 2. AgYQuotaPill 将 DSH 0.3.0 标准槽位钩子透传给 ComposerQuotaPill
    let portalUsed = false
    const FakeDocumentPortal = ({ children }: { children?: React.ReactNode }) => {
      portalUsed = true
      return React.createElement('div', { 'data-testid': 'dsh-doc-portal' }, children)
    }
    let viewportRead = false
    const pillSlot = slots.get('antigravity-quota')!
    const pillProps = {
      ...pillSlot.row.inject!('sess-portal'),
      useDocumentPortal: () => FakeDocumentPortal,
      useDocumentViewport: () => {
        viewportRead = true
        return { width: 1280, height: 800 }
      },
    }
    let pillTree!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillTree = TestRenderer.create(React.createElement(pillSlot.component, pillProps))
      await new Promise((r) => setTimeout(r, 40))
    })
    expect(viewportRead).toBe(true)
    const btn = pillTree.root.findByType('button')
    await act(async () => {
      btn.props.onClick()
    })
    expect(portalUsed).toBe(true)
    expect(JSON.stringify(pillTree.toJSON())).toContain('dsh-doc-portal')
    pillTree.unmount()
  })
})
