/**
 * DSH 模型选择器扩展：`conversation.input.model.options` + `conversation.input.model.pane`。
 *
 * 严格遵循 DSH 0.3.x / 0.4.x 真实契约（`ModelSelect.tsx` / `slots.ts`）：
 * - 根菜单入口仅在当前会话选中 `antigravity-acp` 时渲染，避免打扰其他提供方；
 * - 根菜单入口直接返回 `<button type="button" role="menuitem" data-model-menu-pane={MODEL_MENU_PANE_KEY}>`
 *   （`registerModelMenuOptionSlot` 无包裹 DOM），满足方向键/Tab 导航与子面板退出后的焦点还原；
 * - 根菜单仅同步读取客户端已缓存的额度快照，绝不在每次打开模型菜单时触发额外 RPC；
 * - 钻入子面板后按需拉取账号列表并订阅 `watchEvents` 与 SWR 额度，支持一键切换账号、手动刷新额度与宿主 toast 错误提示。
 */
import {
  Button,
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  Notice,
  Row,
  Stack,
  Tag,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../shared/guards.js'
import { type AccountsResult, PROVIDER_ID, type QuotaSnapshot } from '../shared/rpc-contract.js'
import { mergeQuotaUpdate, useQuotaSnapshot } from './hooks.js'
import { type ClientLocaleServiceLike, useClientTranslator } from './i18n.js'
import { type ModelDirectoryStoreLike, QuotaDetails, summarizeModelQuota, useSelectedModel } from './quota-view.js'
import type { AntigravityClientApi } from './remote.js'

export const MODEL_MENU_PANE_KEY = 'antigravity-account-quota' as const

const MENU_CELL_STYLE: React.CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
  gap: '6px',
  width: '100%',
  minWidth: '100%',
  height: '34px',
  padding: '0 8px',
  borderRadius: 'var(--dsw-radius-md)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: '20px',
  fontWeight: 400,
  textAlign: 'left',
}

const MENU_CELL_LABEL_STYLE: React.CSSProperties = {
  flex: '0 0 auto',
  whiteSpace: 'nowrap',
}

const MENU_CELL_VALUE_STYLE: React.CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  textAlign: 'right',
  color: 'var(--dsw-alias-label-tertiary)',
  fontSize: '12px',
}

const ACCOUNT_ROW_STYLE: React.CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
  gap: '8px',
  width: '100%',
  minWidth: 0,
  minHeight: '34px',
  padding: '5px 7px',
  borderRadius: 'var(--dsw-radius-md)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: '13px',
  lineHeight: '18px',
  fontWeight: 400,
  textAlign: 'left',
}

const ACCOUNT_COPY_STYLE: React.CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  flexDirection: 'column',
  minWidth: 0,
}

const TRUNCATE_STYLE: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const SECTION_TITLE_STYLE: React.CSSProperties = {
  fontSize: '11px',
  lineHeight: '16px',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-tertiary)',
}

const DIVIDER_STYLE: React.CSSProperties = {
  height: '1px',
  background: 'var(--dsw-alias-border-l1)',
  margin: '2px 0',
}

const CHECK_WRAP_STYLE: React.CSSProperties = {
  display: 'grid',
  placeItems: 'center',
  flex: '0 0 14px',
  color: 'var(--dsw-alias-label-primary)',
}

function ChevronRightIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      style={{ flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)' }}
    >
      <path
        d="M4.5 2.5L8 6L4.5 9.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M2.75 7.25L5.75 10.25L11.25 3.75"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function useCachedQuotaSnapshot(api: AntigravityClientApi, active: boolean): QuotaSnapshot | null {
  const [data, setData] = React.useState<QuotaSnapshot | null>(() => api.getCachedCurrentQuota())

  React.useEffect(() => {
    if (!active) return
    setData(api.getCachedCurrentQuota())
    const offQuota = api.subscribeCurrentQuota((next) => {
      setData((prev) => mergeQuotaUpdate(prev, next))
    })
    const offAccount = api.subscribeAccountChanged(() => {
      setData(api.getCachedCurrentQuota())
    })
    return () => {
      offQuota()
      offAccount()
    }
  }, [api, active])

  return data
}

function toneColor(tone: ReturnType<typeof summarizeModelQuota>['tone']): string {
  if (tone === 'error') return 'var(--dsw-alias-state-error-primary, var(--dpui-error))'
  if (tone === 'warn') return 'var(--dsw-alias-state-warn-primary, var(--dpui-warn))'
  return 'var(--dsw-alias-label-tertiary)'
}

export function AgYModelMenuOption({
  openPane,
  store,
  api,
  locale,
}: Pick<DshModelMenuOptionsSlotProps, 'openPane'> & {
  store?: ModelDirectoryStoreLike
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const { provider, model } = useSelectedModel(store)
  const isAcp = provider === PROVIDER_ID
  const cachedQuota = useCachedQuotaSnapshot(api, isAcp)

  if (!isAcp) return null

  let summaryText = ''
  let summaryColor = 'var(--dsw-alias-label-tertiary)'
  if (cachedQuota && cachedQuota.groups.length > 0) {
    const summary = summarizeModelQuota(cachedQuota, model, t)
    if (summary.group) {
      summaryText = summary.value
      summaryColor = toneColor(summary.tone)
    }
  }

  return (
    <button
      type="button"
      role="menuitem"
      data-model-menu-pane={MODEL_MENU_PANE_KEY}
      className="dp2-button antigravity-model-menu-option"
      data-variant="ghost"
      style={MENU_CELL_STYLE}
      onClick={() => {
        openPane({ key: MODEL_MENU_PANE_KEY, title: t('modelMenu.paneTitle') })
      }}
    >
      <span style={MENU_CELL_LABEL_STYLE}>{t('modelMenu.optionLabel')}</span>
      {summaryText ? <span style={{ ...MENU_CELL_VALUE_STYLE, color: summaryColor }}>{summaryText}</span> : null}
      <ChevronRightIcon />
    </button>
  )
}

export function AgYModelMenuPane({
  locked,
  reportFailure,
  api,
  locale,
  onOpenSettings,
}: Pick<DshModelMenuPaneSlotProps, 'locked' | 'reportFailure'> & {
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
  onOpenSettings?: () => void
}) {
  const t = useClientTranslator(locale)
  const [accountsState, setAccountsState] = React.useState<AccountsResult | null>(null)
  const [loadingAccounts, setLoadingAccounts] = React.useState(true)
  const [accountsError, setAccountsError] = React.useState<string | null>(null)
  const [switchingId, setSwitchingId] = React.useState<string | null>(null)
  const aliveRef = React.useRef(true)
  const reqSeqRef = React.useRef(0)
  const initialFocusDoneRef = React.useRef(false)
  const initialFocusBtnRef = React.useRef<HTMLButtonElement | null>(null)

  const {
    data: quota,
    refreshing,
    refresh,
  } = useQuotaSnapshot({
    api,
    enabled: true,
  })

  const loadAccounts = React.useCallback(async () => {
    const seq = ++reqSeqRef.current
    try {
      const next = await api.listAccounts()
      if (!aliveRef.current || seq !== reqSeqRef.current) return
      setAccountsState(next)
      setAccountsError(null)
    } catch (error) {
      if (!aliveRef.current || seq !== reqSeqRef.current) return
      setAccountsError(errorMessage(error))
    } finally {
      if (aliveRef.current && seq === reqSeqRef.current) {
        setLoadingAccounts(false)
      }
    }
  }, [api])

  React.useEffect(() => {
    aliveRef.current = true
    void loadAccounts()
    const offEvents = api.subscribeHostEvents((event) => {
      if (event.kind === 'accounts-changed' || event.kind === 'auth-changed') {
        void loadAccounts()
      }
    })
    return () => {
      aliveRef.current = false
      reqSeqRef.current += 1
      offEvents()
    }
  }, [api, loadAccounts])

  const handleSwitch = async (accountId: string, isActive: boolean) => {
    if (isActive || locked || switchingId !== null) return
    setSwitchingId(accountId)
    setAccountsError(null)
    try {
      const next = await api.activateAccount(accountId)
      if (!aliveRef.current) return
      reqSeqRef.current += 1
      setAccountsState(next)
      api.notifyAccountChanged({ invalidate: false })
    } catch (error) {
      const message = errorMessage(error)
      if (aliveRef.current) setAccountsError(message)
      reportFailure(message)
    } finally {
      if (aliveRef.current) setSwitchingId(null)
    }
  }

  const accounts = accountsState?.accounts ?? []
  const autoFocusId = accounts.find((a) => a.active)?.id ?? accounts[0]?.id

  React.useEffect(() => {
    if (locked || initialFocusDoneRef.current || loadingAccounts || !autoFocusId) return
    const target = initialFocusBtnRef.current
    if (!target || target.disabled) return
    initialFocusDoneRef.current = true
    target.focus()
  }, [locked, loadingAccounts, autoFocusId])

  return (
    <div
      className="antigravity-model-menu-pane"
      style={{ padding: '6px 8px', minWidth: '240px', boxSizing: 'border-box' }}
    >
      <Stack gap="10px">
        <Stack gap="4px">
          <span style={SECTION_TITLE_STYLE}>{t('modelMenu.accountsTitle')}</span>
          {accountsError ? <Notice kind="error">{accountsError}</Notice> : null}
          {loadingAccounts && accounts.length === 0 ? (
            <span className="dp2-field-description">{t('modelMenu.accountsLoading')}</span>
          ) : accounts.length === 0 ? (
            <Stack gap="6px">
              <span className="dp2-field-description">{t('modelMenu.accountsEmpty')}</span>
              {onOpenSettings ? (
                <Row>
                  <Button
                    size="sm"
                    onClick={() => {
                      onOpenSettings()
                    }}
                  >
                    {t('ui.settings')}
                  </Button>
                </Row>
              ) : null}
            </Stack>
          ) : (
            <Stack gap="2px">
              {accounts.map((account) => {
                const isSwitching = switchingId === account.id
                return (
                  <button
                    key={account.id}
                    ref={account.id === autoFocusId ? initialFocusBtnRef : undefined}
                    type="button"
                    role="menuitemradio"
                    aria-checked={account.active}
                    disabled={locked || switchingId !== null}
                    className="dp2-button antigravity-model-menu-account"
                    data-variant="ghost"
                    style={ACCOUNT_ROW_STYLE}
                    onClick={() => {
                      void handleSwitch(account.id, account.active)
                    }}
                  >
                    <span style={ACCOUNT_COPY_STYLE}>
                      <Row gap="6px" wrap={false}>
                        <span style={TRUNCATE_STYLE}>{account.alias}</span>
                        {!account.ready ? <Tag>{t('accounts.notReadyTag')}</Tag> : null}
                      </Row>
                      {account.email && account.email !== account.alias ? (
                        <span
                          style={{
                            ...TRUNCATE_STYLE,
                            fontSize: '11px',
                            lineHeight: '15px',
                            color: 'var(--dsw-alias-label-tertiary)',
                          }}
                        >
                          {account.email}
                        </span>
                      ) : null}
                    </span>
                    <span style={{ ...CHECK_WRAP_STYLE, flex: isSwitching ? '0 0 auto' : '0 0 14px' }}>
                      {isSwitching ? (
                        <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                          {t('modelMenu.switching')}
                        </span>
                      ) : account.active ? (
                        <CheckIcon />
                      ) : null}
                    </span>
                  </button>
                )
              })}
            </Stack>
          )}
        </Stack>

        <div style={DIVIDER_STYLE} aria-hidden="true" />

        <Stack gap="6px">
          <Row between wrap={false}>
            <Stack gap="0px">
              <span style={SECTION_TITLE_STYLE}>{t('modelMenu.quotaTitle')}</span>
              {quota?.plan ? (
                <span
                  style={{
                    ...TRUNCATE_STYLE,
                    fontSize: '11px',
                    lineHeight: '15px',
                    color: 'var(--dsw-alias-label-tertiary)',
                  }}
                >
                  {`${t('accounts.planPrefix')}${quota.plan}`}
                </span>
              ) : null}
            </Stack>
            <Button
              size="sm"
              variant="subtle"
              disabled={refreshing}
              onClick={() => {
                void refresh(true)
              }}
            >
              {refreshing ? t('accounts.refreshing') : t('quota.refresh')}
            </Button>
          </Row>
          <QuotaDetails data={quota} t={t} />
        </Stack>
      </Stack>
    </div>
  )
}
