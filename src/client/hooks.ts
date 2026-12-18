/**
 * Web Client 共享 React Hooks：
 * - `useQuotaSnapshot`：药丸与账号卡片共用的 SWR 额度拉取、订阅与轮询逻辑；
 * - `useComposerQuotaVisibility`：`showComposerQuota` 热更新设置监听（严格丢弃乱序旧响应）；
 * - `useAntigravitySettings`：设置页文档读取、防并发冲突重试提交、即时模型开关与高级草稿状态机。
 */
import React from 'react'
import { errorMessage } from '../shared/guards.js'
import { canonicalHiddenModels, sameHiddenModels } from '../shared/model-groups.js'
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
  unwrapEnvelope,
} from './remote.js'
import {
  type AdvancedSettingsDraft,
  extractAdvancedSettings,
  parseBoundedInt,
  sameAdvancedSettings,
} from './settings/AdvancedTab.js'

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

const DEFAULT_ADVANCED = extractAdvancedSettings(undefined)

export function useAntigravitySettings(remote: ClientContextLike['remote'], api: AntigravityClientApi, t: TranslateFn) {
  const [models, setModels] = React.useState<ModelRowView[]>([])
  const [refreshingModels, setRefreshingModels] = React.useState(false)
  const [writable, setWritable] = React.useState(false)
  const [settingsLoaded, setSettingsLoaded] = React.useState(false)
  const [hiddenDraft, setHiddenDraft] = React.useState<string[]>([])
  const [advBaseline, setAdvBaseline] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [advDraft, setAdvDraft] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [saving, setSaving] = React.useState(false)
  const [modelsError, setModelsError] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)

  const aliveRef = React.useRef(true)
  const metaRef = React.useRef<{ ns: string | null; revision: number | null; writable: boolean }>({
    ns: null,
    revision: null,
    writable: false,
  })
  const hiddenStateRef = React.useRef<{ baseline: string[]; desired: string[]; flushing: boolean }>({
    baseline: [],
    desired: [],
    flushing: false,
  })
  const advBaselineRef = React.useRef<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const modelsReqRef = React.useRef(0)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadSettings = React.useCallback(async () => {
    if (!remote?.settings?.describe) {
      const msg = t('settings.noDescribe')
      setStatus({ kind: 'error', text: msg })
      setModelsError(msg)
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
      setWritable(nextWritable)
      setSettingsLoaded(true)

      const hidden = canonicalHiddenModels(ns?.value?.hiddenModels)
      const hs = hiddenStateRef.current
      const prevBaseline = hs.baseline
      hs.baseline = hidden
      if (!hs.flushing) {
        hs.desired = hidden
        setHiddenDraft((current) => (sameHiddenModels(current, prevBaseline) ? hidden : current))
      }

      const nextAdv = extractAdvancedSettings(ns?.value)
      const prevAdv = advBaselineRef.current
      advBaselineRef.current = nextAdv
      setAdvBaseline(nextAdv)
      api.setComposerQuotaVisible(nextAdv.showComposerQuota)
      setAdvDraft((current) => (sameAdvancedSettings(current, prevAdv) ? nextAdv : current))
    } catch (error) {
      if (aliveRef.current) {
        const msg = errorMessage(error)
        setStatus({ kind: 'error', text: msg })
        setModelsError(msg)
      }
    }
  }, [api, remote, t])

  const loadModels = React.useCallback(
    async (force: boolean) => {
      const reqId = ++modelsReqRef.current
      if (force) setRefreshingModels(true)
      try {
        const res = await api.listModels(force)
        if (!aliveRef.current || reqId !== modelsReqRef.current) return
        if (res.status === 'ok') {
          setModels(res.models)
          setModelsError(null)
        } else {
          setModelsError(res.message ?? t('models.empty'))
        }
      } catch (error) {
        if (aliveRef.current && reqId === modelsReqRef.current) {
          setModelsError(errorMessage(error))
        }
      } finally {
        if (aliveRef.current && reqId === modelsReqRef.current) setRefreshingModels(false)
      }
    },
    [api, t],
  )

  React.useEffect(() => {
    void loadSettings()
    void loadModels(false)
    const offRemote =
      typeof remote?.$on === 'function'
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
  }, [api, remote, loadModels, loadSettings])

  const mutateWithRevisionRetry = React.useCallback(
    async (ops: Array<{ op: 'set'; path: string[]; value: unknown }>): Promise<void> => {
      if (!remote?.settings?.mutate) throw new Error(t('settings.noDescribe'))
      let attempts = 0
      while (attempts < 2) {
        const { ns, revision, writable: canWrite } = metaRef.current
        if (!canWrite || ns === null || revision === null) {
          throw new Error(t('settings.readonly'))
        }
        try {
          unwrapEnvelope(await remote.settings.mutate(ns, ops, revision))
          metaRef.current.revision = revision + 1
          return
        } catch (error) {
          attempts += 1
          if (attempts >= 2) throw error
          await loadSettings()
        }
      }
    },
    [remote, loadSettings, t],
  )

  const flushHiddenModels = React.useCallback(async () => {
    const hs = hiddenStateRef.current
    if (hs.flushing) return
    if (!metaRef.current.writable || metaRef.current.ns === null || metaRef.current.revision === null) return
    hs.flushing = true
    try {
      while (aliveRef.current && !sameHiddenModels(hs.desired, hs.baseline)) {
        const target = hs.desired
        await mutateWithRevisionRetry([{ op: 'set', path: ['hiddenModels'], value: target }])
        hs.baseline = target
        if (aliveRef.current) setModelsError(null)
      }
    } catch (error) {
      if (aliveRef.current) {
        setModelsError(errorMessage(error))
        hs.desired = hs.baseline
        setHiddenDraft(hs.baseline)
      }
    } finally {
      hs.flushing = false
      if (aliveRef.current) void loadSettings()
    }
  }, [loadSettings, mutateWithRevisionRetry])

  const applyHiddenModels = React.useCallback(
    (nextHidden: string[]) => {
      if (!metaRef.current.writable) return
      const canonical = canonicalHiddenModels(nextHidden)
      hiddenStateRef.current.desired = canonical
      setHiddenDraft(canonical)
      void flushHiddenModels()
    },
    [flushHiddenModels],
  )

  const toggleModel = React.useCallback(
    (id: string, enabled: boolean) => {
      const next = new Set(hiddenStateRef.current.desired)
      if (enabled) next.delete(id)
      else next.add(id)
      applyHiddenModels([...next])
    },
    [applyHiddenModels],
  )

  const batchToggleModels = React.useCallback(
    (ids: readonly string[], enabled: boolean) => {
      const next = new Set(hiddenStateRef.current.desired)
      for (const id of ids) {
        if (enabled) next.delete(id)
        else next.add(id)
      }
      applyHiddenModels([...next])
    },
    [applyHiddenModels],
  )

  const idleParsed = parseBoundedInt(advDraft.idleRecycleMs, 0, 3_600_000)
  const graceParsed = parseBoundedInt(advDraft.cancelGraceMs, 0, 60_000)
  const advValid = idleParsed !== undefined && graceParsed !== undefined
  const advDirty = !sameAdvancedSettings(advDraft, advBaseline)

  const saveAdvanced = React.useCallback(() => {
    if (!advDirty || !advValid || idleParsed === undefined || graceParsed === undefined) return
    const ops: Array<{ op: 'set'; path: string[]; value: unknown }> = []
    const connectionChanged =
      advDraft.proxyUrl.trim() !== advBaseline.proxyUrl.trim() ||
      advDraft.agyCliPath.trim() !== advBaseline.agyCliPath.trim()
    if (advDraft.proxyUrl.trim() !== advBaseline.proxyUrl.trim()) {
      ops.push({ op: 'set', path: ['proxyUrl'], value: advDraft.proxyUrl.trim() })
    }
    if (advDraft.agyCliPath.trim() !== advBaseline.agyCliPath.trim()) {
      ops.push({ op: 'set', path: ['agyCliPath'], value: advDraft.agyCliPath.trim() })
    }
    if (advDraft.resumeSessions !== advBaseline.resumeSessions) {
      ops.push({ op: 'set', path: ['resumeSessions'], value: advDraft.resumeSessions })
    }
    if (advDraft.showComposerQuota !== advBaseline.showComposerQuota) {
      ops.push({ op: 'set', path: ['showComposerQuota'], value: advDraft.showComposerQuota })
    }
    if (advDraft.enableNativeImageGeneration !== advBaseline.enableNativeImageGeneration) {
      ops.push({ op: 'set', path: ['enableNativeImageGeneration'], value: advDraft.enableNativeImageGeneration })
    }
    if (advDraft.idleRecycleMs.trim() !== advBaseline.idleRecycleMs.trim()) {
      ops.push({ op: 'set', path: ['idleRecycleMs'], value: idleParsed })
    }
    if (advDraft.cancelGraceMs.trim() !== advBaseline.cancelGraceMs.trim()) {
      ops.push({ op: 'set', path: ['cancelGraceMs'], value: graceParsed })
    }
    if (ops.length === 0) return

    const normalized: AdvancedSettingsDraft = {
      proxyUrl: advDraft.proxyUrl.trim(),
      agyCliPath: advDraft.agyCliPath.trim(),
      resumeSessions: advDraft.resumeSessions,
      showComposerQuota: advDraft.showComposerQuota,
      enableNativeImageGeneration: advDraft.enableNativeImageGeneration,
      idleRecycleMs: String(idleParsed),
      cancelGraceMs: String(graceParsed),
    }

    void (async () => {
      setSaving(true)
      setStatus({ kind: 'busy', text: t('settings.saving') })
      try {
        await mutateWithRevisionRetry(ops)
        if (!aliveRef.current) return
        advBaselineRef.current = normalized
        setAdvBaseline(normalized)
        setAdvDraft(normalized)
        api.setComposerQuotaVisible(normalized.showComposerQuota)
        if (connectionChanged) {
          api.notifyAccountChanged({ invalidate: true })
        }
        setStatus({ kind: 'ok', text: t('settings.saved') })
        await loadSettings()
      } catch (error) {
        if (aliveRef.current) {
          setStatus({ kind: 'error', text: errorMessage(error) })
          await loadSettings()
        }
      } finally {
        if (aliveRef.current) setSaving(false)
      }
    })()
  }, [
    advBaseline,
    advDirty,
    advDraft,
    advValid,
    api,
    graceParsed,
    idleParsed,
    loadSettings,
    mutateWithRevisionRetry,
    t,
  ])

  return {
    models,
    refreshingModels,
    writable,
    settingsLoaded,
    hiddenDraft,
    advBaseline,
    advDraft,
    setAdvDraft,
    advValid,
    advDirty,
    saving,
    modelsError,
    status,
    loadModels,
    toggleModel,
    batchToggleModels,
    saveAdvanced,
    discardAdvanced: () => setAdvDraft(advBaseline),
  }
}
