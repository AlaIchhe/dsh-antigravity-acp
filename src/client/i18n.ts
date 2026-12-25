/**
 * Web Client 国际化支持：直接以 `locale/zh.json` 与 `locale/en.json` 为唯一词典来源，
 * 接入宿主 `ctx.get('locale')` 服务；宿主未提供 locale 服务时默认回退中文。
 */
import type { UiMessages } from 'dsh-provider-ui'
import React from 'react'
import enLocale from '../../locale/en.json' with { type: 'json' }
import zhLocale from '../../locale/zh.json' with { type: 'json' }
import type { LocalizedMessageFields } from '../shared/rpc-contract.js'

export const CLIENT_LOCALE_NS = 'dsh-bundle-antigravity-acp'

export interface ClientLocaleServiceLike {
  getSnapshot(): { active: string; revision: number }
  subscribe(fn: () => void): () => void
  register(ns: string, locale: string, dict: Record<string, string>): () => void
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
}

export const CLIENT_LOCALE_ZH: Record<string, string> = zhLocale.ui
export const CLIENT_LOCALE_EN: Record<string, string> = enLocale.ui

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

function formatTemplate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    params[name] === undefined ? `{${name}}` : String(params[name]),
  )
}

export function createStaticTranslator(lang: 'zh' | 'en' = 'zh'): TranslateFn {
  const dict = lang === 'en' ? CLIENT_LOCALE_EN : CLIENT_LOCALE_ZH
  return (key, params) => formatTemplate(dict[key] ?? CLIENT_LOCALE_ZH[key] ?? key, params)
}

export function resolveLocalizedMessage(
  t: TranslateFn,
  payload: (LocalizedMessageFields & { message?: string }) | undefined,
  fallback?: string,
): string | undefined {
  if (payload?.messageKey) {
    const translated = t(payload.messageKey, payload.messageParams)
    if (translated && translated !== payload.messageKey) return translated
  }
  return payload?.message ?? fallback
}

const DEFAULT_SYSTEM_ACCOUNT_ALIAS = '主账号（系统登录）'

export function resolveAccountDisplayAlias(
  account: { readonly system: boolean; readonly alias: string },
  t: TranslateFn,
): string {
  if (account.system && account.alias === DEFAULT_SYSTEM_ACCOUNT_ALIAS) {
    return t('accounts.systemAccountAlias')
  }
  return account.alias
}

export function registerClientLocales(locale: ClientLocaleServiceLike | undefined): () => void {
  if (!locale) return () => undefined
  const disposers: Array<() => void> = []
  for (const [lang, dict] of [
    ['zh', CLIENT_LOCALE_ZH],
    ['en', CLIENT_LOCALE_EN],
  ] as const) {
    try {
      disposers.push(locale.register(CLIENT_LOCALE_NS, lang, dict))
    } catch {
      // HMR 热重载旧实例尚未释放时忽略重复注册冲突
    }
  }
  return () => {
    for (const dispose of disposers) dispose()
  }
}

export function buildProviderUiMessages(t: TranslateFn): UiMessages {
  return {
    showSecret: t('accounts.showToken'),
    hideSecret: t('accounts.hideToken'),
    copy: t('ui.copy'),
    copied: t('accounts.copied'),
    copyFailed: t('accounts.copyFailed'),
    confirm: t('ui.confirm'),
    close: t('quota.close'),
    dismiss: t('ui.dismiss'),
    save: t('ui.save'),
    discard: t('settings.discard'),
    saving: t('settings.saving'),
    unsavedChanges: t('ui.unsavedChanges'),
    refresh: t('quota.refresh'),
    refreshing: t('accounts.refreshing'),
    retry: t('ui.retry'),
    settings: t('ui.settings'),
    searchModels: t('models.searchPlaceholder'),
    noModels: t('models.empty'),
    noMatches: t('ui.noMatches'),
    clear: t('ui.clear'),
    enableAll: t('models.selectAll'),
    disableAll: t('models.selectNone'),
    enabled: t('ui.enabled'),
    enabledOnly: t('ui.enabledOnly'),
    matched: t('ui.matched'),
    stale: t('ui.stale'),
    unavailable: t('ui.unavailable'),
    disabled: t('quota.disabled'),
  }
}

export function resolveClientLocaleTag(locale?: ClientLocaleServiceLike): string | undefined {
  const active = locale?.getSnapshot()?.active?.trim()
  return active ? active : undefined
}

export function resolveProviderUiMessages(locale?: ClientLocaleServiceLike): UiMessages {
  const active = locale?.getSnapshot()?.active ?? 'zh'
  const lang = active.toLowerCase().startsWith('en') ? 'en' : 'zh'
  const fallback = createStaticTranslator(lang)
  const bound = locale?.bind(CLIENT_LOCALE_NS)
  const t: TranslateFn = (key, params) => {
    if (bound) {
      const translated = bound(key, params)
      if (translated && translated !== key) return formatTemplate(translated, params)
    }
    return fallback(key, params)
  }
  return buildProviderUiMessages(t)
}

function resolveLangFromSnapshot(snapshotKey: string): 'zh' | 'en' {
  const active = snapshotKey.split(':')[0] ?? 'zh'
  return active.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

export function useClientLocaleTag(locale?: ClientLocaleServiceLike): string | undefined {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (locale ? locale.subscribe(onStoreChange) : () => undefined),
    [locale],
  )
  const getSnapshot = React.useCallback(() => resolveClientLocaleTag(locale), [locale])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useClientTranslator(locale?: ClientLocaleServiceLike): TranslateFn {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (locale ? locale.subscribe(onStoreChange) : () => undefined),
    [locale],
  )
  const getSnapshot = React.useCallback(() => {
    if (!locale) return 'zh:0'
    const snap = locale.getSnapshot()
    return `${snap.active}:${snap.revision}`
  }, [locale])

  const snapshotKey = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return React.useMemo(() => {
    const lang = resolveLangFromSnapshot(snapshotKey)
    const fallback = createStaticTranslator(lang)
    const bound = locale?.bind(CLIENT_LOCALE_NS)
    return (key, params) => {
      if (bound) {
        const translated = bound(key, params)
        if (translated && translated !== key) return formatTemplate(translated, params)
      }
      return fallback(key, params)
    }
  }, [locale, snapshotKey])
}
