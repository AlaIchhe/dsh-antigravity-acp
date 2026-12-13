/**
 * Web Client 侧 `remote.antigravity` 挂载与调用封装。
 *
 * 复用 `src/shared/rpc-contract.ts` 的唯一契约（不再手写第二份 codec），
 * 通过短轮询等待已挂载的贡献型 remote 服务就绪（绝不把 `remote.antigravity` 写进 inject）。
 */
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
} from '../shared/rpc-contract.js'
import type {
  AccountIdRequest,
  AccountsResult,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  MaintainStorageRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  StartLoginRequest,
  StorageMaintenanceAction,
  StorageStatsResult,
  SubmitCallbackRequest,
} from '../shared/rpc-contract.js'

export interface RemoteEnvelope<T> {
  ok: boolean
  value?: T
  error?: { message?: string }
}

export function unwrapEnvelope<T>(result: T | RemoteEnvelope<T>): T {
  if (result && typeof result === 'object' && 'ok' in result) {
    const env = result as RemoteEnvelope<T>
    if (env.ok) return env.value as T
    throw new Error(env.error?.message || '未知错误')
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

export interface ClientContextLike {
  get?(name: string): unknown
  remote?: {
    $mount?(spec: { package: string; descriptors: unknown[] }): Promise<() => void | Promise<void>> | (() => void | Promise<void>)
    $on?(event: string, listener: (ns?: string) => void): () => void
    settings?: {
      describe(): Promise<unknown>
      mutate(entryId: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision: number): Promise<unknown>
    }
  }
}

interface RawRemoteFace {
  readQuota?(req?: ReadQuotaRequest): Promise<unknown>
  listModels?(req?: ListModelsRequest): Promise<unknown>
  listAccounts?(): Promise<unknown>
  startAccountLogin?(req: StartLoginRequest): Promise<unknown>
  importAccountRefreshToken?(req: ImportRefreshTokenRequest): Promise<unknown>
  submitAccountCallback?(req: SubmitCallbackRequest): Promise<unknown>
  cancelAccountLogin?(): Promise<unknown>
  activateAccount?(req: AccountIdRequest): Promise<unknown>
  removeAccount?(req: AccountIdRequest): Promise<unknown>
  installCli?(): Promise<unknown>
  getStorageStats?(): Promise<unknown>
  maintainStorage?(req: MaintainStorageRequest): Promise<unknown>
}

export interface AntigravityClientApi {
  /** 读取当前账号额度并广播给额度药丸。 */
  readCurrentQuota(req?: Omit<ReadQuotaRequest, 'accountId'>): Promise<QuotaSnapshot>
  /** 读取指定账号额度（同步写入客户端缓存；命中当前活跃账号时同步更新药丸）。 */
  readAccountQuota(accountId: string, force?: boolean): Promise<QuotaSnapshot>
  /** 同步读取客户端已缓存的当前账号额度（用于首帧零闪烁渲染）。 */
  getCachedCurrentQuota(): QuotaSnapshot | null
  /** 同步读取客户端已缓存的指定账号额度（用于设置页切标签零闪烁渲染）。 */
  getCachedAccountQuota(accountId: string): QuotaSnapshot | null
  /** 订阅当前账号最新额度（药丸用）。 */
  subscribeCurrentQuota(listener: (snapshot: QuotaSnapshot) => void): () => void
  /** 订阅指定账号最新额度（账号卡片用）。 */
  subscribeAccountQuota(accountId: string, listener: (snapshot: QuotaSnapshot) => void): () => void
  /** 账号切换/登录/删除/取数方式变更后通知药丸与设置页同步；`invalidate: true` 时清空客户端额度缓存。 */
  notifyAccountChanged(options?: { invalidate?: boolean }): void
  subscribeAccountChanged(listener: () => void): () => void
  /** 读取/同步对话输入框额度药丸的显隐偏好（设置页保存后立即同步给药丸，避免等待整页刷新）。 */
  getComposerQuotaVisible(): boolean | undefined
  setComposerQuotaVisible(visible: boolean): void
  subscribeComposerQuotaVisible(listener: (visible: boolean) => void): () => void

  listModels(force?: boolean): Promise<ModelsResult>
  listAccounts(): Promise<AccountsResult>
  startAccountLogin(req: StartLoginRequest): Promise<AccountsResult>
  importAccountRefreshToken(req: ImportRefreshTokenRequest): Promise<AccountsResult>
  submitAccountCallback(callbackUrl: string): Promise<AccountsResult>
  cancelAccountLogin(): Promise<AccountsResult>
  activateAccount(id: string): Promise<AccountsResult>
  removeAccount(id: string): Promise<AccountsResult>
  installCli(): Promise<InstallCliResult>
  getStorageStats(): Promise<StorageStatsResult>
  maintainStorage(action: StorageMaintenanceAction): Promise<StorageStatsResult>
}

const REMOTE_KEY = `remote.${REMOTE_SERVICE_NAME}`
const MOUNT_WAIT_MS = 20_000
const CALL_TIMEOUT_MS = 45_000

async function waitForRemoteFace(ctx: ClientContextLike): Promise<RawRemoteFace> {
  const deadline = Date.now() + MOUNT_WAIT_MS
  for (;;) {
    const face = ctx.get?.(REMOTE_KEY) as RawRemoteFace | undefined
    if (face && typeof face.readQuota === 'function') return face
    if (Date.now() >= deadline) {
      throw new Error(`宿主 ${REMOTE_KEY} 服务未就绪；请确认 Host 插件已启用且版本一致`)
    }
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
}

/** 挂载 `remote.antigravity` 客户端描述符（兼容 DSH 异步 `$mount` 与同步测试桩）。 */
export async function mountAntigravityRemote(ctx: ClientContextLike): Promise<() => void | Promise<void>> {
  if (typeof ctx.remote?.$mount !== 'function') return () => undefined
  const unmount = await ctx.remote.$mount({
    package: PACKAGE_NAME,
    descriptors: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
  })
  return typeof unmount === 'function' ? unmount : () => undefined
}

export function createAntigravityClientApi(ctx: ClientContextLike): AntigravityClientApi {
  const quotaListeners = new Set<(snapshot: QuotaSnapshot) => void>()
  const accountQuotaListeners = new Map<string, Set<(snapshot: QuotaSnapshot) => void>>()
  const accountListeners = new Set<() => void>()
  const composerQuotaListeners = new Set<(visible: boolean) => void>()
  let composerQuotaVisible: boolean | undefined
  let currentQuotaCache: QuotaSnapshot | null = null
  const accountQuotaCache = new Map<string, QuotaSnapshot>()
  let activeAccountIdCache: string | null = null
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

  const emitCurrentQuota = (snapshot: QuotaSnapshot) => {
    currentQuotaCache = snapshot
    for (const listener of quotaListeners) listener(snapshot)
  }

  const emitAccountQuota = (accountId: string, snapshot: QuotaSnapshot) => {
    accountQuotaCache.set(accountId, snapshot)
    const set = accountQuotaListeners.get(accountId)
    if (set) {
      for (const listener of set) listener(snapshot)
    }
  }

  const observeAccounts = (result: AccountsResult, options?: { forceSwitch?: boolean }): AccountsResult => {
    const prevActive = activeAccountIdCache
    activeAccountIdCache = result.activeAccountId
    const switched = options?.forceSwitch === true
      || (prevActive !== null && result.activeAccountId !== prevActive)
    if (switched) {
      currentQuotaEpoch += 1
      inflightCurrent.clear()
      const cachedForNext = accountQuotaCache.get(result.activeAccountId)
      if (cachedForNext && cachedForNext.status === 'ok') {
        emitCurrentQuota(cachedForNext)
      } else {
        // 切到尚无额度缓存的新账号时立刻清空旧账号的药丸缓存，避免串显上一账号额度。
        currentQuotaCache = null
      }
    }
    return result
  }

  const call = async <T>(
    invoke: (face: RawRemoteFace) => Promise<unknown> | undefined,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<T> => {
    const face = await waitForRemoteFace(ctx)
    const raw = invoke(face)
    if (!raw) throw new Error('远程方法不可用')
    return unwrapEnvelope<T>(await withTimeout(raw, timeoutMs, '请求 Host 超时，请稍后重试') as T | RemoteEnvelope<T>)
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
        const snapshot = await call<QuotaSnapshot>((face) => face.readQuota?.(req))
        const stillCurrent = startGlobalEpoch === globalQuotaEpoch
          && startCurrentEpoch === currentQuotaEpoch
          && (activeAtStart === null || activeAtStart === activeAccountIdCache)
        if (snapshot.status === 'ok' && stillCurrent) {
          emitCurrentQuota(snapshot)
          if (activeAtStart && accountEpochFor(activeAtStart) === startAccountEpoch) {
            emitAccountQuota(activeAtStart, snapshot)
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
        const snapshot = await call<QuotaSnapshot>((face) => face.readQuota?.({ accountId, force }))
        const stillValid = startGlobalEpoch === globalQuotaEpoch
          && accountEpochFor(accountId) === startAccountEpoch
        if (snapshot.status === 'ok' && stillValid) {
          emitAccountQuota(accountId, snapshot)
          if (activeAccountIdCache === accountId) {
            emitCurrentQuota(snapshot)
          }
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
      return () => { quotaListeners.delete(listener) }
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
    notifyAccountChanged(options) {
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
    },
    subscribeAccountChanged(listener) {
      accountListeners.add(listener)
      return () => { accountListeners.delete(listener) }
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
      return () => { composerQuotaListeners.delete(listener) }
    },
    listModels: (force = false) => call<ModelsResult>((face) => face.listModels?.({ force })),
    listAccounts() {
      if (inflightListAccounts) return inflightListAccounts
      const startAccountsEpoch = accountsEpoch
      const task = call<AccountsResult>((face) => face.listAccounts?.())
        .then((res) => (startAccountsEpoch === accountsEpoch ? observeAccounts(res) : res))
        .finally(() => {
          if (inflightListAccounts === task) inflightListAccounts = undefined
        })
      inflightListAccounts = task
      return task
    },
    startAccountLogin: (req) => {
      const startMutationEpoch = ++mutationEpoch
      bumpAccountsEpoch()
      return call<AccountsResult>((face) => face.startAccountLogin?.(req)).then((res) => {
        if (startMutationEpoch !== mutationEpoch) return res
        bumpAccountsEpoch()
        return observeAccounts(res)
      })
    },
    importAccountRefreshToken: (req) => {
      const startMutationEpoch = ++mutationEpoch
      bumpAccountsEpoch()
      const wasCold = activeAccountIdCache === null
      return call<AccountsResult>((face) => face.importAccountRefreshToken?.(req)).then((res) => {
        if (startMutationEpoch !== mutationEpoch) return res
        bumpAccountsEpoch()
        return observeAccounts(res, { forceSwitch: wasCold })
      })
    },
    submitAccountCallback: (callbackUrl) => {
      const startMutationEpoch = ++mutationEpoch
      bumpAccountsEpoch()
      return call<AccountsResult>((face) => face.submitAccountCallback?.({ callbackUrl })).then((res) => {
        if (startMutationEpoch !== mutationEpoch) return res
        bumpAccountsEpoch()
        return observeAccounts(res)
      })
    },
    cancelAccountLogin: () => {
      const startMutationEpoch = ++mutationEpoch
      bumpAccountsEpoch()
      return call<AccountsResult>((face) => face.cancelAccountLogin?.()).then((res) => {
        if (startMutationEpoch !== mutationEpoch) return res
        bumpAccountsEpoch()
        return observeAccounts(res)
      })
    },
    activateAccount: (id) => {
      const startMutationEpoch = ++mutationEpoch
      bumpAccountsEpoch()
      invalidateCurrentQuota()
      return call<AccountsResult>((face) => face.activateAccount?.({ id })).then((res) => {
        if (startMutationEpoch !== mutationEpoch) return res
        bumpAccountsEpoch()
        return observeAccounts(res, { forceSwitch: true })
      })
    },
    removeAccount: (id) => {
      const startMutationEpoch = ++mutationEpoch
      bumpAccountsEpoch()
      accountQuotaEpochs.set(id, accountEpochFor(id) + 1)
      accountQuotaCache.delete(id)
      clearInflightForAccount(id)
      const affectedCurrent = activeAccountIdCache === id || activeAccountIdCache === null
      if (affectedCurrent) invalidateCurrentQuota()
      return call<AccountsResult>((face) => face.removeAccount?.({ id })).then((res) => {
        accountQuotaEpochs.set(id, accountEpochFor(id) + 1)
        accountQuotaCache.delete(id)
        clearInflightForAccount(id)
        if (startMutationEpoch !== mutationEpoch) return res
        bumpAccountsEpoch()
        return observeAccounts(res, { forceSwitch: affectedCurrent })
      })
    },
    installCli: () => call<InstallCliResult>((face) => face.installCli?.(), 180_000),
    getStorageStats: () => call<StorageStatsResult>((face) => face.getStorageStats?.()),
    maintainStorage: (action) => call<StorageStatsResult>((face) => face.maintainStorage?.({ action }), 130_000),
  }
}
