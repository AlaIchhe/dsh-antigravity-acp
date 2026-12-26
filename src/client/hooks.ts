/**
 * Web Client 共享 React Hooks：
 * - `useQuotaSnapshot`：药丸与账号卡片共用的 SWR 额度拉取、订阅与轮询逻辑；
 * - `useBundleChanging`：监听 DSH 0.4.0 `pluginChanges` 服务，在 bundle 更新/重载期间暂停后台轮询；
 * - `useComposerQuotaVisibility`：`showComposerQuota` 热更新设置监听（严格丢弃乱序旧响应）；
 * - `useAntigravitySettings`：基于 `dsh-provider-ui@1.5.0` `useOptimisticSettings` 的乐观即时设置状态机，
 *   统一管理模型可见性与连接/行为/超时配置，兼容 `DshConfigPageForm` 与 `remote.settings` 双通道。
 */
import {
  commitDshConfigForm,
  type DshConfigPageForm,
  type DshPluginChangesService,
  type OptimisticSettingsState,
  toDshSettingsPathOps,
  useOptimisticSettings,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage, isRecord } from '../shared/guards.js'
import { canonicalHiddenModels } from '../shared/model-groups.js'
import {
  isMatchingSettingsNamespaceId,
  type ModelRowView,
  matchSettingsNamespace,
  type QuotaSnapshot,
  type SettingsNamespaceLike,
} from '../shared/rpc-contract.js'
import type { TranslateFn } from './i18n.js'
import {
  type AntigravityClientApi,
  type ClientContextLike,
  isTransientTransportError,
  type SettingsMutationOp,
  unwrapEnvelope,
} from './remote.js'

interface SettingsDocument {
  writable?: boolean
  namespaces?: SettingsNamespaceLike[]
}

/**
 * SWR 合并额度更新：新快照成功时完整替换；刷新失败但已有上次成功数据时，保留原有额度分组与进度条，
 * 仅附带错误提示，避免偶发抖动把界面清空成空白报错。
 */
export function mergeQuotaUpdate(prev: QuotaSnapshot | null, next: QuotaSnapshot): QuotaSnapshot {
  if (next.status === 'ok') return next
  if (next.status === 'loading') {
    if (prev && prev.groups.length > 0) {
      return {
        ...prev,
        stale: true,
        refreshing: true,
      }
    }
    return next
  }
  if (
    next.status === 'error' &&
    (next.error?.code === 'account-missing' || next.error?.code === 'gateway-unsupported')
  ) {
    return next
  }
  if (prev && prev.groups.length > 0) {
    return {
      ...prev,
      status: 'error',
      updatedAt: next.updatedAt,
      stale: true,
      refreshing: next.refreshing ?? false,
      error: next.error,
    }
  }
  return next
}

export interface UseQuotaSnapshotOptions {
  api: AntigravityClientApi
  /** 省略时跟踪当前活跃账号（额度药丸用）；传入时跟踪指定账号（账号卡片用）。 */
  accountId?: string
  enabled: boolean
  pollIntervalMs?: number
}

const FALLBACK_REFRESH_DELAYS_MS = [1_500, 2_500, 4_000, 4_000, 5_000, 5_000, 5_000, 5_000] as const
const STREAM_SAFETY_RESYNC_MS = 20_000

export function useQuotaSnapshot({ api, accountId, enabled, pollIntervalMs }: UseQuotaSnapshotOptions): {
  data: QuotaSnapshot | null
  refreshing: boolean
  refresh: (force?: boolean) => Promise<void>
} {
  const readCached = React.useCallback(
    () => (accountId ? api.getCachedAccountQuota(accountId) : api.getCachedCurrentQuota()),
    [api, accountId],
  )
  const [data, setData] = React.useState<QuotaSnapshot | null>(() => readCached())
  const [localRefreshing, setLocalRefreshing] = React.useState(false)
  const seqRef = React.useRef(0)
  const aliveRef = React.useRef(true)
  const lastAttemptAtRef = React.useRef(0)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const load = React.useCallback(
    async (force = false) => {
      const seq = ++seqRef.current
      lastAttemptAtRef.current = Date.now()
      if (force) setLocalRefreshing(true)
      try {
        const value = accountId ? await api.readAccountQuota(accountId, force) : await api.readCurrentQuota({ force })
        if (aliveRef.current && seq === seqRef.current) {
          setData((prev) => mergeQuotaUpdate(prev, value))
        }
      } catch (error) {
        if (aliveRef.current && seq === seqRef.current) {
          const transient = isTransientTransportError(error)
          const failure: QuotaSnapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            refreshing: false,
            error: { code: 'request-failed', message: errorMessage(error) },
          }
          // 后台静默刷新遭遇瞬态传输抖动（如宿主短暂重启 HTTP 502）且已有有效缓存时，保持当前视图无闪烁，
          // 等待 watchEvents 重连或下一轮静默恢复，不再把药丸染红。
          setData((prev) =>
            transient && !force && prev && prev.groups.length > 0 ? prev : mergeQuotaUpdate(prev, failure),
          )
        }
      } finally {
        if (aliveRef.current && seq === seqRef.current) setLocalRefreshing(false)
      }
    },
    [api, accountId],
  )

  React.useEffect(() => {
    let alive = true
    setData(readCached())

    if (!enabled) {
      setLocalRefreshing(false)
      const offQuota = accountId
        ? api.subscribeAccountQuota(accountId, (next) => {
            if (alive) setData((prev) => mergeQuotaUpdate(prev, next))
          })
        : api.subscribeCurrentQuota((next) => {
            if (alive) setData((prev) => mergeQuotaUpdate(prev, next))
          })
      const offAccount = api.subscribeAccountChanged(() => {
        if (!alive) return
        seqRef.current += 1
        setLocalRefreshing(false)
        setData(readCached())
      })
      return () => {
        alive = false
        offQuota()
        offAccount()
      }
    }

    const isPageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'

    void load(false)
    const offQuota = accountId
      ? api.subscribeAccountQuota(accountId, (next) => {
          if (alive) setData((prev) => mergeQuotaUpdate(prev, next))
        })
      : api.subscribeCurrentQuota((next) => {
          if (alive) setData((prev) => mergeQuotaUpdate(prev, next))
        })
    const offAccount = api.subscribeAccountChanged(() => {
      if (!alive) return
      seqRef.current += 1
      setLocalRefreshing(false)
      setData(readCached())
      void load(false)
    })
    const offReconnect = api.subscribeStreamReconnected?.(() => {
      if (!alive || isPageHidden()) return
      void load(false)
    })

    let timer: ReturnType<typeof setInterval> | undefined
    const onVisibilityChange = (): void => {
      if (pollIntervalMs && !isPageHidden() && Date.now() - lastAttemptAtRef.current >= pollIntervalMs) {
        void load(false)
      }
    }
    if (pollIntervalMs && pollIntervalMs > 0) {
      timer = setInterval(() => {
        if (!isPageHidden()) void load(false)
      }, pollIntervalMs)
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
      }
    }

    return () => {
      alive = false
      seqRef.current += 1
      setLocalRefreshing(false)
      offQuota()
      offAccount()
      offReconnect?.()
      if (timer !== undefined) clearInterval(timer)
      if (pollIntervalMs && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [api, accountId, enabled, pollIntervalMs, load, readCached])

  const hostRefreshing = data?.refreshing === true

  // 当 Host 正在后台刷新时：
  // - watchEvents 已连接：由实时推送直接收敛，仅挂一个 20s 安全网防极小概率丢包卡在 refreshing；
  // - watchEvents 未连接（如无流环境或重连空窗）：自动用轻量 SWR 短退避轮询直至收敛。
  React.useEffect(() => {
    if (!enabled || !hostRefreshing) return
    let cancelled = false
    let step = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const schedule = (): void => {
      if (cancelled) return
      const streamLive = api.isEventStreamConnected?.() === true
      if (!streamLive && step >= FALLBACK_REFRESH_DELAYS_MS.length) return
      const delay = streamLive ? STREAM_SAFETY_RESYNC_MS : FALLBACK_REFRESH_DELAYS_MS[step]!
      if (!streamLive) step += 1
      timer = setTimeout(() => {
        if (cancelled) return
        void load(false).finally(() => {
          if (!cancelled && !streamLive) schedule()
        })
      }, delay)
    }

    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [api, enabled, hostRefreshing, load])

  return { data, refreshing: localRefreshing || hostRefreshing, refresh: load }
}

/** 订阅 `showComposerQuota` 热更新偏好（丢弃乱序返回的旧 describe 响应）。 */
export function useComposerQuotaVisibility(
  remote: ClientContextLike['remote'],
  api: AntigravityClientApi,
  active: boolean,
): boolean | undefined {
  const [visible, setVisible] = React.useState<boolean | undefined>(() => api.getComposerQuotaVisible())

  React.useEffect(() => {
    const offLocal = api.subscribeComposerQuotaVisible((next) => {
      setVisible(next)
    })
    if (!active) return offLocal
    let alive = true
    let reqSeq = 0
    const syncFromSettings = async (): Promise<void> => {
      const seq = ++reqSeq
      if (!remote?.settings?.describe) {
        if (alive && seq === reqSeq && api.getComposerQuotaVisible() === undefined) {
          setVisible(true)
        }
        return
      }
      try {
        const doc = unwrapEnvelope(await remote.settings.describe()) as SettingsDocument
        if (!alive || seq !== reqSeq) return
        const ns = matchSettingsNamespace(doc.namespaces)
        const next = ns?.value?.showComposerQuota !== false
        api.setComposerQuotaVisible(next)
        setVisible(next)
      } catch {
        if (alive && seq === reqSeq && api.getComposerQuotaVisible() === undefined) {
          setVisible(true)
        }
      }
    }
    void syncFromSettings()
    const offRemote =
      typeof remote?.$on === 'function'
        ? remote.$on('settings/document-updated', (ns) => {
            if (isMatchingSettingsNamespaceId(ns)) {
              void syncFromSettings()
            }
          })
        : undefined
    return () => {
      alive = false
      offLocal()
      offRemote?.()
    }
  }, [api, remote, active])

  return visible
}

/** 监听 DSH 0.4.0 `pluginChanges` 服务：当本 bundle 正在更新/重载时返回 true，以便暂停后台额度轮询。 */
export function useBundleChanging(pluginChanges: DshPluginChangesService | undefined, packageName: string): boolean {
  const observable = React.useMemo(
    () => (pluginChanges ? pluginChanges.bundle(packageName) : undefined),
    [pluginChanges, packageName],
  )
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (observable ? observable.subscribe(onStoreChange) : () => undefined),
    [observable],
  )
  const getSnapshot = React.useCallback(() => (observable ? observable.getSnapshot() === true : false), [observable])
  return React.useSyncExternalStore(subscribe, getSnapshot, () => false)
}

export interface AntigravitySettingsValues {
  hiddenModels: string[]
  proxyUrl: string
  agyCliPath: string
  resumeSessions: boolean
  showComposerQuota: boolean
  enableNativeImageGeneration: boolean
  idleRecycleMs: number
  cancelGraceMs: number
}

export function extractAntigravitySettings(value: Record<string, unknown> | undefined): AntigravitySettingsValues {
  return {
    hiddenModels: canonicalHiddenModels(value?.hiddenModels),
    proxyUrl: typeof value?.proxyUrl === 'string' ? value.proxyUrl : '',
    agyCliPath: typeof value?.agyCliPath === 'string' ? value.agyCliPath : '',
    resumeSessions: value?.resumeSessions !== false,
    showComposerQuota: value?.showComposerQuota !== false,
    enableNativeImageGeneration: value?.enableNativeImageGeneration === true,
    idleRecycleMs:
      typeof value?.idleRecycleMs === 'number' && Number.isFinite(value.idleRecycleMs)
        ? Math.trunc(value.idleRecycleMs)
        : 900_000,
    cancelGraceMs:
      typeof value?.cancelGraceMs === 'number' && Number.isFinite(value.cancelGraceMs)
        ? Math.trunc(value.cancelGraceMs)
        : 30_000,
  }
}

const DEFAULT_SETTINGS = extractAntigravitySettings(undefined)

function isSettingsConflictError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'SettingsConflictError') return true
  const msg = errorMessage(error)
  return /changed since it was read|expected revision|revision conflict/i.test(msg)
}

function extractMutationRevision(result: unknown, fallbackRevision: number): number {
  if (isRecord(result) && typeof result.revision === 'number' && Number.isFinite(result.revision)) {
    return result.revision
  }
  return fallbackRevision
}

function normalizeSettingsPatch(patch: Partial<AntigravitySettingsValues>): Partial<AntigravitySettingsValues> {
  const next: Partial<AntigravitySettingsValues> = { ...patch }
  if (next.hiddenModels !== undefined) {
    next.hiddenModels = canonicalHiddenModels(next.hiddenModels)
  }
  if (typeof next.proxyUrl === 'string') {
    next.proxyUrl = next.proxyUrl.trim()
  }
  if (typeof next.agyCliPath === 'string') {
    next.agyCliPath = next.agyCliPath.trim()
  }
  return next
}

export function useAntigravitySettings(
  remote: ClientContextLike['remote'],
  api: AntigravityClientApi,
  t: TranslateFn,
  form?: DshConfigPageForm<Record<string, unknown>>,
): {
  models: ModelRowView[]
  noAccount: boolean
  loadingModels: boolean
  refreshingModels: boolean
  writable: boolean
  settingsLoaded: boolean
  settings: OptimisticSettingsState<AntigravitySettingsValues>
  modelsError: string | null
  settingsError: string | null
  clearModelsError: () => void
  loadModels: (force: boolean) => Promise<void>
  toggleModel: (id: string, enabled: boolean) => void
  batchToggleModels: (ids: readonly string[], enabled: boolean) => void
} {
  const [models, setModels] = React.useState<ModelRowView[]>([])
  const [noAccount, setNoAccount] = React.useState(false)
  const [loadingModels, setLoadingModels] = React.useState(true)
  const [refreshingModels, setRefreshingModels] = React.useState(false)
  const [remoteWritable, setRemoteWritable] = React.useState(false)
  const [remoteLoaded, setRemoteLoaded] = React.useState(false)
  const [remoteSource, setRemoteSource] = React.useState<AntigravitySettingsValues>(DEFAULT_SETTINGS)
  const [remoteRevision, setRemoteRevision] = React.useState<number | undefined>(undefined)
  const [modelsError, setModelsError] = React.useState<string | null>(null)
  const [settingsError, setSettingsError] = React.useState<string | null>(null)

  const aliveRef = React.useRef(true)
  const metaRef = React.useRef<{ ns: string | null; revision: number | null; writable: boolean }>({
    ns: null,
    revision: null,
    writable: false,
  })
  const modelsReqRef = React.useRef(0)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadSettings = React.useCallback(async () => {
    if (form) return
    if (!remote?.settings?.describe) {
      setSettingsError(t('settings.noDescribe'))
      return
    }
    try {
      const doc = unwrapEnvelope(await remote.settings.describe()) as SettingsDocument
      if (!aliveRef.current) return
      const ns = matchSettingsNamespace(doc.namespaces)
      const nsId = typeof ns?.ns === 'string' ? ns.ns : null
      const nextWritable = doc.writable === true && nsId !== null
      const nextRevision = typeof ns?.revision === 'number' ? ns.revision : null
      metaRef.current = { ns: nsId, revision: nextRevision, writable: nextWritable }
      setRemoteWritable(nextWritable)
      setRemoteLoaded(true)
      setSettingsError(null)

      const nextSource = extractAntigravitySettings(ns?.value)
      setRemoteSource(nextSource)
      setRemoteRevision(nextRevision ?? undefined)
      api.setComposerQuotaVisible(nextSource.showComposerQuota)
    } catch (error) {
      if (aliveRef.current) {
        setSettingsError(errorMessage(error))
      }
    }
  }, [api, form, remote, t])

  const loadModels = React.useCallback(
    async (force: boolean) => {
      const reqId = ++modelsReqRef.current
      if (force) setRefreshingModels(true)
      try {
        const res = await api.listModels(force)
        if (!aliveRef.current || reqId !== modelsReqRef.current) return
        if (res.status === 'ok') {
          setModels(res.models)
          setNoAccount(res.reason === 'no-account')
          setModelsError(null)
        } else {
          setNoAccount(false)
          setModelsError(res.message ?? t('models.empty'))
        }
      } catch (error) {
        if (aliveRef.current && reqId === modelsReqRef.current) {
          setModelsError(errorMessage(error))
        }
      } finally {
        if (aliveRef.current && reqId === modelsReqRef.current) {
          setLoadingModels(false)
          setRefreshingModels(false)
        }
      }
    },
    [api, t],
  )

  React.useEffect(() => {
    void loadSettings()
    void loadModels(false)
    const offRemote =
      !form && typeof remote?.$on === 'function'
        ? remote.$on('settings/document-updated', (ns) => {
            if (isMatchingSettingsNamespaceId(ns, metaRef.current.ns)) {
              void loadSettings()
            }
          })
        : undefined
    const offAccount = api.subscribeAccountChanged(() => {
      void loadModels(false)
    })
    const offEvents = api.subscribeHostEvents((event) => {
      if (event.kind === 'models-changed') void loadModels(false)
    })
    return () => {
      offRemote?.()
      offAccount()
      offEvents()
    }
  }, [api, form, remote, loadModels, loadSettings])

  const mutateWithRevisionRetry = React.useCallback(
    async (ops: readonly SettingsMutationOp[]): Promise<void> => {
      if (!remote?.settings?.mutate) throw new Error(t('settings.noDescribe'))
      let attempts = 0
      while (attempts < 2) {
        const { ns, revision, writable: canWrite } = metaRef.current
        if (!canWrite || ns === null || revision === null) {
          throw new Error(t('settings.readonly'))
        }
        try {
          const result = unwrapEnvelope(await remote.settings.mutate(ns, ops, revision))
          metaRef.current.revision = extractMutationRevision(result, revision + 1)
          return
        } catch (error) {
          attempts += 1
          if (attempts >= 2 || !isSettingsConflictError(error)) throw error
          await loadSettings()
        }
      }
    },
    [remote, loadSettings, t],
  )

  const formSource = React.useMemo(
    () => (form ? extractAntigravitySettings(form.state.value) : undefined),
    [form, form?.state.value],
  )

  React.useEffect(() => {
    if (formSource) {
      api.setComposerQuotaVisible(formSource.showComposerQuota)
    }
  }, [api, formSource])

  const source = formSource ?? remoteSource
  const revision = form ? form.state.revision : remoteRevision
  const writable = form ? form.state.writable : remoteWritable
  const settingsLoaded = form ? form.state.status !== 'loading' : remoteLoaded

  const handleCommit = React.useCallback(
    async (patch: Partial<AntigravitySettingsValues>): Promise<boolean> => {
      const normalized = normalizeSettingsPatch(patch)
      const connectionChanged = 'proxyUrl' in normalized || 'agyCliPath' in normalized

      if (form) {
        if (!form.state.writable) throw new Error(t('settings.readonly'))
        const accepted = await commitDshConfigForm(form, normalized as Partial<Record<string, unknown>>)
        if (!accepted) throw new Error(t('settings.saveFailed'))
        if (typeof normalized.showComposerQuota === 'boolean') {
          api.setComposerQuotaVisible(normalized.showComposerQuota)
        }
        if (connectionChanged) {
          api.notifyAccountChanged({ invalidate: true })
        }
        return true
      }

      const ops = toDshSettingsPathOps(normalized)
      if (ops.length === 0) return true
      try {
        await mutateWithRevisionRetry(ops)
        if (!aliveRef.current) return true
        setRemoteSource((prev) => ({ ...prev, ...normalized }))
        setRemoteRevision(metaRef.current.revision ?? undefined)
        if (typeof normalized.showComposerQuota === 'boolean') {
          api.setComposerQuotaVisible(normalized.showComposerQuota)
        }
        if (connectionChanged) {
          api.notifyAccountChanged({ invalidate: true })
        }
        void loadSettings()
        return true
      } catch (error) {
        if (aliveRef.current) void loadSettings()
        throw error
      }
    },
    [api, form, loadSettings, mutateWithRevisionRetry, t],
  )

  const settings = useOptimisticSettings<AntigravitySettingsValues>({
    source,
    revision,
    onCommit: handleCommit,
    rejectedMessage: t('settings.saveFailed'),
  })

  const latestHiddenRef = React.useRef<string[]>(settings.value.hiddenModels)
  latestHiddenRef.current = settings.value.hiddenModels

  const applyHiddenModels = React.useCallback(
    (nextHidden: string[]) => {
      if (!writable) return
      const canonical = canonicalHiddenModels(nextHidden)
      latestHiddenRef.current = canonical
      void settings.setField('hiddenModels', canonical)
    },
    [settings, writable],
  )

  const toggleModel = React.useCallback(
    (id: string, enabled: boolean) => {
      const next = new Set(latestHiddenRef.current)
      if (enabled) next.delete(id)
      else next.add(id)
      applyHiddenModels([...next])
    },
    [applyHiddenModels],
  )

  const batchToggleModels = React.useCallback(
    (ids: readonly string[], enabled: boolean) => {
      const next = new Set(latestHiddenRef.current)
      for (const id of ids) {
        if (enabled) next.delete(id)
        else next.add(id)
      }
      applyHiddenModels([...next])
    },
    [applyHiddenModels],
  )

  const clearModelsError = React.useCallback(() => {
    setModelsError(null)
  }, [])

  return {
    models,
    noAccount,
    loadingModels,
    refreshingModels,
    writable,
    settingsLoaded,
    settings,
    modelsError,
    settingsError,
    clearModelsError,
    loadModels,
    toggleModel,
    batchToggleModels,
  }
}
