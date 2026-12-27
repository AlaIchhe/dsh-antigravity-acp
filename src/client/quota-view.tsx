/**
 * 账号卡片、模型菜单、输入框额度药丸共享的额度展示。
 *
 * - 保留未知额度组（不静默丢弃），支持前端切模型零重复请求；
 * - 额度药丸由 `registerComposerQuotaSlot` 自动桥接 `UiContext`（portal / viewport / theme / mobile），
 *   开启 `compact="auto"` 在移动端窄输入框自动收起文字保留圆点与进度条；
 * - 浮层使用 `showClose={false}` + `refreshPlacement="header"`，在 `pluginNavigation` 可用时
 *   提供页脚「设置」快捷入口一键跳转插件配置页。
 */

import {
  type ComposerQuotaMiniBar,
  ComposerQuotaPill,
  KeyValueRow,
  Notice,
  QuotaGrid,
  QuotaGroup,
  QuotaProgressBar,
  resolveQuotaTone,
  Stack,
  Text,
  UiProvider,
} from 'dsh-provider-ui'
import React from 'react'
import {
  type GroupedQuotaEntry,
  groupedQuotas as groupQuotaEntries,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
} from '../shared/model-groups.js'
import { PROVIDER_ID, type QuotaBucket, type QuotaSnapshot } from '../shared/rpc-contract.js'
import { mergeQuotaUpdate, useComposerQuotaVisibility, useQuotaSnapshot } from './hooks.js'
import {
  buildProviderUiMessages,
  type ClientLocaleServiceLike,
  createStaticTranslator,
  resolveLocalizedMessage,
  type TranslateFn,
  useClientLocaleTag,
  useClientTranslator,
} from './i18n.js'
import type { AntigravityClientApi, ClientContextLike } from './remote.js'

const POLL_INTERVAL_MS = 300_000
const DEFAULT_T = createStaticTranslator('zh')
const SAFE_VERIFICATION_PREFIX = 'https://accounts.google.com/v3/signin/continue?'

export { mergeQuotaUpdate }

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
  if (
    typeof bucket.remainingAmount === 'number' &&
    Number.isFinite(bucket.remainingAmount) &&
    bucket.remainingAmount >= 0
  ) {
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
  if (hours < 24)
    return remMin > 0 ? t('quota.resetHourMin', { h: hours, m: remMin }) : t('quota.resetHour', { h: hours })
  const days = Math.floor(hours / 24)
  return t('quota.resetDayHour', { d: days, h: hours % 24 })
}

export function groupedQuotas(data: QuotaSnapshot | null | undefined, t: TranslateFn = DEFAULT_T): GroupedQuotaEntry[] {
  return groupQuotaEntries(data, t('quota.otherGroup'))
}

function isSafeVerificationUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith(SAFE_VERIFICATION_PREFIX)
}

function QuotaErrorNotice({ error, t }: { error: NonNullable<QuotaSnapshot['error']>; t: TranslateFn }) {
  const message = resolveLocalizedMessage(t, error) ?? error.message
  return (
    <Notice kind="error">
      <Stack gap="4px">
        <span>{message}</span>
        {isSafeVerificationUrl(error.verificationUrl) ? (
          <a href={error.verificationUrl} target="_blank" rel="noreferrer noopener">
            {t('quota.openVerification')}
          </a>
        ) : null}
      </Stack>
    </Notice>
  )
}

export function QuotaDetails({ data, t = DEFAULT_T }: { data: QuotaSnapshot | null | undefined; t?: TranslateFn }) {
  if (!data || (data.status === 'loading' && data.groups.length === 0)) {
    return (
      <Text size="xs" tone="muted">
        {t('quota.loadingQuota')}
      </Text>
    )
  }
  const groups = groupedQuotas(data, t)
  if (data.status === 'error' && groups.length === 0) {
    if (data.error?.code === 'account-missing' || data.error?.code === 'gateway-unsupported') {
      const message = resolveLocalizedMessage(t, data.error) ?? data.error.message
      return (
        <Text size="xs" tone="muted">
          {message}
        </Text>
      )
    }
    if (data.error) return <QuotaErrorNotice error={data.error} t={t} />
    return <Notice kind="error">{t('quota.readFailed')}</Notice>
  }
  if (groups.length === 0) {
    return (
      <Text size="xs" tone="muted">
        {t('quota.noData')}
      </Text>
    )
  }
  return (
    <Stack gap="10px">
      {data.status === 'error' && data.error ? <QuotaErrorNotice error={data.error} t={t} /> : null}
      <QuotaGrid>
        {groups.map((group) => (
          <QuotaGroup key={group.key} title={group.name}>
            {group.buckets.length === 0 ? (
              <Text size="xs" tone="muted">
                {t('quota.noBuckets')}
              </Text>
            ) : (
              group.buckets.map((bucket) => {
                const pct = bucketPercentage(bucket)
                const amount = bucketRemainingAmount(bucket)
                const countdown = resetCountdown(bucket.resetTime, t)
                const valueText = formatBucketValue(bucket, t)
                if (pct === undefined && !bucket.disabled && amount !== undefined) {
                  return (
                    <KeyValueRow
                      key={`${group.key}:${bucket.name}`}
                      label={windowLabel(bucket, t)}
                      value={countdown ? `${valueText} · ${countdown}` : valueText}
                    />
                  )
                }
                return (
                  <QuotaProgressBar
                    key={`${group.key}:${bucket.name}`}
                    size="sm"
                    label={windowLabel(bucket, t)}
                    valueText={valueText}
                    subtitle={bucket.disabled ? t('quota.disabledWindow') : countdown || undefined}
                    percent={pct ?? null}
                    disabled={bucket.disabled}
                  />
                )
              })
            )}
          </QuotaGroup>
        ))}
      </QuotaGrid>
    </Stack>
  )
}

/** 对齐 DSH `dsh-client-ui-model-selection` 的 `SnapshotStore<ModelDirectoryState>` 契约。 */
export interface ModelDirectorySnapshotLike {
  readonly current?: { readonly provider?: string; readonly model?: string } | null
}

export interface ModelDirectoryStoreLike {
  getSnapshot(): ModelDirectorySnapshotLike | undefined
  subscribe(listener: () => void): () => void
}

const NOOP_SUBSCRIBE = () => () => undefined
const EMPTY_DIRECTORY_SNAPSHOT: ModelDirectorySnapshotLike | undefined = undefined

export function useSelectedModel(store?: ModelDirectoryStoreLike): { provider?: string; model?: string } {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (store ? store.subscribe(onStoreChange) : NOOP_SUBSCRIBE()),
    [store],
  )
  const getSelectionKey = React.useCallback(() => {
    const current = store ? store.getSnapshot()?.current : EMPTY_DIRECTORY_SNAPSHOT?.current
    return `${current?.provider ?? ''}\0${current?.model ?? ''}`
  }, [store])
  const selectionKey = React.useSyncExternalStore(subscribe, getSelectionKey, getSelectionKey)
  const sep = selectionKey.indexOf('\0')
  const provider = sep > 0 ? selectionKey.slice(0, sep) : undefined
  const model = sep >= 0 && sep + 1 < selectionKey.length ? selectionKey.slice(sep + 1) : undefined
  return { provider, model }
}

export interface ModelQuotaSummary {
  readonly groups: GroupedQuotaEntry[]
  readonly matched: ReturnType<typeof resolveQuotaGroupForModel>
  readonly group: GroupedQuotaEntry | undefined
  readonly buckets: QuotaBucket[]
  readonly worst: number | undefined
  readonly worstCount: number | undefined
  readonly failed: boolean
  readonly stale: boolean
  readonly unavailable: boolean
  readonly loading: boolean
  readonly familyName: string
  readonly value: string
  readonly tone: ReturnType<typeof resolveQuotaTone> | 'error'
}

export function summarizeModelQuota(
  data: QuotaSnapshot | null | undefined,
  model: string | undefined,
  t: TranslateFn = DEFAULT_T,
): ModelQuotaSummary {
  const groups = groupedQuotas(data, t)
  const activeModel = model ?? data?.requestedModel
  const matched = resolveQuotaGroupForModel(groups, activeModel)
  const group = matched?.group
  const buckets = group?.buckets ?? []
  const usable = buckets.filter((b) => !b.disabled && bucketPercentage(b) !== undefined)
  const worst = usable.length > 0 ? Math.min(...usable.map((b) => bucketPercentage(b)!)) : undefined
  const counted = buckets.filter((b) => !b.disabled && bucketRemainingAmount(b) !== undefined)
  const worstCount = counted.length > 0 ? Math.min(...counted.map((b) => bucketRemainingAmount(b)!)) : undefined
  const accountMissing = data?.status === 'error' && data.error?.code === 'account-missing'
  const gatewayUnsupported = data?.status === 'error' && data.error?.code === 'gateway-unsupported'
  const failed = data?.status === 'error' && !accountMissing && !gatewayUnsupported
  const stale = failed && groups.length > 0
  const unavailable = (failed || accountMissing || gatewayUnsupported) && groups.length === 0
  const loading = !data || (data.status === 'loading' && groups.length === 0)
  const familyName =
    group?.name ??
    (activeModel ? modelDisplayGroup(activeModel, t('quota.windowDefault')).name : t('quota.windowDefault'))

  const value = accountMissing
    ? t('quota.notSignedIn')
    : gatewayUnsupported
      ? t('quota.gatewayMode')
      : failed
        ? t('quota.readFailed')
        : loading
          ? t('quota.reading')
          : !group
            ? t('quota.unknown')
            : worst !== undefined
              ? `${Math.round(worst)}%`
              : worstCount !== undefined
                ? t('quota.remainingCount', { n: formatRemainingAmount(worstCount) })
                : buckets.some((b) => b.disabled)
                  ? t('quota.disabled')
                  : t('quota.unknown')

  const tone =
    accountMissing || gatewayUnsupported
      ? resolveQuotaTone(undefined)
      : failed
        ? 'error'
        : worst !== undefined
          ? resolveQuotaTone(worst)
          : worstCount !== undefined
            ? resolveQuotaTone(worstCount === 0 ? 0 : 100)
            : resolveQuotaTone(undefined)

  return {
    groups,
    matched,
    group,
    buckets,
    worst,
    worstCount,
    failed,
    stale,
    unavailable,
    loading,
    familyName,
    value,
    tone,
  }
}

export function AgYQuotaPill({
  store,
  api,
  remote,
  locale,
  onOpenSettings,
  paused = false,
}: {
  store?: ModelDirectoryStoreLike
  api: AntigravityClientApi
  remote?: ClientContextLike['remote']
  locale?: ClientLocaleServiceLike
  onOpenSettings?: () => void
  paused?: boolean
}) {
  const t = useClientTranslator(locale)
  const localeTag = useClientLocaleTag(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const { provider, model } = useSelectedModel(store)
  const isAcp = provider === PROVIDER_ID
  const pillEnabled = useComposerQuotaVisibility(remote, api, isAcp)
  const { data, refreshing, refresh } = useQuotaSnapshot({
    api,
    enabled: isAcp && pillEnabled === true && !paused,
    pollIntervalMs: POLL_INTERVAL_MS,
  })

  if (!isAcp || pillEnabled !== true) return null

  const { matched, buckets, worst, worstCount, failed, stale, unavailable, familyName, value, tone } =
    summarizeModelQuota(data, model, t)

  const fallbackSuffix = matched?.matchKind === 'family-fallback' ? ` (${t('quota.fallbackHint')})` : ''
  const errorText = resolveLocalizedMessage(t, data?.error)
  const ariaLabel = failed
    ? `${familyName} ${t('quota.readFailed')}${errorText ? `${t('quota.separator')}${errorText}` : ''}`
    : `${familyName}${fallbackSuffix} ${value}${buckets.length ? ` · ${buckets.map((b) => `${windowLabel(b, t)} ${formatBucketValue(b, t)}`).join(' · ')}` : ''}`

  const miniBars: ComposerQuotaMiniBar[] | undefined =
    !unavailable && buckets.length > 0
      ? buckets.map((bucket) => {
          const pct = bucketPercentage(bucket)
          const amount = bucketRemainingAmount(bucket)
          const barPercent = pct !== undefined ? pct : amount !== undefined ? (amount === 0 ? 0 : 100) : null
          return {
            percent: barPercent,
            disabled: bucket.disabled,
            label: windowLabel(bucket, t),
          }
        })
      : undefined

  return (
    <UiProvider locale={localeTag} messages={uiMessages}>
      <ComposerQuotaPill
        className="antigravity-usage-pill"
        label={`${familyName} · ${value}`}
        title={data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('quota.popoverTitle')}
        ariaLabel={ariaLabel}
        percent={worst ?? (worstCount !== undefined ? (worstCount === 0 ? 0 : 100) : null)}
        miniBars={miniBars}
        tone={tone}
        stale={stale}
        unavailable={unavailable}
        compact="auto"
        showClose={false}
        refreshPlacement="header"
        onRefresh={() => {
          void refresh(true)
        }}
        refreshing={refreshing}
        refreshLabel={t('quota.refresh')}
        onOpenSettings={onOpenSettings}
        settingsLabel={t('ui.settings')}
      >
        <QuotaDetails data={data} t={t} />
      </ComposerQuotaPill>
    </UiProvider>
  )
}
