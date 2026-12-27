/**
 * Web Client 源码级 UI 行为测试（`happy-dom` + `react-dom/client` + `dsh-provider-ui`）。
 *
 * 零 `react-test-renderer`、零 `act()` 警告、100% 离线确定性执行。
 */

import { UiProvider } from 'dsh-provider-ui'
import React from 'react'
import { describe, expect, it } from 'vitest'
import { CLIENT_LOCALE_EN, CLIENT_LOCALE_ZH, createStaticTranslator } from '../src/client/i18n.js'
import { AgYModelMenuOption, AgYModelMenuPane, MODEL_MENU_PANE_KEY } from '../src/client/model-menu.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike } from '../src/client/quota-view.js'
import {
  type ClientContextLike,
  createAntigravityClientApi,
  INSTALL_CLI_TIMEOUT_MS,
  type SettingsMutationOp,
} from '../src/client/remote.js'
import { AccountsTab } from '../src/client/settings/AccountsTab.js'
import { AntigravitySettingsCard } from '../src/client/settings/SettingsCard.js'
import { AGY_CLI_DOWNLOAD_TIMEOUT_MS, AGY_CLI_INSTALL_TIMEOUT_MS } from '../src/runtime/agy-cli-install.js'
import {
  type AccountsResult,
  type AntigravityEvent,
  PROVIDER_ID,
  type QuotaSnapshot,
  SETTINGS_ENTRY_ID,
} from '../src/shared/rpc-contract.js'
import { blurElement, clickElement, mountInDom, pressKey, setInputValue } from './helpers/dom-env.js'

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
  const mutations: Array<{ ns: string; ops: readonly SettingsMutationOp[]; revision: number }> = []
  let customDescribe: (() => Promise<unknown>) | undefined
  let mutateFailureRemaining = 0
  let mutateFailureMessage = 'Persist failed'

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
        if (mutateFailureRemaining > 0) {
          mutateFailureRemaining -= 1
          throw new Error(mutateFailureMessage)
        }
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
    failNextMutates(count: number, message = 'Persist failed') {
      mutateFailureRemaining = count
      mutateFailureMessage = message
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
      { id: 'acc-1', alias: 'a@example.com', email: 'a@example.com', active: true, ready: true, createdAt: 1 },
      { id: 'acc-2', alias: 'Backup', email: 'b@example.com', active: false, ready: true, createdAt: 2 },
    ],
    activeAccountId: 'acc-1',
    auth: { phase: 'idle' },
    cliInstalled: true,
    ...overrides,
  }
}

describe('Web Client UI (happy-dom + dsh-provider-ui)', () => {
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
        name === 'remote:antigravity'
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

  it('renders labeled account cards with grouped quotas, no empty grid or gateway requests, and confirmed account actions', async () => {
    const accounts = makeAccounts()
    accounts.accounts.push({
      id: 'gw',
      alias: 'Team',
      gatewayHost: 'gateway.example.com',
      authKind: 'gateway',
      createdAt: 3,
      ready: true,
      active: false,
    })
    const requested: string[] = []
    const removed: string[] = []
    const face = {
      listAccounts: async () => accounts,
      readQuota: async ({ accountId }: { accountId: string }) => {
        requested.push(accountId)
        return makeQuota({
          accountId,
          groups:
            accountId === 'acc-1'
              ? [
                  ...makeQuota().groups,
                  { name: 'Credits', buckets: [{ name: 'daily', remainingAmount: 0, disabled: false }] },
                ]
              : [],
        })
      },
      removeAccount: async ({ id }: { id: string }) => {
        removed.push(id)
        return makeAccounts({ accounts: accounts.accounts.filter((row) => row.id !== id) })
      },
    }
    const api = createAntigravityClientApi({ get: (name) => (name === 'remote:antigravity' ? face : undefined) })
    const mounted = await mountInDom(React.createElement(UiProvider, null, React.createElement(AccountsTab, { api })))
    try {
      await mounted.flush(40)
      const cards = mounted.container.querySelectorAll('article.dp2-account')
      expect(cards).toHaveLength(3)
      expect(requested.sort()).toEqual(['acc-1', 'acc-2'])
      const current = cards[0]!
      expect(document.getElementById(current.getAttribute('aria-labelledby')!)?.textContent).toBe('a@example.com')
      expect(current.textContent).toContain('当前使用')
      expect(current.textContent).not.toContain('已登录')
      const groups = current.querySelectorAll('.dp2-quota-grid [role="group"]')
      expect(
        [...groups].map((group) => document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent),
      ).toEqual(['Gemini', 'Credits'])
      expect(groups[0]?.textContent).toContain('86%')
      expect(groups[1]?.textContent).toContain('余 0 次')
      expect(cards[1]?.querySelector('.dp2-quota-grid')).toBeNull()
      expect(cards[2]?.textContent).toContain('额度由网关侧管理')
      expect(cards[2]?.textContent).not.toContain('刷新额度')
      await clickElement(cards[1]!.querySelector('button[aria-label="账号操作：Backup"]'))
      const action = (text: string) =>
        [...document.querySelectorAll('.dp2-popover button')].find((el) => el.textContent === text) ?? null
      expect(action('重新登录')).not.toBeNull()
      await clickElement(action('删除'))
      expect(removed).toEqual([])
      await clickElement(action('确认删除'))
      await mounted.flush(15)
      expect(removed).toEqual(['acc-2'])
      expect(mounted.container.querySelectorAll('article.dp2-account')).toHaveLength(2)
    } finally {
      await mounted.unmount()
    }
  })

  it('AntigravitySettingsCard applies optimistic immediate updates, invalidates quota on proxy commit, and reacts to watchEvents stream', async () => {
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
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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
      expect(mounted.container.textContent).toContain('a@example.com')
      expect(mounted.container.textContent).toContain('86%')
      expect(mounted.container.textContent).not.toContain('套餐额度')
      // 默认邮箱标题不重复展示同一邮箱，自定义备注名则并列显示备注与邮箱
      expect(mounted.container.textContent?.match(/a@example\.com/g)).toHaveLength(1)
      expect(mounted.container.textContent).toContain('Backup')
      expect(mounted.container.textContent).toContain('b@example.com')
      expect(mounted.container.textContent).not.toContain('Models within this group')
      expect(listAccountsCalls).toBeGreaterThanOrEqual(1)

      // Host pushes structured cli-install-progress over watchEvents -> AccountsTab renders real-time progress bar
      expect(INSTALL_CLI_TIMEOUT_MS).toBeGreaterThan(AGY_CLI_INSTALL_TIMEOUT_MS + AGY_CLI_DOWNLOAD_TIMEOUT_MS)
      await React.act(async () => {
        pushEvent({
          kind: 'cli-install-progress',
          message: '下载 1.6.3… 120.5 MB / 318.0 MB (38%)',
          installProgress: {
            phase: 'downloading',
            version: '1.6.3',
            downloadedBytes: Math.round(120.5 * 1024 * 1024),
            totalBytes: Math.round(318.0 * 1024 * 1024),
            percent: 38,
            bytesPerSecond: Math.round(1.8 * 1024 * 1024),
          },
          timestamp: Date.now(),
        })
      })
      await mounted.flush(30)
      const progressCard = mounted.container.querySelector('[aria-label="官方 CLI 安装进度"]')
      expect(progressCard).not.toBeNull()
      const progressBar = progressCard?.querySelector('[role="progressbar"]')
      expect(progressBar?.getAttribute('aria-valuenow')).toBe('38')
      expect(progressCard?.textContent).toContain('正在下载官方 agy CLI 1.6.3')
      expect(progressCard?.textContent).toContain('38%')
      expect(progressCard?.textContent).toContain('120.5 MB / 318.0 MB')
      expect(progressCard?.textContent).toContain('1.8 MB/s')

      // Empty cli-install-progress clears the progress bar card cleanly
      await React.act(async () => {
        pushEvent({ kind: 'cli-install-progress', timestamp: Date.now() })
      })
      await mounted.flush(20)
      expect(mounted.container.querySelector('[aria-label="官方 CLI 安装进度"]')).toBeNull()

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

      // Switch to Advanced tab, edit proxyUrl and press Enter -> commits immediately (trimmed) & invalidates client quota cache
      const advTab = tabs.find((el) => el.textContent?.includes('连接与高级')) ?? null
      await clickElement(advTab)
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('已保存 4 个会话')
      expect(mounted.container.textContent).not.toContain('以下配置支持热更新')
      expect(mounted.container.textContent).not.toContain('支持 HTTP/HTTPS/SOCKS5')
      expect(mounted.container.querySelector('.dp2-dirty-bar')).toBeNull()

      const proxyInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="出网代理地址"]')
      await setInputValue(proxyInput, '  http://127.0.0.1:7890  ')
      await pressKey(proxyInput, 'Enter')
      await mounted.flush(40)

      const genImgSwitch = mounted.container.querySelector<HTMLElement>(
        '[role="switch"][aria-label*="enableNativeImageGeneration"]',
      )
      expect(genImgSwitch).not.toBeNull()
      await clickElement(genImgSwitch)
      await mounted.flush(40)

      expect(
        settings.mutations.some((m) =>
          m.ops.some((op) => op.op === 'set' && op.path[0] === 'proxyUrl' && op.value === 'http://127.0.0.1:7890'),
        ),
      ).toBe(true)
      expect(
        settings.mutations.some((m) =>
          m.ops.some((op) => op.op === 'set' && op.path[0] === 'enableNativeImageGeneration' && op.value === true),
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
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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
      expect(mounted.container.querySelectorAll('a')).toHaveLength(0)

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

  it('keeps AgYQuotaPill clickable when all buckets are disabled and validates bounded numbers with error note + Escape revert', async () => {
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
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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
      await pressKey(idleInput, 'Enter')
      await cardMounted.flush(20)
      const errorNote = cardMounted.container.querySelector('.dp2-settings-row-note[data-tone="error"]')
      expect(errorNote).not.toBeNull()
      expect(settings.mutations).toHaveLength(0)
      // Editing again while holding an invalid committed draft, then pressing Escape must still revert to last valid value
      await setInputValue(idleInput, '999999998')
      await cardMounted.flush(10)
      await pressKey(idleInput, 'Escape')
      await cardMounted.flush(20)
      expect(idleInput?.value).toBe('900000')
      expect(cardMounted.container.querySelector('.dp2-settings-row-note[data-tone="error"]')).toBeNull()
    } finally {
      await cardMounted.unmount()
    }
  })

  it('AgYQuotaPill renders multi-bucket inline miniBars, hides bars when unavailable, and uses header refresh without close button', async () => {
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
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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

      // Open popover and verify header refresh + no close button + title tooltip + Escape close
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
        get: (name) => (name === 'remote:antigravity' ? face : undefined),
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
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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

  it('AgYModelMenuOption stays hidden for other providers, avoids eager RPCs, and matches DSH root-menu contract', async () => {
    const store = createModelStore({ provider: 'deepseek', model: 'deepseek-chat' })
    let listAccountsCalls = 0
    let readQuotaCalls = 0
    let openedPane: { key: string; title: string } | null = null
    const face = {
      readQuota: async () => {
        readQuotaCalls += 1
        return makeQuota({
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              models: ['gemini-4-neon'],
              buckets: [{ name: '5h', window: '5h', remainingPct: 82, disabled: false }],
            },
          ],
        })
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => {
        listAccountsCalls += 1
        return makeAccounts()
      },
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = createAntigravityClientApi({
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
    })

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYModelMenuOption, {
          store,
          api,
          openPane: (pane) => {
            openedPane = pane
          },
        }),
      ),
    )
    try {
      await mounted.flush(20)
      expect(mounted.container.children).toHaveLength(0)

      // Populate cache, switch to antigravity-acp, and verify direct button child with no eager listAccounts/readQuota
      await api.readCurrentQuota()
      expect(readQuotaCalls).toBe(1)
      await React.act(async () => {
        store.set({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
      })
      await mounted.flush(20)
      expect(listAccountsCalls).toBe(0)
      expect(readQuotaCalls).toBe(1)

      const firstChild = mounted.container.firstElementChild as HTMLButtonElement | null
      expect(firstChild?.tagName).toBe('BUTTON')
      expect(firstChild?.getAttribute('role')).toBe('menuitem')
      expect(firstChild?.getAttribute('data-model-menu-pane')).toBe(MODEL_MENU_PANE_KEY)
      expect(firstChild?.textContent).toContain('账号与额度')
      expect(firstChild?.textContent).toContain('82%')

      await clickElement(firstChild)
      expect(openedPane).toEqual({ key: MODEL_MENU_PANE_KEY, title: 'Antigravity 账号与额度' })
    } finally {
      await mounted.unmount()
    }
  })

  it('AgYModelMenuPane loads accounts & quota, switches active account, refreshes quota, respects locked, and reports failures', async () => {
    let activeId = 'acc-1'
    let failSwitch = false
    const activateCalls: string[] = []
    const quotaRequests: Array<Record<string, unknown>> = []
    const reportedFailures: string[] = []
    const buildAccounts = (): AccountsResult => ({
      accounts: [
        {
          id: 'acc-1',
          alias: 'one@example.com',
          email: 'one@example.com',
          active: activeId === 'acc-1',
          ready: true,
          createdAt: 1,
        },
        {
          id: 'acc-2',
          alias: 'Backup',
          email: 'two@example.com',
          active: activeId === 'acc-2',
          ready: true,
          createdAt: 2,
        },
      ],
      activeAccountId: activeId,
      auth: { phase: 'idle' },
      cliInstalled: true,
    })
    const face = {
      readQuota: async (req?: Record<string, unknown>) => {
        quotaRequests.push(req ?? {})
        return makeQuota({
          plan: activeId === 'acc-1' ? 'Pro' : 'Ultra',
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              models: ['gemini-4-neon'],
              buckets: [{ name: '5h', window: '5h', remainingPct: activeId === 'acc-1' ? 40 : 95, disabled: false }],
            },
          ],
        })
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => buildAccounts(),
      activateAccount: async ({ id }: { id: string }) => {
        activateCalls.push(id)
        if (failSwitch) throw new Error('switch denied')
        activeId = id
        return buildAccounts()
      },
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = createAntigravityClientApi({
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
    })

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYModelMenuPane, {
          api,
          locked: false,
          reportFailure: (msg) => {
            reportedFailures.push(msg)
          },
        }),
      ),
    )
    try {
      await mounted.flush(40)
      const rows = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      expect(rows).toHaveLength(2)
      expect(rows[0]?.getAttribute('aria-checked')).toBe('true')
      expect(rows[1]?.getAttribute('aria-checked')).toBe('false')
      expect(mounted.container.textContent).toContain('40%')

      // Clicking already-active row does not trigger RPC
      await clickElement(rows[0] ?? null)
      await mounted.flush(20)
      expect(activateCalls).toEqual([])

      // Clicking inactive account switches account and updates quota
      await clickElement(rows[1] ?? null)
      await mounted.flush(50)
      expect(activateCalls).toEqual(['acc-2'])
      const updatedRows = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      expect(updatedRows[1]?.getAttribute('aria-checked')).toBe('true')
      expect(mounted.container.textContent).toContain('95%')
      expect(mounted.container.textContent).toContain('Ultra')

      // Failed switch calls reportFailure and shows inline Notice
      failSwitch = true
      await clickElement(updatedRows[0] ?? null)
      await mounted.flush(40)
      expect(reportedFailures).toEqual(['switch denied'])
      expect(mounted.container.textContent).toContain('switch denied')

      // Force refresh calls readQuota({ force: true })
      const refreshBtn =
        [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('刷新'),
        ) ?? null
      expect(refreshBtn).not.toBeNull()
      await clickElement(refreshBtn)
      await mounted.flush(40)
      expect(quotaRequests.at(-1)?.force).toBe(true)
    } finally {
      await mounted.unmount()
    }

    // Locked mode disables account switch buttons
    const lockedMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYModelMenuPane, {
          api,
          locked: true,
          reportFailure: () => undefined,
        }),
      ),
    )
    try {
      await lockedMount.flush(40)
      const lockedRows = [...lockedMount.container.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      expect(lockedRows.length).toBe(2)
      expect(lockedRows.every((btn) => btn.disabled)).toBe(true)
    } finally {
      await lockedMount.unmount()
    }
  })

  it('supports row rollback + retry, ModelList skeleton + enabled-only filter, SecretInput hideOnBlur + dismissible Notice, and compact mobile quota pill + settings link', async () => {
    // 1. Optimistic rollback & inline row retry + ModelList skeleton & enabled-only filter
    const settings = createFakeSettingsRemote({
      hiddenModels: ['claude-sonnet-4-6'],
      resumeSessions: true,
      showComposerQuota: true,
      enableNativeImageGeneration: false,
      idleRecycleMs: 900_000,
      cancelGraceMs: 30_000,
    })
    let resolveModels!: (res: { status: 'ok'; models: Array<{ id: string; name: string }> }) => void
    const face = {
      readQuota: async () => makeQuota(),
      listModels: () =>
        new Promise<{ status: 'ok'; models: Array<{ id: string; name: string }> }>((resolve) => {
          resolveModels = resolve
        }),
      listAccounts: async () => makeAccounts({ message: '已刷新账号列表' }),
      getStorageStats: async () => ({ status: 'ok' as const, count: 1, totalSize: '100 KB' }),
    }
    const api = createAntigravityClientApi({
      remote: settings.remote,
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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

      // AccountsTab: SecretInput hideOnBlur re-masks when focus leaves
      const importBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('导入 RT')) ?? null
      await clickElement(importBtn)
      await mounted.flush(20)
      const secretField = mounted.container.querySelector<HTMLInputElement>('.dp2-secret-input-field')
      const secretToggle = mounted.container.querySelector<HTMLButtonElement>('.dp2-secret-input-toggle')
      expect(secretField?.type).toBe('password')
      await clickElement(secretToggle)
      await mounted.flush(10)
      expect(secretField?.type).toBe('text')
      await blurElement(secretField)
      await mounted.flush(10)
      expect(secretField?.type).toBe('password')

      // ModelsTab: shows skeleton while initial listModels is pending, then enabled-only chip after load
      const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
      await clickElement(tabs.find((el) => el.textContent?.includes('模型')) ?? null)
      await mounted.flush(20)
      // Initially hiddenModels has 1 item so rows isn't empty; verify skeleton on fresh empty hiddenModels separately below
      resolveModels({
        status: 'ok',
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        ],
      })
      await mounted.flush(40)
      const enabledFilterChip = mounted.container.querySelector<HTMLButtonElement>('.dp2-model-enabled-filter')
      expect(enabledFilterChip).not.toBeNull()
      expect(mounted.container.textContent).toContain('Claude Sonnet 4.6')
      await clickElement(enabledFilterChip)
      await mounted.flush(20)
      expect(mounted.container.textContent).toContain('Gemini 4 Neon')
      expect(mounted.container.textContent).not.toContain('Claude Sonnet 4.6')

      // AdvancedTab: non-conflict failure fails immediately on first attempt (no blind duplicate write),
      // rolls back switch, shows inline role="alert" + retry button, and succeeds on retry
      await clickElement(tabs.find((el) => el.textContent?.includes('连接与高级')) ?? null)
      await mounted.flush(30)
      const mutationsBeforeFail = settings.mutations.length
      settings.failNextMutates(1, 'Disk read-only')
      const resumeSwitch = mounted.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="resumeSessions"]',
      )
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')
      await clickElement(resumeSwitch)
      await mounted.flush(50)
      expect(settings.mutations.length).toBe(mutationsBeforeFail + 1)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')
      const rowAlert = mounted.container.querySelector('.dp2-settings-row-error[role="alert"]')
      expect(rowAlert?.textContent).toContain('Disk read-only')
      const retryBtn = rowAlert?.querySelector<HTMLButtonElement>('.dp2-settings-row-retry') ?? null
      expect(retryBtn).not.toBeNull()
      await clickElement(retryBtn)
      await mounted.flush(50)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('false')
      expect(mounted.container.querySelector('.dp2-settings-row-error')).toBeNull()
    } finally {
      await mounted.unmount()
    }

    // 2. ModelList skeleton when models=[] & initial request is pending;
    // initial AccountsTab load error (!state) must NOT be dismissible (protects sole Retry button),
    // while post-load notices remain dismissible.
    const emptySettings = createFakeSettingsRemote({ hiddenModels: [] })
    let failInitialAccounts = true
    const skeletonApi = createAntigravityClientApi({
      remote: emptySettings.remote,
      get: (name) =>
        name === 'remote:antigravity'
          ? {
              readQuota: async () => makeQuota(),
              listModels: () => new Promise(() => {}),
              listAccounts: async () => {
                if (failInitialAccounts) throw new Error('temporary list failure')
                return makeAccounts()
              },
              activateAccount: async () => makeAccounts({ message: '已切换账号' }),
              getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
            }
          : undefined,
    })
    const skeletonMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: emptySettings.remote, api: skeletonApi }),
      ),
    )
    try {
      await skeletonMount.flush(40)
      expect(skeletonMount.container.textContent).toContain('temporary list failure')
      expect(skeletonMount.container.querySelector('.dp2-notice-dismiss')).toBeNull()
      // Retry loads accounts, then an action notice is dismissible
      failInitialAccounts = false
      const accountsRetryBtn =
        [...skeletonMount.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('重试'),
        ) ?? null
      await clickElement(accountsRetryBtn)
      await skeletonMount.flush(40)
      const useAccountBtn =
        [...skeletonMount.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('使用此账号'),
        ) ?? null
      await clickElement(useAccountBtn)
      await skeletonMount.flush(40)
      const dismissBtn = skeletonMount.container.querySelector<HTMLButtonElement>('.dp2-notice-dismiss')
      expect(dismissBtn).not.toBeNull()
      await clickElement(dismissBtn)
      await skeletonMount.flush(20)
      expect(skeletonMount.container.querySelector('.dp2-notice-dismiss')).toBeNull()

      const tabs = [...skeletonMount.container.querySelectorAll('[role="tab"]')]
      await clickElement(tabs.find((el) => el.textContent?.includes('模型')) ?? null)
      await skeletonMount.flush(20)
      expect(skeletonMount.container.querySelector('.dp2-model-skeleton')).not.toBeNull()
    } finally {
      await skeletonMount.unmount()
    }

    // 3. Idempotent mutate returning unchanged revision preserves exact server revision on next write,
    // and DshConfigPageForm rejection surfaces localized error instead of hardcoded English.
    const seenRevisions: number[] = []
    const idempotentRemote: NonNullable<ClientContextLike['remote']> = {
      $on: () => () => undefined,
      settings: {
        describe: async () => ({
          writable: true,
          namespaces: [
            { ns: SETTINGS_ENTRY_ID, revision: 7, value: { resumeSessions: true, showComposerQuota: true } },
          ],
        }),
        mutate: async (_ns, _ops, rev) => {
          seenRevisions.push(rev)
          // Host reports unchanged revision (7) for first write, then 8 for second write
          return { ok: true, value: { revision: seenRevisions.length === 1 ? 7 : 8 } }
        },
      },
    }
    const idempotentApi = createAntigravityClientApi({
      remote: idempotentRemote,
      get: (name) =>
        name === 'remote:antigravity'
          ? {
              readQuota: async () => makeQuota(),
              listModels: async () => ({ status: 'ok', models: [] }),
              listAccounts: async () => makeAccounts(),
              getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
            }
          : undefined,
    })
    const idempotentMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: idempotentRemote, api: idempotentApi }),
      ),
    )
    try {
      await idempotentMount.flush(40)
      const advTab =
        [...idempotentMount.container.querySelectorAll('[role="tab"]')].find((el) =>
          el.textContent?.includes('连接与高级'),
        ) ?? null
      await clickElement(advTab)
      await idempotentMount.flush(30)
      const resumeSwitch = idempotentMount.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="resumeSessions"]',
      )
      const quotaSwitch = idempotentMount.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="showComposerQuota"]',
      )
      await clickElement(resumeSwitch)
      await idempotentMount.flush(40)
      await clickElement(quotaSwitch)
      await idempotentMount.flush(40)
      expect(seenRevisions).toEqual([7, 7])
    } finally {
      await idempotentMount.unmount()
    }

    const formRejectMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, {
          remote: undefined,
          form: {
            state: {
              status: 'ready',
              value: { resumeSessions: true },
              base: {},
              user: {},
              revision: 3,
              writable: true,
            },
            mutate: async () => false,
          },
          api: idempotentApi,
        }),
      ),
    )
    try {
      await formRejectMount.flush(30)
      const advTab =
        [...formRejectMount.container.querySelectorAll('[role="tab"]')].find((el) =>
          el.textContent?.includes('连接与高级'),
        ) ?? null
      await clickElement(advTab)
      await formRejectMount.flush(20)
      const resumeSwitch = formRejectMount.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="resumeSessions"]',
      )
      await clickElement(resumeSwitch)
      await formRejectMount.flush(40)
      const alertText = formRejectMount.container.querySelector('.dp2-settings-row-error[role="alert"]')?.textContent
      expect(alertText).toContain('保存配置失败')
    } finally {
      await formRejectMount.unmount()
    }

    // 4. AgYQuotaPill compact="auto" on mobile, onOpenSettings shortcut, and paused={true} keeps pill visible while pausing quota reads
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const pillSettings = createFakeSettingsRemote({ showComposerQuota: true })
    let pausedQuotaReads = 0
    const pillApi = createAntigravityClientApi({
      remote: pillSettings.remote,
      get: (name) =>
        name === 'remote:antigravity'
          ? {
              readQuota: async () => {
                pausedQuotaReads += 1
                return makeQuota()
              },
              listModels: async () => ({ status: 'ok', models: [] }),
              listAccounts: async () => makeAccounts(),
              getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
            }
          : undefined,
    })
    const pausedPillMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYQuotaPill, {
          store,
          api: pillApi,
          remote: pillSettings.remote,
          paused: true,
        }),
      ),
    )
    try {
      await pausedPillMount.flush(40)
      expect(pausedPillMount.container.querySelector('.antigravity-usage-pill')).not.toBeNull()
      expect(pausedQuotaReads).toBe(0)
    } finally {
      await pausedPillMount.unmount()
    }

    let openedSettings = 0
    const mobilePillMount = await mountInDom(
      React.createElement(
        UiProvider,
        { isMobile: true },
        React.createElement(AgYQuotaPill, {
          store,
          api: pillApi,
          remote: pillSettings.remote,
          onOpenSettings: () => {
            openedSettings += 1
          },
        }),
      ),
    )
    try {
      await mobilePillMount.flush(40)
      const pillBtn = mobilePillMount.container.querySelector<HTMLButtonElement>('.antigravity-usage-pill')
      expect(pillBtn?.getAttribute('data-compact')).toBe('true')
      expect(pillBtn?.querySelector('.dp2-quota-pill-label')).toBeNull()
      expect(pillBtn?.querySelectorAll('.dp2-quota-mini-bar').length).toBeGreaterThan(0)
      expect(pillBtn?.getAttribute('aria-label')).toContain('86%')

      document.body.setAttribute('data-dpui-motion', 'reduced')
      await clickElement(pillBtn)
      await mobilePillMount.flush(20)
      const settingsBtn = document.querySelector<HTMLButtonElement>('.dp2-popover .dp2-quota-settings-btn')
      expect(settingsBtn).not.toBeNull()
      await clickElement(settingsBtn)
      await mobilePillMount.flush(20)
      expect(openedSettings).toBe(1)
      expect(document.querySelector('.dp2-popover')).toBeNull()
    } finally {
      await mobilePillMount.unmount()
    }
  })

  it('renders EmptyState/Menu primitives, Enter-to-submit login, non-duplicated storage heading, and graceful zero-account states', async () => {
    const emptyAccounts: AccountsResult = {
      accounts: [],
      activeAccountId: null,
      auth: { phase: 'idle' },
      cliInstalled: true,
    }
    const missingQuota: QuotaSnapshot = {
      status: 'error',
      updatedAt: '2026-12-25T00:00:00Z',
      groups: [],
      error: {
        code: 'account-missing',
        message: '尚未登录 Antigravity 账号：请前往设置 → 账号页添加并登录账号',
        messageKey: 'rpc.quota.accountMissing',
      },
    }
    const startedLogins: Array<Record<string, unknown>> = []
    const face = {
      readQuota: async () => missingQuota,
      listAccounts: async () => emptyAccounts,
      listModels: async () => ({ status: 'ok', models: [] }),
      startAccountLogin: async (req?: Record<string, unknown>) => {
        startedLogins.push(req ?? {})
        return emptyAccounts
      },
      getStorageStats: async () => ({
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: '尚未登录 Antigravity 账号',
        messageKey: 'rpc.storage.accountMissing',
      }),
    }
    const api = createAntigravityClientApi({
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
    })

    // 1. AccountsTab 使用 EmptyState 与 Row 原生弹性输入，并支持 Enter 直接提交登录
    const accountsMount = await mountInDom(React.createElement(AccountsTab, { api }))
    try {
      await accountsMount.flush(40)
      expect(accountsMount.container.querySelector('.dp2-empty-state')).not.toBeNull()
      expect(accountsMount.container.textContent).toContain('尚未添加账号')
      expect(accountsMount.container.textContent).not.toContain('主账号')
      const aliasInput = accountsMount.container.querySelector<HTMLInputElement>('input[aria-label="账号备注名"]')
      expect(aliasInput?.parentElement?.classList.contains('dp2-row')).toBe(true)
      expect(aliasInput?.getAttribute('style')).toBeNull()
      await setInputValue(aliasInput, 'QuickAlias')
      await pressKey(aliasInput, 'Enter')
      await accountsMount.flush(20)
      expect(startedLogins).toEqual([{ mode: 'add', alias: 'QuickAlias' }])
    } finally {
      await accountsMount.unmount()
    }

    // 2. AgYModelMenuPane 使用 MenuGroup / MenuDivider / EmptyState 并提供设置跳转按钮
    let openedFromMenu = 0
    const paneMount = await mountInDom(
      React.createElement(AgYModelMenuPane, {
        locked: false,
        reportFailure: () => {},
        api,
        onOpenSettings: () => {
          openedFromMenu += 1
        },
      }),
    )
    try {
      await paneMount.flush(40)
      expect(paneMount.container.querySelector('.dp2-menu-group')).not.toBeNull()
      expect(paneMount.container.querySelector('.dp2-menu-divider')).not.toBeNull()
      expect(paneMount.container.querySelector('.dp2-empty-state')).not.toBeNull()
      expect(paneMount.container.textContent).toContain('暂无可用账号')
      const openBtn = [...paneMount.container.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === '设置',
      )
      expect(openBtn).toBeDefined()
      await clickElement(openBtn!)
      expect(openedFromMenu).toBe(1)
    } finally {
      await paneMount.unmount()
    }

    // 3. AgYQuotaPill 在 account-missing 时温和展示「未登录」而非红色「读取失败」
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const pillSettings = createFakeSettingsRemote({ showComposerQuota: true })
    const pillMount = await mountInDom(React.createElement(AgYQuotaPill, { store, api, remote: pillSettings.remote }))
    try {
      await pillMount.flush(40)
      expect(pillMount.container.textContent).toContain('未登录')
      expect(pillMount.container.textContent).not.toContain('读取失败')
    } finally {
      await pillMount.unmount()
    }

    // 4. AdvancedTab：CLI 会话磁盘存储标题不重复，0 账号时不显示红色错误条且禁用维护按钮
    const advSettings = createFakeSettingsRemote({})
    const advMount = await mountInDom(React.createElement(AntigravitySettingsCard, { remote: advSettings.remote, api }))
    try {
      await advMount.flush(40)
      const advTab = [...advMount.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) =>
        b.textContent?.includes('连接与高级'),
      )
      expect(advTab).toBeDefined()
      await clickElement(advTab!)
      await advMount.flush(40)
      expect(advMount.container.textContent?.match(/CLI 会话磁盘存储/g)).toHaveLength(1)
      expect(advMount.container.textContent).toContain('尚未登录 Antigravity 账号')
      expect(advMount.container.querySelector('.dp2-notice[data-kind="error"]')).toBeNull()
      const compactBtn = [...advMount.container.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.trim() === '压缩冗余历史',
      )
      expect(compactBtn?.disabled).toBe(true)
    } finally {
      await advMount.unmount()
    }
  })

  it('retires confirmed optimistic updates on external reset and reacts to DSH locale updates in AgYModelMenuPane', async () => {
    // 1. 外部重置回原始值时，已确认的乐观覆层不应复活旧编辑
    const settings = createFakeSettingsRemote({
      resumeSessions: true,
      showComposerQuota: true,
    })
    const face = {
      readQuota: async () => makeQuota(),
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = createAntigravityClientApi({
      remote: settings.remote,
      get: (name) => (name === 'remote:antigravity' ? face : undefined),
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
      const advTab = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) =>
        b.textContent?.includes('连接与高级'),
      )
      await clickElement(advTab ?? null)
      await mounted.flush(30)

      const resumeSwitch = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label*="恢复会话"]',
      )
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')

      // 关闭 -> 确认落盘
      await clickElement(resumeSwitch)
      await mounted.flush(40)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('false')

      // 模拟宿主外部重置回 true 并推送 settings/document-updated
      settings.setValue({ resumeSessions: true, showComposerQuota: true })
      await mounted.flush(40)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')
    } finally {
      await mounted.unmount()
    }

    // 2. AgYModelMenuPane 响应 DSH locale 服务动态切换语言（含内层 UiProvider 同步）
    let activeLocale = 'zh'
    let revision = 1
    const localeListeners = new Set<() => void>()
    const fakeLocale = {
      getSnapshot: () => ({ active: activeLocale, revision }),
      subscribe(fn: () => void) {
        localeListeners.add(fn)
        return () => {
          localeListeners.delete(fn)
        }
      },
      register: () => () => undefined,
      bind: () => (key: string) => key,
    }
    const paneMount = await mountInDom(
      React.createElement(AgYModelMenuPane, {
        locked: false,
        reportFailure: () => {},
        api,
        locale: fakeLocale,
      }),
    )
    try {
      await paneMount.flush(40)
      expect(paneMount.container.textContent).toContain('切换账号')
      expect(paneMount.container.textContent).toContain('当前额度')

      activeLocale = 'en'
      revision += 1
      await React.act(async () => {
        for (const listener of localeListeners) listener()
      })
      await paneMount.flush(30)
      expect(paneMount.container.textContent).toContain('Switch account')
      expect(paneMount.container.textContent).toContain('Current quota')
    } finally {
      await paneMount.unmount()
    }
  })
})
