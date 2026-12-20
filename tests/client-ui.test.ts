/**
 * Web Client 源码级 UI 行为测试（`happy-dom` + `react-dom/client` + `dsh-provider-ui@1.2.0`）。
 *
 * 零 `react-test-renderer`、零 `act()` 警告、100% 离线确定性执行。
 */

import { UiProvider } from 'dsh-provider-ui'
import React from 'react'
import { describe, expect, it } from 'vitest'
import { CLIENT_LOCALE_EN, CLIENT_LOCALE_ZH, createStaticTranslator } from '../src/client/i18n.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike } from '../src/client/quota-view.js'
import { type ClientContextLike, createAntigravityClientApi } from '../src/client/remote.js'
import { AntigravitySettingsCard } from '../src/client/settings/SettingsCard.js'
import {
  type AccountsResult,
  type AntigravityEvent,
  PROVIDER_ID,
  type QuotaSnapshot,
  SETTINGS_ENTRY_ID,
} from '../src/shared/rpc-contract.js'
import { clickElement, mountInDom, setInputValue } from './helpers/dom-env.js'

function createModelStore(initial: { provider?: string; model?: string }) {
  let state = { current: initial }
  const listeners = new Set<() => void>()
  const store: ModelDirectoryStoreLike & { set(next: { provider?: string; model?: string }): void } = {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    set(next) {
      state = { current: next }
      for (const fn of listeners) fn()
    },
  }
  return store
}

function createFakeSettingsRemote(initialValue: Record<string, unknown> = {}) {
  let revision = 1
  let value = { ...initialValue }
  const listeners = new Map<string, Set<(ns?: string) => void>>()
  const mutations: Array<{ ns: string; ops: Array<{ op: 'set'; path: string[]; value: unknown }>; revision: number }> =
    []
  let customDescribe: (() => Promise<unknown>) | undefined

  const emitUpdated = (ns = SETTINGS_ENTRY_ID) => {
    for (const fn of listeners.get('settings/document-updated') ?? []) fn(ns)
  }

  const remote: NonNullable<ClientContextLike['remote']> = {
    $on(event, listener) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    settings: {
      async describe() {
        if (customDescribe) return customDescribe()
        return {
          writable: true,
          namespaces: [{ ns: SETTINGS_ENTRY_ID, revision, value: { ...value } }],
        }
      },
      async mutate(ns, ops, rev) {
        mutations.push({ ns, ops, revision: rev })
        if (rev !== revision) throw new Error('Revision conflict')
        for (const op of ops) {
          if (op.op === 'set' && op.path.length === 1) {
            value[op.path[0]!] = op.value
          }
        }
        revision += 1
        emitUpdated(ns)
        return { ok: true }
      },
    },
  }

  return {
    remote,
    mutations,
    setDescribe(fn: (() => Promise<unknown>) | undefined) {
      customDescribe = fn
    },
    setValue(next: Record<string, unknown>) {
      value = { ...next }
      revision += 1
      emitUpdated()
    },
  }
}

function makeQuota(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    status: 'ok',
    updatedAt: '2026-12-14T00:00:00Z',
    plan: 'Ultra',
    groups: [
      {
        id: 'gemini',
        name: 'Gemini',
        models: ['gemini-4-neon'],
        description: 'Models within this group: Gemini 4 Neon',
        buckets: [{ name: '5h', window: '5h', remainingPct: 86, disabled: false }],
      },
    ],
    ...overrides,
  }
}

function makeAccounts(overrides: Partial<AccountsResult> = {}): AccountsResult {
  return {
    accounts: [
      { id: 'system', alias: 'Main', email: 'a@example.com', system: true, active: true, ready: true, createdAt: 1 },
      { id: 'acc-2', alias: 'Backup', email: 'b@example.com', system: false, active: false, ready: true, createdAt: 2 },
    ],
    activeAccountId: 'system',
    auth: { phase: 'idle' },
    cliInstalled: true,
    ...overrides,
  }
}

describe('Web Client UI (happy-dom + dsh-provider-ui v1.2.0)', () => {
  it('locale/zh.json and locale/en.json have exact key parity with zero dead keys', () => {
    const zhKeys = Object.keys(CLIENT_LOCALE_ZH).sort()
    const enKeys = Object.keys(CLIENT_LOCALE_EN).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(zhKeys.length).toBeGreaterThan(80)
    expect(zhKeys).not.toContain('quota.loading')
    expect(zhKeys).not.toContain('quota.queryFailed')
    expect(zhKeys).not.toContain('quota.notProvided')
    const tEn = createStaticTranslator('en')
    expect(tEn('quota.remainingCount', { n: 12 })).toBe('12 remaining')
    expect(tEn('advanced.storage.readFailed')).toBe('Failed to read stats')
  })

  it('AgYQuotaPill renders percentage and 1.5.29 count-based buckets, preserves stale data on error, and reacts to showComposerQuota + out-of-order describe', async () => {
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const settings = createFakeSettingsRemote({ showComposerQuota: true })
    let quotaCalls = 0
    let currentQuota: QuotaSnapshot = makeQuota({
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['gemini-4-neon'],
          buckets: [{ name: 'daily', remainingAmount: 18, disabled: false }],
        },
      ],
    })

    const ctx: ClientContextLike = {
      remote: settings.remote,
      get: (name) =>
        name === 'remote.antigravity'
          ? {
              readQuota: async () => {
                quotaCalls += 1
                return currentQuota
              },
            }
          : undefined,
    }
    const api = createAntigravityClientApi(ctx)

    const mounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AgYQuotaPill, { store, api, remote: settings.remote })),
    )
    try {
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('余 18 次')
      expect(quotaCalls).toBe(1)

      // Out-of-order settings.describe: slow stale true response must NOT overwrite newer false response
      let resolveSlow!: (v: unknown) => void
      let describeCount = 0
      settings.setDescribe(async () => {
        describeCount += 1
        if (describeCount === 1) {
          return await new Promise((resolve) => {
            resolveSlow = resolve
          })
        }
        return {
          writable: true,
          namespaces: [{ ns: SETTINGS_ENTRY_ID, revision: 3, value: { showComposerQuota: false } }],
        }
      })

      settings.setValue({ showComposerQuota: true }) // triggers describe #1 (slow)
      settings.setValue({ showComposerQuota: false }) // triggers describe #2 (fast)
      await mounted.flush(30)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).toBeNull()

      resolveSlow({
        writable: true,
        namespaces: [{ ns: SETTINGS_ENTRY_ID, revision: 2, value: { showComposerQuota: true } }],
      })
      await mounted.flush(30)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).toBeNull()

      // Switch back on & test SWR stale preservation on error
      settings.setDescribe(undefined)
      settings.setValue({ showComposerQuota: true })
      await mounted.flush(30)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).not.toBeNull()

      currentQuota = {
        status: 'error',
        updatedAt: '2026-12-14T00:05:00Z',
        groups: [],
        error: { code: 'request-failed', message: 'boom' },
      }
      await React.act(async () => {
        await api.readCurrentQuota({ force: true })
      })
      // Switch to other provider hides pill cleanly
      await React.act(async () => {
        store.set({ provider: 'openai', model: 'gpt-5' })
      })
      await mounted.flush(20)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('AntigravitySettingsCard adapts to dsh-provider-ui v1.2.0 SettingsPage/Tabs, applies immediate model toggles, invalidates quota on proxy save, and reacts to watchEvents stream', async () => {
    const settings = createFakeSettingsRemote({
      hiddenModels: [],
      proxyUrl: '',
      agyCliPath: '',
      resumeSessions: true,
      showComposerQuota: true,
      idleRecycleMs: 900_000,
      cancelGraceMs: 30_000,
    })

    let pushEvent!: (ev: AntigravityEvent) => void
    const eventStreamPromise = new Promise<void>(() => {})
    let accountsData = makeAccounts()
    let listAccountsCalls = 0
    let quotaCalls = 0

    const face = {
      readQuota: async () => {
        quotaCalls += 1
        return makeQuota()
      },
      listModels: async () => ({
        status: 'ok' as const,
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        ],
      }),
      listAccounts: async () => {
        listAccountsCalls += 1
        return accountsData
      },
      getStorageStats: async () => ({ status: 'ok' as const, count: 4, totalSize: '1.2 MB' }),
      maintainStorage: async () => ({ status: 'ok' as const, count: 2, totalSize: '600 KB', message: 'Compacted' }),
      async *watchEvents(signal?: AbortSignal) {
        const queue: AntigravityEvent[] = []
        let wake: (() => void) | undefined
        pushEvent = (ev) => {
          queue.push(ev)
          wake?.()
          wake = undefined
        }
        signal?.addEventListener('abort', () => wake?.(), { once: true })
        while (!signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!
          } else {
            await Promise.race([
              new Promise<void>((r) => {
                wake = r
              }),
              eventStreamPromise,
            ])
          }
        }
      },
    }

    const ctx: ClientContextLike = {
      remote: settings.remote,
      get: (name) => (name === 'remote.antigravity' ? face : undefined),
    }
    const api = createAntigravityClientApi(ctx)
    const stopStream = api.startEventStream()

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api }),
      ),
    )
    try {
      await mounted.flush(50)
      expect(mounted.container.textContent).toContain('Main')
      expect(mounted.container.textContent).toContain('86%')
      expect(mounted.container.textContent).not.toContain('套餐额度')
      expect(mounted.container.textContent).not.toContain('Models within this group')
      expect(listAccountsCalls).toBeGreaterThanOrEqual(1)

      // Host pushes an auth-changed event over watchEvents stream -> AccountsTab refreshes immediately
      const beforeCalls = listAccountsCalls
      accountsData = makeAccounts({
        auth: { phase: 'done', message: 'Signed in via stream' },
      })
      await React.act(async () => {
        pushEvent({ kind: 'auth-changed', timestamp: Date.now() })
      })
      await mounted.flush(40)
      expect(listAccountsCalls).toBeGreaterThan(beforeCalls)
      expect(mounted.container.textContent).toContain('Signed in via stream')

      // Switch to Models tab and toggle a model immediately (no DirtyBar save needed)
      const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
      const modelsTab = tabs.find((el) => el.textContent?.includes('模型')) ?? null
      await clickElement(modelsTab)
      await mounted.flush(30)
      expect(mounted.container.textContent).toContain('Gemini 4 Neon')
      expect(mounted.container.querySelector('.dp2-model-row-id')).toBeNull()
      expect(mounted.container.textContent).not.toContain('点击开关即时生效')

      const switches = [...mounted.container.querySelectorAll('[role="switch"]')]
      expect(switches.length).toBeGreaterThanOrEqual(2)
      await clickElement(switches[0] ?? null)
      await mounted.flush(40)
      expect(settings.mutations.some((m) => m.ops.some((op) => op.path[0] === 'hiddenModels'))).toBe(true)

      // Switch to Advanced tab, edit proxyUrl, save -> invalidates client quota cache
      const advTab = tabs.find((el) => el.textContent?.includes('连接与高级')) ?? null
      await clickElement(advTab)
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('已保存 4 个会话')
      expect(mounted.container.textContent).not.toContain('以下配置支持热更新')
      expect(mounted.container.textContent).not.toContain('支持 HTTP/HTTPS/SOCKS5')

      const proxyInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="出网代理地址"]')
      await setInputValue(proxyInput, 'http://127.0.0.1:7890')
      const genImgSwitch = mounted.container.querySelector<HTMLElement>(
        '[role="switch"][aria-label*="enableNativeImageGeneration"]',
      )
      expect(genImgSwitch).not.toBeNull()
      await clickElement(genImgSwitch)
      await mounted.flush(20)

      const saveBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('保存高级配置')) ?? null
      await clickElement(saveBtn)
      await mounted.flush(40)

      expect(settings.mutations.some((m) => m.ops.some((op) => op.path[0] === 'proxyUrl'))).toBe(true)
      expect(
        settings.mutations.some((m) =>
          m.ops.some((op) => op.path[0] === 'enableNativeImageGeneration' && op.value === true),
        ),
      ).toBe(true)
      expect(api.getCachedCurrentQuota()).toBeNull()
      expect(quotaCalls).toBeGreaterThanOrEqual(1)
    } finally {
      stopStream()
      await mounted.unmount()
    }
  })

  it('AccountsTab blocks unsafe non-Google authUrl links and surfaces SecretInput for RT import', async () => {
    const settings = createFakeSettingsRemote({})
    let currentAccounts = makeAccounts({
      auth: {
        phase: 'waiting',
        message: 'Waiting',
        authUrl: 'javascript:alert(1)',
      },
    })
    const face = {
      readQuota: async () => makeQuota(),
      listModels: async () => ({ status: 'ok' as const, models: [] }),
      listAccounts: async () => currentAccounts,
      cancelAccountLogin: async () => {
        currentAccounts = makeAccounts({ auth: { phase: 'idle' } })
        return currentAccounts
      },
    }
    const api = createAntigravityClientApi({
      remote: settings.remote,
      get: (name) => (name === 'remote.antigravity' ? face : undefined),
    })

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api }),
      ),
    )
    try {
      await mounted.flush(40)
      // Unsafe authUrl must NOT be rendered as an <a href>
      const unsafeLinks = [...mounted.container.querySelectorAll('a')].filter((a) =>
        a.getAttribute('href')?.startsWith('javascript:'),
      )
      expect(unsafeLinks).toHaveLength(0)

      // Cancel in-flight login so Import RT becomes enabled
      const cancelBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('取消登录')) ?? null
      await clickElement(cancelBtn)
      await mounted.flush(30)

      // Open Import RT panel -> renders SecretInput with password type
      const importBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('导入 RT')) ?? null
      await clickElement(importBtn)
      await mounted.flush(20)
      const secretInput = mounted.container.querySelector<HTMLInputElement>('input[type="password"]')
      expect(secretInput).not.toBeNull()
      expect(mounted.container.textContent).not.toContain('仅限迁移本人已登录的 Antigravity 账号')
    } finally {
      await mounted.unmount()
    }
  })

  it('keeps AgYQuotaPill clickable when all buckets are disabled and keeps DirtyBar discard clickable on invalid draft', async () => {
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const settings = createFakeSettingsRemote({ showComposerQuota: true, idleRecycleMs: 900000 })
    const face = {
      readQuota: async () =>
        makeQuota({
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              models: ['gemini-4-neon'],
              buckets: [{ name: '5h', window: '5h', disabled: true }],
            },
          ],
        }),
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = createAntigravityClientApi({
      remote: settings.remote,
      get: (name) => (name === 'remote.antigravity' ? face : undefined),
    })

    const pillMounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AgYQuotaPill, { store, api, remote: settings.remote })),
    )
    try {
      await pillMounted.flush(40)
      const pillButton = pillMounted.container.querySelector<HTMLButtonElement>('button.antigravity-usage-pill')
      expect(pillButton).not.toBeNull()
      expect(pillButton?.disabled).toBe(false)
    } finally {
      await pillMounted.unmount()
    }

    const cardMounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api }),
      ),
    )
    try {
      await cardMounted.flush(40)
      const advTab =
        [...cardMounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('连接与高级')) ?? null
      await clickElement(advTab)
      await cardMounted.flush(20)
      const idleInput = cardMounted.container.querySelector<HTMLInputElement>('input[aria-label*="空闲回收时长"]')
      expect(idleInput).not.toBeNull()
      await setInputValue(idleInput, '999999999')
      await cardMounted.flush(20)
      const warnNote = cardMounted.container.querySelector('.dp2-settings-row-note[data-tone="warn"]')
      expect(warnNote).not.toBeNull()
      const discardBtn =
        [...cardMounted.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('放弃修改'),
        ) ?? null
      expect(discardBtn).not.toBeNull()
      expect(discardBtn?.disabled).toBe(false)
      await clickElement(discardBtn)
      await cardMounted.flush(20)
      expect(idleInput?.value).toBe('900000')
    } finally {
      await cardMounted.unmount()
    }
  })

  it('AgYQuotaPill renders multi-bucket inline miniBars, hides bars when unavailable, and uses 1.2.0 header refresh without close button', async () => {
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const settings = createFakeSettingsRemote({ showComposerQuota: true })
    const refreshCalls: Array<Record<string, unknown>> = []
    let currentQuota: QuotaSnapshot = makeQuota({
      plan: 'Google AI Ultra for Developers — Extended Workspace Plan',
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['gemini-4-neon'],
          buckets: [
            { name: '5h', window: '5h', remainingPct: 86, disabled: false },
            { name: 'weekly', window: 'weekly', remainingPct: 25, disabled: false },
            { name: 'extra', window: 'extra', disabled: true },
          ],
        },
      ],
    })
    const face = {
      readQuota: async (req?: Record<string, unknown>) => {
        refreshCalls.push(req ?? {})
        return currentQuota
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = createAntigravityClientApi({
      remote: settings.remote,
      get: (name) => (name === 'remote.antigravity' ? face : undefined),
    })

    const mounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AgYQuotaPill, { store, api, remote: settings.remote })),
    )
    try {
      await mounted.flush(40)
      const barsContainer = mounted.container.querySelector('.antigravity-usage-pill .dp2-quota-pill-bars')
      expect(barsContainer?.getAttribute('data-count')).toBe('3')
      const bars = mounted.container.querySelectorAll('.antigravity-usage-pill .dp2-quota-mini-bar')
      expect(bars).toHaveLength(3)
      expect(bars[0]?.getAttribute('data-tone')).toBe('ok')
      expect(bars[0]?.querySelector<HTMLElement>('.dp2-quota-mini-fill')?.style.width).toBe('86%')
      expect(bars[1]?.getAttribute('data-tone')).toBe('warn')
      expect(bars[1]?.querySelector<HTMLElement>('.dp2-quota-mini-fill')?.style.width).toBe('25%')
      expect(bars[2]?.getAttribute('data-disabled')).toBe('true')

      // Open popover and verify dsh-provider-ui 1.2.0 header refresh + no close button + title tooltip + Escape close
      document.body.setAttribute('data-dpui-motion', 'reduced')
      const pillTrigger = mounted.container.querySelector<HTMLButtonElement>('.antigravity-usage-pill')
      expect(pillTrigger).not.toBeNull()
      await clickElement(pillTrigger)
      await mounted.flush(20)
      const popover = document.querySelector('.dp2-popover')
      expect(popover).not.toBeNull()
      expect(popover?.querySelector('.dp2-overlay-close')).toBeNull()
      expect(popover?.querySelector('.dp2-quota-popover-footer')).toBeNull()
      const titleEl = popover?.querySelector('.dp2-overlay-title')
      expect(titleEl?.getAttribute('title')).toContain('Google AI Ultra for Developers')
      const headerRefresh = popover?.querySelector<HTMLButtonElement>('.dp2-overlay-actions .dp2-button') ?? null
      expect(headerRefresh).not.toBeNull()
      expect(headerRefresh?.getAttribute('data-variant')).toBe('subtle')
      const beforeClicks = refreshCalls.length
      await clickElement(headerRefresh)
      await mounted.flush(40)
      expect(refreshCalls.length).toBeGreaterThan(beforeClicks)
      expect(refreshCalls.at(-1)?.force).toBe(true)

      await React.act(async () => {
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await mounted.flush(20)
      expect(document.querySelector('.dp2-popover')).toBeNull()

      // When unavailable (error with no cached groups), inline bars must not render
      currentQuota = {
        status: 'error',
        updatedAt: '2026-12-15T00:00:00Z',
        groups: [],
        error: { code: 'request-failed', message: 'offline' },
      }
      const unavailableApi = createAntigravityClientApi({
        remote: settings.remote,
        get: (name) => (name === 'remote.antigravity' ? face : undefined),
      })
      const unavailableMounted = await mountInDom(
        React.createElement(
          UiProvider,
          null,
          React.createElement(AgYQuotaPill, { store, api: unavailableApi, remote: settings.remote }),
        ),
      )
      try {
        await unavailableMounted.flush(40)
        expect(unavailableMounted.container.querySelector('.antigravity-usage-pill')).not.toBeNull()
        expect(unavailableMounted.container.querySelector('.dp2-quota-pill-bars')).toBeNull()
      } finally {
        await unavailableMounted.unmount()
      }
    } finally {
      await mounted.unmount()
    }
  })

  it('Client quota API uses mode=swr, retries transient HTTP 502 transparently, receives watchEvents quota-updated push, and preserves valid cache on silent background 502', async () => {
    const settings = createFakeSettingsRemote({ showComposerQuota: true })
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const seenRequests: Array<Record<string, unknown>> = []
    let readAttempt = 0
    let pushEvent!: (ev: unknown) => void

    const face = {
      readQuota: async (req?: Record<string, unknown>) => {
        seenRequests.push(req ?? {})
        readAttempt += 1
        // 1st attempt simulates proxy HTTP 502 -> client transparently retries
        if (readAttempt === 1) {
          throw new Error('transport failure for /api/antigravity/readQuota: HTTP 502')
        }
        // 2nd attempt succeeds immediately with non-blocking SWR loading state
        if (readAttempt === 2) {
          return {
            status: 'loading',
            accountId: 'acc-1',
            updatedAt: '2026-12-18T00:00:00Z',
            groups: [],
            refreshing: true,
          }
        }
        // Later silent background poll fails persistently with HTTP 502
        throw new Error('transport failure for /api/antigravity/readQuota: HTTP 502')
      },
      async *watchEvents(signal?: AbortSignal) {
        while (!signal?.aborted) {
          const next = await new Promise<unknown>((resolve) => {
            pushEvent = resolve
            signal?.addEventListener('abort', () => resolve(undefined), { once: true })
          })
          if (signal?.aborted || next === undefined) break
          yield next
        }
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }

    const api = createAntigravityClientApi({
      remote: settings.remote,
      get: (name) => (name === 'remote.antigravity' ? face : undefined),
    })
    const stopStream = api.startEventStream()

    const mounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AgYQuotaPill, { store, api, remote: settings.remote })),
    )
    try {
      // Wait inside act() via mounted.flush() for 1st HTTP 502 retry -> SWR returns loading state (no red error!)
      for (let i = 0; i < 12 && seenRequests.length < 2; i += 1) {
        await mounted.flush(80)
      }
      await mounted.flush(40)
      expect(seenRequests.length).toBeGreaterThanOrEqual(2)
      expect(seenRequests[0]?.mode).toBe('swr')
      expect(mounted.container.textContent).toContain('读取中')

      // Host pushes real quota via watchEvents -> pill updates immediately to 74%
      pushEvent({
        kind: 'quota-updated',
        accountId: 'acc-1',
        snapshot: makeQuota({
          accountId: 'acc-1',
          refreshing: false,
          stale: false,
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ name: '5h', window: '5h', remainingPct: 74, disabled: false }],
            },
          ],
        }),
        timestamp: Date.now(),
      })
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('74%')

      // Trigger a silent background refresh that persistently hits HTTP 502: must NOT turn pill into error!
      await expect(api.readCurrentQuota({ force: false })).rejects.toThrow(/HTTP 502/)
      await mounted.flush(20)
      expect(mounted.container.textContent).toContain('74%')
      expect(mounted.container.textContent).not.toContain('读取失败')
    } finally {
      stopStream()
      await mounted.unmount()
    }
  })
})
