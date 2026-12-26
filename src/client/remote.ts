/**
 * Web Client 侧 `remote:antigravity` 挂载、一元 RPC 调用与 `watchEvents` 实时事件流封装。
 *
 * 复用 `src/shared/rpc-contract.ts` 的唯一契约；绝不把 `remote:antigravity` 写进插件 `inject`。
 */
import { isRecord } from '../shared/guards.js'
import {
  type AccountsResult,
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  type AntigravityEvent,
  type AntigravityRawRemoteFace,
  type ImportGatewayConfigRequest,
  type ImportRefreshTokenRequest,
  type InstallCliResult,
  type ModelsResult,
  PACKAGE_NAME,
  parseAntigravityEvent,
  type QuotaSnapshot,
  REMOTE_SERVICE_NAME,
  type ReadQuotaRequest,
  type StartLoginRequest,
  type StorageMaintenanceAction,
  type StorageStatsResult,
} from '../shared/rpc-contract.js'

export interface RemoteEnvelope<T> {
  ok: boolean
  value?: T
  error?: { message?: string }
}

export function unwrapEnvelope<T>(result: T | RemoteEnvelope<T>): T {
  if (isRecord(result) && typeof result.ok === 'boolean') {
    const env = result as unknown as RemoteEnvelope<T>
    if (env.ok) return env.value as T
    throw new Error(env.error?.message || 'Unknown error')
  }
  return result as T
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.resolve(promise),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export type SettingsMutationOp =
  | { readonly op: 'set'; readonly path: string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: string[] }

export interface ClientContextLike {
  get?(name: string): unknown
  remote?: {
    $mount?(spec: {
      package: string
      descriptors: unknown[]
    }): Promise<() => void | Promise<void>> | (() => void | Promise<void>)
    $on?(event: string, listener: (ns?: string) => void): () => void
    settings?: {
      describe(): Promise<unknown>
      mutate(entryId: string, ops: readonly SettingsMutationOp[], revision: number): Promise<unknown>
    }
  }
}

export interface AntigravityClientApi {
  readCurrentQuota(req?: Omit<ReadQuotaRequest, 'accountId'>): Promise<QuotaSnapshot>
  readAccountQuota(accountId: string, force?: boolean): Promise<QuotaSnapshot>
  getCachedCurrentQuota(): QuotaSnapshot | null
  getCachedAccountQuota(accountId: string): QuotaSnapshot | null
  subscribeCurrentQuota(listener: (snapshot: QuotaSnapshot) => void): () => void
  subscribeAccountQuota(accountId: string, listener: (snapshot: QuotaSnapshot) => void): () => void
  notifyAccountChanged(options?: { invalidate?: boolean }): void
  subscribeAccountChanged(listener: () => void): () => void
  subscribeHostEvents(listener: (event: AntigravityEvent) => void): () => void
  /** 启动 Host `watchEvents` 流订阅（自动重连，Host/mock 未提供流时优雅静默降级）。 */
  startEventStream(): () => void
  /** 当前 `watchEvents` 实时事件流是否处于已连接状态。 */
  isEventStreamConnected?(): boolean
  /** 订阅 `watchEvents` 断线重连成功事件（供 UI 在宿主重启恢复后静默重同步 SWR 快照）。 */
  subscribeStreamReconnected?(listener: () => void): () => void
  getComposerQuotaVisible(): boolean | undefined
  setComposerQuotaVisible(visible: boolean): void
  subscribeComposerQuotaVisible(listener: (visible: boolean) => void): () => void

  listModels(force?: boolean): Promise<ModelsResult>
  listAccounts(): Promise<AccountsResult>
  startAccountLogin(req: StartLoginRequest): Promise<AccountsResult>
  importAccountRefreshToken(req: ImportRefreshTokenRequest): Promise<AccountsResult>
  importAccountGateway?(req: ImportGatewayConfigRequest): Promise<AccountsResult>
  syncAccountHostGateway?(id: string): Promise<AccountsResult>
  setAccountAutoSync?(id: string, enabled: boolean): Promise<AccountsResult>
  submitAccountCallback(callbackUrl: string): Promise<AccountsResult>
  cancelAccountLogin(): Promise<AccountsResult>
  activateAccount(id: string): Promise<AccountsResult>
  removeAccount(id: string): Promise<AccountsResult>
  installCli(): Promise<InstallCliResult>
  getStorageStats(): Promise<StorageStatsResult>
  maintainStorage(action: StorageMaintenanceAction): Promise<StorageStatsResult>
}

const FACE_WAIT_MS = 20_000
const FACE_POLL_MS = 80
const CALL_TIMEOUT_MS = 35_000
/**
 * 客户端等待 `installCli` RPC 的总超时上限（16.5 分钟）。
 * 必须严格大于宿主侧 `AGY_CLI_INSTALL_TIMEOUT_MS`（60s manifest）+ `AGY_CLI_DOWNLOAD_TIMEOUT_MS`（15m 下载）
 * 与 Windows Defender 重命名重试余量，避免 333 MB 未压缩 Windows `.exe` 在慢网下被客户端提前误报超时。
 */
export const INSTALL_CLI_TIMEOUT_MS = 16 * 60_000 + 30_000
const STREAM_RECONNECT_MS = 3_000
const TRANSIENT_TRANSPORT_RE = /\bHTTP\s*(?:502|503|504)\b|transport failure|failed to fetch|networkerror|load failed/i
const READ_RETRY_DELAYS_MS = [350, 1_100] as const

/** 判断错误是否属于网关/代理瞬态传输故障（如宿主短暂重启导致的 HTTP 502/503/504）。 */
export function isTransientTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return TRANSIENT_TRANSPORT_RE.test(message)
}

function readRemoteFace(ctx: ClientContextLike): AntigravityRawRemoteFace | undefined {
  // DSH 0.4.0+ 将关联服务键由 `remote.<ns>` 迁移为 `remote:<ns>`，0.3.x 仍使用 `remote.<ns>`。
  // 优先读取规范冒号键并在 0.3.x 上无缝回退点号键；始终走非抛出的 `ctx.get()`，
  // 绝不访问未声明在 `inject` 中的 `ctx.remote[REMOTE_SERVICE_NAME]` 属性。
  const viaGet = (ctx.get?.(`remote:${REMOTE_SERVICE_NAME}`) ?? ctx.get?.(`remote.${REMOTE_SERVICE_NAME}`)) as
    | AntigravityRawRemoteFace
    | undefined
  return viaGet && typeof viaGet.readQuota === 'function' ? viaGet : undefined
}

type SettingsRemoteFace = NonNullable<NonNullable<ClientContextLike['remote']>['settings']>

function readSettingsFace(ctx: ClientContextLike): SettingsRemoteFace | undefined {
  const viaGet = (ctx.get?.('remote:settings') ?? ctx.get?.('remote.settings')) as SettingsRemoteFace | undefined
  if (viaGet && typeof viaGet.describe === 'function' && typeof viaGet.mutate === 'function') return viaGet
  // 仅在无 `ctx.get()` 的单测桩上回退直接属性访问；真实 Cordis 上下文不触碰未声明的 `ctx.remote.settings`。
  if (typeof ctx.get !== 'function') {
    const direct = ctx.remote?.settings
    if (direct && typeof direct.describe === 'function' && typeof direct.mutate === 'function') return direct
  }
  return undefined
}

async function waitForSettingsFace(ctx: ClientContextLike, timeoutMs = FACE_WAIT_MS): Promise<SettingsRemoteFace> {
  const immediate = readSettingsFace(ctx)
  if (immediate) return immediate
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const face = readSettingsFace(ctx)
    if (face) return face
    await new Promise((resolve) => setTimeout(resolve, FACE_POLL_MS))
  }
  throw new Error('remote:settings 未就绪，请确认宿主设置服务已启用')
}

/**
 * 构造跨 DSH 0.3.x（`remote.settings`）与 0.4.x（`remote:settings`）兼容的远程设置代理。
 * 使客户端插件顶层 `inject` 无需硬编码点号或冒号关联键，兼顾 0.3.x 兼容与 0.4.x 去过渡层后的长期稳定。
 */
export function createSettingsRemoteFacade(ctx: ClientContextLike): ClientContextLike['remote'] {
  const rawRemote = ctx.remote
  const hasSettings =
    readSettingsFace(ctx) !== undefined || typeof ctx.get === 'function' || rawRemote?.settings !== undefined
  return {
    ...(typeof rawRemote?.$mount === 'function' ? { $mount: (spec) => rawRemote.$mount!(spec) } : {}),
    ...(typeof rawRemote?.$on === 'function' ? { $on: (event, listener) => rawRemote.$on!(event, listener) } : {}),
    ...(hasSettings
      ? {
          settings: {
            describe: async () => (await waitForSettingsFace(ctx)).describe(),
            mutate: async (entryId, ops, revision) => (await waitForSettingsFace(ctx)).mutate(entryId, ops, revision),
          },
        }
      : {}),
  }
}

async function waitForRemoteFace(ctx: ClientContextLike, timeoutMs = FACE_WAIT_MS): Promise<AntigravityRawRemoteFace> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const face = readRemoteFace(ctx)
    if (face) return face
    await new Promise((resolve) => setTimeout(resolve, FACE_POLL_MS))
  }
  throw new Error('remote:antigravity 未就绪，请确认宿主插件已启用')
}

export async function mountAntigravityRemote(ctx: ClientContextLike): Promise<() => void | Promise<void>> {
  if (typeof ctx.remote?.$mount !== 'function') return () => undefined
  // Call through the traceable remote proxy directly. Extracting the method
  // and using `.call(ctx.remote, ...)` loses Cordis's shadow context, so the
  // gateway reads `typert` from this plugin's context (which does not inject
  // it). See mountContribution in @deepseek-ai/dsh-api-gateway.
  const dispose = await ctx.remote.$mount({
    package: PACKAGE_NAME,
    descriptors: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
  })
  return typeof dispose === 'function' ? dispose : () => undefined
}

export function createAntigravityClientApi(ctx: ClientContextLike): AntigravityClientApi {
  const quotaListeners = new Set<(snapshot: QuotaSnapshot) => void>()
  const accountQuotaListeners = new Map<string, Set<(snapshot: QuotaSnapshot) => void>>()
  const accountListeners = new Set<() => void>()
  const hostEventListeners = new Set<(event: AntigravityEvent) => void>()
  const composerQuotaListeners = new Set<(visible: boolean) => void>()
  const reconnectListeners = new Set<() => void>()

  let composerQuotaVisible: boolean | undefined
  let currentQuotaCache: QuotaSnapshot | null = null
  const accountQuotaCache = new Map<string, QuotaSnapshot>()
  /** `undefined` 表示尚未同步过账号列表；`null` 表示已知当前无账号；`string` 为当前活跃账号 ID。 */
  let activeAccountIdCache: string | null | undefined
  let streamConnected = false
  let accountsEpoch = 0
  let mutationEpoch = 0
  let globalQuotaEpoch = 0
  let currentQuotaEpoch = 0
  const accountQuotaEpochs = new Map<string, number>()
  const inflightCurrent = new Map<string, Promise<QuotaSnapshot>>()
  const inflightAccount = new Map<string, Promise<QuotaSnapshot>>()
  let inflightListAccounts: Promise<AccountsResult> | undefined

  const accountEpochFor = (accountId: string): number => accountQuotaEpochs.get(accountId) ?? 0

  const bumpAccountsEpoch = (): number => {
    accountsEpoch += 1
    inflightListAccounts = undefined
    return accountsEpoch
  }

  const invalidateCurrentQuota = (): void => {
    currentQuotaEpoch += 1
    currentQuotaCache = null
    inflightCurrent.clear()
  }

  const clearInflightForAccount = (accountId: string): void => {
    const prefix = `${accountId}:`
    for (const key of inflightAccount.keys()) {
      if (key.startsWith(prefix)) inflightAccount.delete(key)
    }
  }

  const emitCurrentQuota = (snapshot: QuotaSnapshot): void => {
    currentQuotaCache = snapshot
    for (const listener of quotaListeners) listener(snapshot)
  }

  const notifyCurrentQuota = (snapshot: QuotaSnapshot): void => {
    for (const listener of quotaListeners) listener(snapshot)
  }

  const emitAccountQuota = (accountId: string, snapshot: QuotaSnapshot): void => {
    accountQuotaCache.set(accountId, snapshot)
    const set = accountQuotaListeners.get(accountId)
    if (set) {
      for (const listener of set) listener(snapshot)
    }
  }

  const notifyAccountQuota = (accountId: string, snapshot: QuotaSnapshot): void => {
    const set = accountQuotaListeners.get(accountId)
    if (set) {
      for (const listener of set) listener(snapshot)
    }
  }

  const notifyAccountChanged = (options?: { invalidate?: boolean }): void => {
    bumpAccountsEpoch()
    if (options?.invalidate) {
      globalQuotaEpoch += 1
      currentQuotaEpoch += 1
      currentQuotaCache = null
      accountQuotaCache.clear()
      inflightCurrent.clear()
      inflightAccount.clear()
    }
    for (const listener of accountListeners) listener()
  }

  const observeAccounts = (result: AccountsResult, options?: { forceSwitch?: boolean }): AccountsResult => {
    const prevActive = activeAccountIdCache
    activeAccountIdCache = result.activeAccountId
    const switched =
      options?.forceSwitch === true || (prevActive !== undefined && result.activeAccountId !== prevActive)
    if (switched) {
      currentQuotaEpoch += 1
      inflightCurrent.clear()
      const cachedForNext = result.activeAccountId ? accountQuotaCache.get(result.activeAccountId) : undefined
      if (cachedForNext && cachedForNext.status === 'ok') {
        emitCurrentQuota(cachedForNext)
      } else {
        currentQuotaCache = null
      }
    }
    return result
  }

  const call = async <T>(
    invoke: (face: AntigravityRawRemoteFace) => Promise<unknown> | undefined,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<T> => {
    const face = await waitForRemoteFace(ctx)
    const raw = invoke(face)
    if (!raw) throw new Error('Remote method unavailable')
    return unwrapEnvelope<T>(
      (await withTimeout(raw, timeoutMs, 'Host request timed out; please retry')) as T | RemoteEnvelope<T>,
    )
  }

  /** 幂等读操作专用：遭遇 HTTP 502/503/504 等瞬态传输抖动时短退避自动重试，平滑吸收宿主重启或代理闪断。 */
  const callRead = async <T>(
    invoke: (face: AntigravityRawRemoteFace) => Promise<unknown> | undefined,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<T> => {
    let attempt = 0
    while (true) {
      try {
        return await call<T>(invoke, timeoutMs)
      } catch (error) {
        if (!isTransientTransportError(error) || attempt >= READ_RETRY_DELAYS_MS.length) {
          throw error
        }
        const delay = READ_RETRY_DELAYS_MS[attempt]!
        attempt += 1
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  const handleIncomingHostEvent = (raw: unknown): void => {
    let event: AntigravityEvent
    try {
      event = parseAntigravityEvent(raw)
    } catch {
      return
    }
    if (event.kind === 'quota-invalidated') {
      if (event.accountId) {
        accountQuotaEpochs.set(event.accountId, accountEpochFor(event.accountId) + 1)
        accountQuotaCache.delete(event.accountId)
        clearInflightForAccount(event.accountId)
        if (activeAccountIdCache === event.accountId || activeAccountIdCache === undefined) {
          invalidateCurrentQuota()
        }
      } else {
        notifyAccountChanged({ invalidate: true })
      }
    } else if (event.kind === 'quota-updated' && event.snapshot) {
      const snapshot = event.snapshot
      if (event.accountId) {
        if (snapshot.status === 'ok') emitAccountQuota(event.accountId, snapshot)
        else notifyAccountQuota(event.accountId, snapshot)
        if (activeAccountIdCache === event.accountId || activeAccountIdCache === undefined) {
          if (snapshot.status === 'ok') emitCurrentQuota(snapshot)
          else notifyCurrentQuota(snapshot)
        }
      } else if (snapshot.status === 'ok') {
        emitCurrentQuota(snapshot)
      } else {
        notifyCurrentQuota(snapshot)
      }
    } else if (event.kind === 'accounts-changed') {
      notifyAccountChanged()
    }
    for (const listener of hostEventListeners) {
      try {
        listener(event)
      } catch {
        // 隔离单个 UI 订阅者异常
      }
    }
  }

  const mutateAccounts = (
    invoke: (face: AntigravityRawRemoteFace) => Promise<unknown> | undefined,
    options?: { forceSwitch?: boolean; before?: () => void; after?: () => void },
  ): Promise<AccountsResult> => {
    const startMutationEpoch = ++mutationEpoch
    bumpAccountsEpoch()
    options?.before?.()
    return call<AccountsResult>(invoke).then((res) => {
      options?.after?.()
      if (startMutationEpoch !== mutationEpoch) return res
      bumpAccountsEpoch()
      return observeAccounts(res, options?.forceSwitch ? { forceSwitch: true } : undefined)
    })
  }

  return {
    async readCurrentQuota(req) {
      const force = req?.force === true
      const inflightKey = `${force ? '1' : '0'}:${req?.model ?? ''}`
      const existing = inflightCurrent.get(inflightKey)
      if (existing) return existing
      const activeAtStart = activeAccountIdCache
      const startGlobalEpoch = globalQuotaEpoch
      const startCurrentEpoch = currentQuotaEpoch
      const startAccountEpoch = activeAtStart ? accountEpochFor(activeAtStart) : 0
      const task = (async () => {
        const swrReq: ReadQuotaRequest = { ...req, mode: 'swr' }
        const snapshot = await callRead<QuotaSnapshot>((face) => face.readQuota?.(swrReq))
        const stillCurrent =
          startGlobalEpoch === globalQuotaEpoch &&
          startCurrentEpoch === currentQuotaEpoch &&
          (activeAtStart === undefined || activeAtStart === activeAccountIdCache)
        if (stillCurrent) {
          if (snapshot.accountId) {
            activeAccountIdCache = snapshot.accountId
          } else if (snapshot.status === 'error' && snapshot.error?.code === 'account-missing') {
            activeAccountIdCache = null
            currentQuotaCache = null
          }
        }
        const effectiveAccountId = snapshot.accountId ?? (typeof activeAtStart === 'string' ? activeAtStart : undefined)
        if (snapshot.status === 'ok' && stillCurrent) {
          emitCurrentQuota(snapshot)
          if (
            effectiveAccountId &&
            (activeAtStart === undefined || accountEpochFor(effectiveAccountId) === startAccountEpoch)
          ) {
            emitAccountQuota(effectiveAccountId, snapshot)
          }
        }
        return snapshot
      })().finally(() => {
        if (inflightCurrent.get(inflightKey) === task) inflightCurrent.delete(inflightKey)
      })
      inflightCurrent.set(inflightKey, task)
      return task
    },
    async readAccountQuota(accountId, force = false) {
      const inflightKey = `${accountId}:${force ? '1' : '0'}`
      const existing = inflightAccount.get(inflightKey)
      if (existing) return existing
      const startGlobalEpoch = globalQuotaEpoch
      const startAccountEpoch = accountEpochFor(accountId)
      const task = (async () => {
        const snapshot = await callRead<QuotaSnapshot>((face) => face.readQuota?.({ accountId, force, mode: 'swr' }))
        const stillValid = startGlobalEpoch === globalQuotaEpoch && accountEpochFor(accountId) === startAccountEpoch
        if (snapshot.status === 'ok' && stillValid) {
          emitAccountQuota(accountId, snapshot)
          if (activeAccountIdCache === accountId) emitCurrentQuota(snapshot)
        }
        return snapshot
      })().finally(() => {
        if (inflightAccount.get(inflightKey) === task) inflightAccount.delete(inflightKey)
      })
      inflightAccount.set(inflightKey, task)
      return task
    },
    getCachedCurrentQuota() {
      return currentQuotaCache
    },
    getCachedAccountQuota(accountId) {
      const direct = accountQuotaCache.get(accountId)
      if (direct) return direct
      if (activeAccountIdCache === accountId && currentQuotaCache) return currentQuotaCache
      return null
    },
    subscribeCurrentQuota(listener) {
      quotaListeners.add(listener)
      return () => {
        quotaListeners.delete(listener)
      }
    },
    subscribeAccountQuota(accountId, listener) {
      let set = accountQuotaListeners.get(accountId)
      if (!set) {
        set = new Set()
        accountQuotaListeners.set(accountId, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set && set.size === 0) accountQuotaListeners.delete(accountId)
      }
    },
    notifyAccountChanged,
    subscribeAccountChanged(listener) {
      accountListeners.add(listener)
      return () => {
        accountListeners.delete(listener)
      }
    },
    subscribeHostEvents(listener) {
      hostEventListeners.add(listener)
      return () => {
        hostEventListeners.delete(listener)
      }
    },
    startEventStream() {
      let stopped = false
      let hadDisconnect = false
      let controller: AbortController | undefined
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined

      const run = async (): Promise<void> => {
        while (!stopped) {
          try {
            const face = await waitForRemoteFace(ctx)
            if (stopped || typeof face.watchEvents !== 'function') return
            controller = new AbortController()
            const iterable = await face.watchEvents(controller.signal)
            if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') return
            streamConnected = true
            if (hadDisconnect) {
              hadDisconnect = false
              for (const listener of reconnectListeners) {
                try {
                  listener()
                } catch {
                  // 隔离单个重连监听异常
                }
              }
            }
            for await (const raw of iterable) {
              if (stopped) break
              handleIncomingHostEvent(raw)
            }
          } catch {
            // 流断开或重连退避；前端仍保留按需拉取与低频兜底轮询
          } finally {
            streamConnected = false
          }
          if (stopped) return
          hadDisconnect = true
          await new Promise<void>((resolve) => {
            reconnectTimer = setTimeout(resolve, STREAM_RECONNECT_MS)
          })
        }
      }

      void run()

      return () => {
        stopped = true
        streamConnected = false
        if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
        controller?.abort()
      }
    },
    isEventStreamConnected() {
      return streamConnected
    },
    subscribeStreamReconnected(listener) {
      reconnectListeners.add(listener)
      return () => {
        reconnectListeners.delete(listener)
      }
    },
    getComposerQuotaVisible() {
      return composerQuotaVisible
    },
    setComposerQuotaVisible(visible) {
      if (composerQuotaVisible === visible) return
      composerQuotaVisible = visible
      for (const listener of composerQuotaListeners) listener(visible)
    },
    subscribeComposerQuotaVisible(listener) {
      composerQuotaListeners.add(listener)
      return () => {
        composerQuotaListeners.delete(listener)
      }
    },
    listModels: (force = false) => callRead<ModelsResult>((face) => face.listModels?.({ force })),
    listAccounts() {
      if (inflightListAccounts) return inflightListAccounts
      const startAccountsEpoch = accountsEpoch
      const task = callRead<AccountsResult>((face) => face.listAccounts?.())
        .then((res) => (startAccountsEpoch === accountsEpoch ? observeAccounts(res) : res))
        .finally(() => {
          if (inflightListAccounts === task) inflightListAccounts = undefined
        })
      inflightListAccounts = task
      return task
    },
    startAccountLogin: (req) => mutateAccounts((face) => face.startAccountLogin?.(req)),
    importAccountRefreshToken: (req) => {
      const wasCold = activeAccountIdCache === undefined || activeAccountIdCache === null
      return mutateAccounts((face) => face.importAccountRefreshToken?.(req), { forceSwitch: wasCold })
    },
    importAccountGateway: (req) => {
      const wasCold = activeAccountIdCache === undefined || activeAccountIdCache === null
      return mutateAccounts((face) => face.importAccountGateway?.(req), { forceSwitch: wasCold })
    },
    syncAccountHostGateway: (id) =>
      mutateAccounts((face) => face.syncAccountHostGateway?.({ id }), { forceSwitch: activeAccountIdCache === id }),
    setAccountAutoSync: (id, enabled) => mutateAccounts((face) => face.setAccountAutoSync?.({ id, enabled })),
    submitAccountCallback: (callbackUrl) => mutateAccounts((face) => face.submitAccountCallback?.({ callbackUrl })),
    cancelAccountLogin: () => mutateAccounts((face) => face.cancelAccountLogin?.()),
    activateAccount: (id) =>
      mutateAccounts((face) => face.activateAccount?.({ id }), {
        forceSwitch: true,
        before: invalidateCurrentQuota,
      }),
    removeAccount: (id) => {
      const affectedCurrent = activeAccountIdCache === id || activeAccountIdCache === undefined
      const purge = (): void => {
        accountQuotaEpochs.set(id, accountEpochFor(id) + 1)
        accountQuotaCache.delete(id)
        clearInflightForAccount(id)
      }
      return mutateAccounts((face) => face.removeAccount?.({ id }), {
        forceSwitch: affectedCurrent,
        before: () => {
          purge()
          if (affectedCurrent) invalidateCurrentQuota()
        },
        after: purge,
      })
    },
    installCli: () => call<InstallCliResult>((face) => face.installCli?.(), INSTALL_CLI_TIMEOUT_MS),
    getStorageStats: () => callRead<StorageStatsResult>((face) => face.getStorageStats?.()),
    maintainStorage: (action) => call<StorageStatsResult>((face) => face.maintainStorage?.({ action }), 130_000),
  }
}
