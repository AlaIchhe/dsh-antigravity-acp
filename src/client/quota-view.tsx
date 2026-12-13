/**
 * 额度展示与输入框旁额度药丸（基于 dsh-provider-ui 0.3.0 统一组件）。
 *
 * - 保留未知额度组（不静默丢弃），支持前端切模型零重复请求；
 * - 额度药丸通过 DSH 0.3.0 标准槽位钩子 `useDocumentPortal` / `useDocumentViewport` 弹出 popover，
 *   查看全部额度组与手动刷新。
 */
import React from 'react'
import { ComposerQuotaPill, KeyValueRow, Notice, QuotaProgressBar, resolveQuotaTone } from 'dsh-provider-ui'
import type { DocumentPortalComponent, DocumentViewport } from 'dsh-provider-ui'
import {
  groupedQuotas as groupQuotaEntries,
  matchQuotaGroupForModel,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
} from '../shared/model-groups.js'
import type { GroupedQuotaEntry, QuotaGroupMatch } from '../shared/model-groups.js'
import { PROVIDER_ID, SETTINGS_ENTRY_ID, matchSettingsNamespace } from '../shared/rpc-contract.js'
import type { QuotaBucket, QuotaSnapshot, SettingsNamespaceLike } from '../shared/rpc-contract.js'
import { createStaticTranslator, useClientTranslator } from './i18n.js'
import type { ClientLocaleServiceLike, TranslateFn } from './i18n.js'
import { unwrapEnvelope } from './remote.js'
import type { AntigravityClientApi, ClientContextLike } from './remote.js'

const POLL_INTERVAL_MS = 300_000
const DEFAULT_T = createStaticTranslator('zh')
const SAFE_VERIFICATION_PREFIX = 'https://accounts.google.com/v3/signin/continue?'

export { matchQuotaGroupForModel, resolveQuotaGroupForModel }
export type { GroupedQuotaEntry, QuotaGroupMatch }

export function bucketPercentage(bucket: QuotaBucket): number | undefined {
  if (typeof bucket.remainingPct === 'number' && Number.isFinite(bucket.remainingPct)) {
    return Math.max(0, Math.min(100, bucket.remainingPct))
  }
  if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
    return Math.max(0, Math.min(100, bucket.remainingFraction * 100))
  }
  return undefined
}

export function bucketRemainingAmount(bucket: QuotaBucket): number | undefined {
  if (typeof bucket.remainingAmount === 'number' && Number.isFinite(bucket.remainingAmount) && bucket.remainingAmount >= 0) {
    return bucket.remainingAmount
  }
  return undefined
}

function formatRemainingAmount(amount: number): string {
  return Number.isInteger(amount) ? String(amount) : String(Math.round(amount * 100) / 100)
}

export function formatBucketValue(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  if (bucket.disabled) return t('quota.disabled')
  const pct = bucketPercentage(bucket)
  if (pct !== undefined) return `${Math.round(pct)}%`
  const amount = bucketRemainingAmount(bucket)
  if (amount !== undefined) return t('quota.remainingCount', { n: formatRemainingAmount(amount) })
  return t('quota.unknown')
}

export function windowLabel(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  const win = bucket.window?.toLowerCase()
  if (win === '5h' || /five\s*hour|5\s*h/i.test(bucket.name)) return t('quota.window5h')
  if (win === 'weekly' || win === '7d' || /week/i.test(bucket.name)) return t('quota.windowWeekly')
  return bucket.name || t('quota.windowDefault')
}

function resetCountdown(resetTime: string | undefined, t: TranslateFn): string {
  if (!resetTime) return ''
  const target = Date.parse(resetTime)
  if (!Number.isFinite(target)) return resetTime
  const diffMs = target - Date.now()
  if (diffMs <= 0) return t('quota.resetSoon')
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return t('quota.resetMin', { m: minutes })
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin > 0 ? t('quota.resetHourMin', { h: hours, m: remMin }) : t('quota.resetHour', { h: hours })
  const days = Math.floor(hours / 24)
  return t('quota.resetDayHour', { d: days, h: hours % 24 })
}

/**
 * 将后端返回的额度组按预设家族聚合，同时保留未命中预设家族的原始组（绝不静默丢弃）。
 */
export function groupedQuotas(
  data: QuotaSnapshot | null | undefined,
  t: TranslateFn = DEFAULT_T,
): GroupedQuotaEntry[] {
  return groupQuotaEntries(data, t('quota.otherGroup'))
}

/**
 * SWR 合并额度更新：新快照成功时完整替换；刷新失败但已有上次成功数据时，保留原有额度分组与进度条，
 * 仅附带错误提示，避免偶发抖动把界面清空成空白报错。
 */
export function mergeQuotaUpdate(prev: QuotaSnapshot | null, next: QuotaSnapshot): QuotaSnapshot {
  if (next.status === 'ok') return next
  if (prev && prev.status === 'ok' && prev.groups.length > 0) {
    return {
      ...prev,
      ...(next.error ? { error: next.error } : {}),
    }
  }
  return next
}

export function QuotaDetails({
  data,
  t = DEFAULT_T,
}: {
  data: QuotaSnapshot | null
  t?: TranslateFn
}) {
  const groups = groupedQuotas(data, t)
  const verificationUrl = data?.error?.verificationUrl?.startsWith(SAFE_VERIFICATION_PREFIX)
    ? data.error.verificationUrl
    : undefined
  return (
    <div style={{ display: 'grid', gap: '10px' }}>
      {data?.error?.message ? (
        <Notice kind="error">
          <div style={{ display: 'grid', gap: '6px' }}>
            <span>{data.error.message}</span>
            {verificationUrl ? (
              <a
                href={verificationUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ fontWeight: 600, textDecoration: 'underline' }}
              >
                {t('quota.openVerification')}
              </a>
            ) : null}
          </div>
        </Notice>
      ) : null}
      {groups.length > 0 ? (
        groups.map((group) => (
          <section key={group.key} aria-label={group.name} style={{ display: 'grid', gap: '6px' }}>
            <strong style={{ fontSize: '12px' }}>{group.name}</strong>
            {group.buckets.length > 0 ? (
              <div style={{ display: 'grid', gap: '6px' }}>
                {group.buckets.map((bucket, idx) => {
                  const pct = bucketPercentage(bucket)
                  const amount = bucketRemainingAmount(bucket)
                  const value = formatBucketValue(bucket, t)
                  const showBar = pct !== undefined || bucket.disabled || amount === undefined
                  return (
                    <div key={`${group.key}-${idx}`} style={{ display: 'grid', gap: '3px' }}>
                      <KeyValueRow label={windowLabel(bucket, t)} value={value} />
                      {showBar ? (
                        <QuotaProgressBar
                          pct={pct}
                          disabled={bucket.disabled}
                          label={`${group.name} ${windowLabel(bucket, t)}${t('quota.remainingSuffix')}`}
                        />
                      ) : null}
                      {bucket.resetTime || bucket.disabled ? (
                        <div className="dpui-field-desc">
                          {bucket.disabled ? (bucket.description ?? t('quota.disabledWindow')) : resetCountdown(bucket.resetTime, t)}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : (
              <span className="dpui-field-desc">{t('quota.noBuckets')}</span>
            )}
          </section>
        ))
      ) : data?.status !== 'error' ? (
        <span className="dpui-field-desc">{data ? t('quota.noData') : t('quota.loadingQuota')}</span>
      ) : null}
    </div>
  )
}

export interface ModelDirectoryStoreLike {
  subscribe(listener: () => void): () => void
  getSnapshot(): { current?: { provider?: string; model?: string } } | undefined
}

export function AgYQuotaPill({
  store,
  api,
  remote,
  locale,
  useDocumentPortal,
  useDocumentViewport,
}: {
  store: ModelDirectoryStoreLike
  api: AntigravityClientApi
  remote?: ClientContextLike['remote']
  locale?: ClientLocaleServiceLike
  useDocumentPortal?: () => DocumentPortalComponent
  useDocumentViewport?: () => DocumentViewport
}) {
  const DocumentPortal = useDocumentPortal?.()
  const viewport = useDocumentViewport?.()
  const t = useClientTranslator(locale)
  const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const isAcp = snapshot?.current?.provider === PROVIDER_ID
  const model = snapshot?.current?.model
  const [pillEnabled, setPillEnabled] = React.useState<boolean | null>(() => {
    const cached = api.getComposerQuotaVisible()
    if (cached !== undefined) return cached
    return typeof remote?.settings?.describe === 'function' ? null : true
  })
  const [data, setData] = React.useState<QuotaSnapshot | null>(() => api.getCachedCurrentQuota())
  const [refreshing, setRefreshing] = React.useState(false)
  const loadRef = React.useRef<((force: boolean) => Promise<void>) | undefined>(undefined)

  // 同步「显示输入框额度药丸」热更新开关；未读取到前不触发药丸渲染与轮询，关闭后立即停止后台定时器。
  React.useEffect(() => {
    let alive = true
    let syncSeq = 0
    const offLocal = api.subscribeComposerQuotaVisible((visible) => {
      // 本地保存已确认最新状态：递增 syncSeq 使早先在途的 settings.describe() 失效，防止乱序回写旧值。
      syncSeq += 1
      if (alive) setPillEnabled(visible)
    })
    const syncFromSettings = async () => {
      const seq = ++syncSeq
      if (typeof remote?.settings?.describe !== 'function') {
        if (alive && seq === syncSeq) setPillEnabled(true)
        return
      }
      try {
        const doc = unwrapEnvelope(await remote.settings.describe()) as {
          namespaces?: SettingsNamespaceLike[]
        } | undefined
        if (!alive || seq !== syncSeq) return
        const ns = matchSettingsNamespace(doc?.namespaces)
        const visible = ns?.value?.showComposerQuota !== false
        api.setComposerQuotaVisible(visible)
        setPillEnabled(visible)
      } catch {
        // 设置接口瞬时异常时回退默认显示，避免误隐藏。
        if (alive && seq === syncSeq) setPillEnabled((prev) => (prev === null ? true : prev))
      }
    }
    void syncFromSettings()
    const offSettings = remote?.$on?.('settings/document-updated', (ns) => {
      if (!ns || ns === SETTINGS_ENTRY_ID || ns.endsWith(`:${SETTINGS_ENTRY_ID}`)) {
        void syncFromSettings()
      }
    })
    return () => {
      alive = false
      offLocal()
      if (typeof offSettings === 'function') offSettings()
    }
  }, [api, remote])

  // 同账号下切模型不重发 RPC：单次快照已含所有额度组，仅前端切换展示分组。
  React.useEffect(() => {
    if (!isAcp || pillEnabled !== true) return
    let alive = true
    let lastAttemptAt = 0
    let loadSeq = 0
    const cached = api.getCachedCurrentQuota()
    setData(cached)
    const load = async (force: boolean) => {
      const seq = ++loadSeq
      lastAttemptAt = Date.now()
      if (alive && force) setRefreshing(true)
      try {
        const value = await api.readCurrentQuota({ force })
        if (alive && seq === loadSeq) setData((prev) => mergeQuotaUpdate(prev, value))
      } catch (error) {
        if (alive && seq === loadSeq) {
          const failure: QuotaSnapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: { code: 'request-failed', message: error instanceof Error ? error.message : String(error) },
          }
          setData((prev) => mergeQuotaUpdate(prev, failure))
        }
      } finally {
        if (alive && seq === loadSeq) setRefreshing(false)
      }
    }
    const isPageHidden = (): boolean =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
    loadRef.current = load
    void load(false)
    const offQuota = api.subscribeCurrentQuota((next) => { if (alive) setData(next) })
    const offAccount = api.subscribeAccountChanged(() => {
      loadSeq += 1
      if (alive) setRefreshing(false)
      // 无论新账号有无缓存都要先同步（无缓存时置 null），防止切到未登录账号时药丸继续串显旧账号额度。
      if (alive) setData(api.getCachedCurrentQuota())
      void load(false)
    })
    const timer = setInterval(() => {
      if (!isPageHidden()) void load(false)
    }, POLL_INTERVAL_MS)
    const onVisibilityChange = () => {
      if (!isPageHidden() && Date.now() - lastAttemptAt >= POLL_INTERVAL_MS) {
        void load(false)
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      alive = false
      loadRef.current = undefined
      setRefreshing(false)
      offQuota()
      offAccount()
      clearInterval(timer)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [api, isAcp, pillEnabled])

  if (!isAcp || pillEnabled !== true) return null

  const groups = groupedQuotas(data, t)
  const activeModel = model ?? data?.requestedModel
  const matched = resolveQuotaGroupForModel(groups, activeModel)
  const group = matched?.group
  const buckets = group?.buckets ?? []
  const usable = buckets.filter((b) => !b.disabled && bucketPercentage(b) !== undefined)
  const worst = usable.length > 0 ? Math.min(...usable.map((b) => bucketPercentage(b)!)) : undefined
  const counted = buckets.filter((b) => !b.disabled && bucketRemainingAmount(b) !== undefined)
  const worstCount = counted.length > 0 ? Math.min(...counted.map((b) => bucketRemainingAmount(b)!)) : undefined
  const failed = data?.status === 'error'
  const familyName = group?.name
    ?? (activeModel ? modelDisplayGroup(activeModel, t('quota.windowDefault')).name : t('quota.windowDefault'))
  const value = failed
    ? t('quota.readFailed')
    : !data
      ? t('quota.reading')
      : !group
        ? t('quota.unknown')
        : worst !== undefined
          ? `${Math.round(worst)}%`
          : worstCount !== undefined
            ? t('quota.remainingCount', { n: formatRemainingAmount(worstCount) })
            : (buckets.some((b) => b.disabled) ? t('quota.disabled') : t('quota.unknown'))
  const tone = failed
    ? 'error'
    : worst !== undefined
      ? resolveQuotaTone(worst)
      : worstCount !== undefined
        ? resolveQuotaTone(worstCount === 0 ? 0 : 100)
        : resolveQuotaTone(undefined)
  const fallbackSuffix = matched?.matchKind === 'family-fallback' ? ` (${t('quota.fallbackHint')})` : ''
  const label = failed
    ? `${familyName} ${t('quota.readFailed')}${data?.error?.message ? `：${data.error.message}` : ''}`
    : `${familyName}${fallbackSuffix} ${value}${buckets.length ? ` · ${buckets.map((b) => `${windowLabel(b, t)} ${formatBucketValue(b, t)}`).join(' · ')}` : ''}`

  return (
    <ComposerQuotaPill
      className="antigravity-usage-pill"
      portal={DocumentPortal}
      viewport={viewport}
      label={familyName}
      value={value}
      ariaLabel={label}
      title={label}
      tone={tone}
      miniBars={buckets
        .filter((bucket) => bucket.disabled || bucketPercentage(bucket) !== undefined)
        .map((bucket) => ({
          pct: bucketPercentage(bucket),
          disabled: bucket.disabled,
          label: `${familyName} ${windowLabel(bucket, t)}${t('quota.remainingSuffix')}`,
        }))}
      popoverTitle={data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('quota.popoverTitle')}
      popoverAriaLabel={t('quota.popoverTitle')}
      onRefresh={() => { void loadRef.current?.(true) }}
      refreshing={refreshing}
      refreshLabel={t('quota.refresh')}
      refreshingLabel={t('accounts.refreshing')}
      closeLabel={t('quota.close')}
    >
      <QuotaDetails data={data} t={t} />
    </ComposerQuotaPill>
  )
}
