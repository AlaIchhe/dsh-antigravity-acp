/**
 * 设置页「账号」标签：多账号卡片（切换 / 登录 / 重新登录 / 二次确认删除）、
 * 无头手动回调粘贴、已登录账号按需读取额度与官方 CLI 一键安装按钮。
 */
import React from 'react'
import { Button, Card, CodeBlock, ConfirmButton, Notice, Tag, TextInput } from 'dsh-provider-ui'
import type { AccountView, AccountsResult, QuotaSnapshot } from '../../shared/rpc-contract.js'
import { createStaticTranslator } from '../i18n.js'
import type { TranslateFn } from '../i18n.js'
import type { AntigravityClientApi } from '../remote.js'
import { QuotaDetails, mergeQuotaUpdate } from '../quota-view.js'

const DEFAULT_T = createStaticTranslator('zh')

function AccountQuotaBlock({
  api,
  account,
  active,
  t,
}: {
  api: AntigravityClientApi
  account: AccountView
  active: boolean
  t: TranslateFn
}) {
  const [data, setData] = React.useState<QuotaSnapshot | null>(() => api.getCachedAccountQuota(account.id))
  const [refreshing, setRefreshing] = React.useState(false)
  const versionRef = React.useRef(0)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const load = React.useCallback(async (force: boolean) => {
    const version = ++versionRef.current
    if (force) setRefreshing(true)
    try {
      const value = await api.readAccountQuota(account.id, force)
      if (aliveRef.current && version === versionRef.current) setData((prev) => mergeQuotaUpdate(prev, value))
    } catch (error) {
      if (aliveRef.current && version === versionRef.current) {
        const failure: QuotaSnapshot = {
          status: 'error',
          updatedAt: new Date().toISOString(),
          groups: [],
          error: { code: 'request-failed', message: error instanceof Error ? error.message : String(error) },
        }
        setData((prev) => mergeQuotaUpdate(prev, failure))
      }
    } finally {
      if (aliveRef.current && version === versionRef.current) setRefreshing(false)
    }
  }, [api, account.id])

  // 订阅同账号额度更新（例如药丸刷新）与账号变更（例如原地重登换号），
  // 并仅在账号标签可见且账号已登录时静默校验，避免切页闪烁。
  React.useEffect(() => {
    let alive = true
    const cached = api.getCachedAccountQuota(account.id)
    setData(cached)
    const offQuota = api.subscribeAccountQuota(account.id, (next) => {
      if (alive) setData(next)
    })
    const offAccount = api.subscribeAccountChanged(() => {
      if (!alive) return
      versionRef.current += 1
      setRefreshing(false)
      setData(api.getCachedAccountQuota(account.id))
      if (active && account.ready) {
        void load(false)
      }
    })
    if (active && account.ready) {
      void load(false)
    }
    return () => {
      alive = false
      offQuota()
      offAccount()
      versionRef.current += 1
      setRefreshing(false)
    }
  }, [active, account.id, account.ready, api, load])

  return (
    <div style={{ display: 'grid', gap: '6px', paddingTop: '6px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))' }}>
      <div className="dpui-row-between">
        <span className="dpui-field-desc">
          {data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('accounts.planQuota')}
        </span>
        <Button disabled={refreshing} onClick={() => { void load(true) }}>
          {refreshing ? t('accounts.refreshing') : t('accounts.refreshQuota')}
        </Button>
      </div>
      {!account.ready && !data ? (
        <span className="dpui-field-desc">{t('accounts.notReadyQuotaHint')}</span>
      ) : (
        <QuotaDetails data={data} t={t} />
      )}
    </div>
  )
}

export function AccountsTab({
  api,
  active = true,
  t = DEFAULT_T,
}: {
  api: AntigravityClientApi
  active?: boolean
  t?: TranslateFn
}) {
  const [state, setState] = React.useState<AccountsResult | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const [newAlias, setNewAlias] = React.useState('')
  const [callbackUrl, setCallbackUrl] = React.useState('')
  const [showRtImport, setShowRtImport] = React.useState(false)
  const [refreshTokenInput, setRefreshTokenInput] = React.useState('')
  const [copiedState, setCopiedState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const [installingCli, setInstallingCli] = React.useState(false)
  const aliveRef = React.useRef(true)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const accountsReqRef = React.useRef(0)
  const pollInflightRef = React.useRef(false)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const refresh = React.useCallback(async () => {
    const reqId = ++accountsReqRef.current
    try {
      const result = await api.listAccounts()
      if (aliveRef.current && reqId === accountsReqRef.current) {
        setState(result)
        setNotice((prev) => (prev?.kind === 'error' ? null : prev))
      }
    } catch (error) {
      if (aliveRef.current && reqId === accountsReqRef.current) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    }
  }, [api])

  React.useEffect(() => {
    if (!active) return
    void refresh()
  }, [active, refresh])

  // 等待浏览器授权或换码期间轮询登录状态
  const authPhase = state?.auth.phase
  React.useEffect(() => {
    if (authPhase !== 'preparing' && authPhase !== 'waiting' && authPhase !== 'exchanging') return
    const timer = setInterval(() => {
      if (pollInflightRef.current) return
      pollInflightRef.current = true
      const reqId = ++accountsReqRef.current
      void api.listAccounts().then((next) => {
        if (!aliveRef.current || reqId !== accountsReqRef.current) return
        setState(next)
        if (next.auth.phase === 'done') {
          setNotice({ kind: 'ok', text: next.auth.message ?? t('accounts.loginSuccess') })
          setCallbackUrl('')
          api.notifyAccountChanged({ invalidate: true })
        } else if (next.auth.phase === 'failed') {
          setNotice({ kind: 'error', text: next.auth.message ?? t('accounts.loginFailed') })
        }
      }).catch(() => undefined).finally(() => {
        pollInflightRef.current = false
      })
    }, 1_500)
    return () => clearInterval(timer)
  }, [api, authPhase, t])

  const runAction = async (
    fn: () => Promise<AccountsResult>,
    notifyOptions: false | true | { invalidate?: boolean } = false,
  ) => {
    setBusy(true)
    try {
      const next = await fn()
      if (!aliveRef.current) return
      accountsReqRef.current += 1
      setState(next)
      if (next.auth.phase === 'done') setCallbackUrl('')
      if (next.message) setNotice({ kind: 'ok', text: next.message })
      if (notifyOptions !== false || next.auth.phase === 'done') {
        const invalidate = next.auth.phase === 'done'
          || (typeof notifyOptions === 'object' && notifyOptions.invalidate === true)
        api.notifyAccountChanged({ invalidate })
      }
    } catch (error) {
      if (aliveRef.current) setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const handleInstallCli = async () => {
    setInstallingCli(true)
    setNotice({ kind: 'busy', text: t('accounts.installingCliNotice') })
    try {
      const outcome = await api.installCli()
      if (!aliveRef.current) return
      setNotice({ kind: 'ok', text: outcome.message })
      await refresh()
    } catch (error) {
      if (aliveRef.current) setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      if (aliveRef.current) setInstallingCli(false)
    }
  }

  const copyAuthUrl = (url: string) => {
    const done = (ok: boolean) => {
      if (!aliveRef.current) return
      setCopiedState(ok ? 'copied' : 'failed')
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        if (aliveRef.current) setCopiedState('idle')
      }, 2_000)
    }
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (clipboard && typeof clipboard.writeText === 'function') {
      void clipboard.writeText(url).then(() => done(true), () => done(false))
    } else {
      done(false)
    }
  }

  const auth = state?.auth
  const authInFlight = auth?.phase === 'preparing' || auth?.phase === 'waiting' || auth?.phase === 'exchanging'

  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      {notice ? (
        <Notice kind={notice.kind}>
          <div className="dpui-row-between">
            <span>{notice.text}</span>
            {!state && notice.kind === 'error' ? (
              <Button onClick={() => { void refresh() }}>
                {t('accounts.retry')}
              </Button>
            ) : null}
          </div>
        </Notice>
      ) : null}

      <div className="dpui-row">
        <TextInput
          type="text"
          style={{ flex: '1 1 160px', width: 'auto' }}
          placeholder={t('accounts.newAliasPlaceholder')}
          value={newAlias}
          disabled={busy || authInFlight}
          onChange={(e) => setNewAlias(e.target.value)}
        />
        <Button
          variant="primary"
          disabled={busy || authInFlight}
          onClick={() => {
            const alias = newAlias.trim()
            setNewAlias('')
            setShowRtImport(false)
            void runAction(() => api.startAccountLogin({ mode: 'add', ...(alias ? { alias } : {}) }))
          }}
        >
          {t('accounts.addLogin')}
        </Button>
        <Button
          disabled={busy || authInFlight}
          onClick={() => setShowRtImport((open) => !open)}
        >
          {t('accounts.importRt')}
        </Button>
        {state && !state.cliInstalled ? (
          <Button disabled={installingCli} onClick={() => { void handleInstallCli() }}>
            {installingCli ? t('accounts.installingCli') : t('accounts.installCli')}
          </Button>
        ) : null}
      </div>

      {showRtImport && !authInFlight ? (
        <Card aria-label={t('accounts.importRtTitle')}>
          <div style={{ display: 'grid', gap: '8px' }}>
            <strong style={{ fontSize: '12px' }}>{t('accounts.importRtTitle')}</strong>
            <span className="dpui-field-desc">{t('accounts.importRtHint')}</span>
            <div className="dpui-row">
              <TextInput
                type="password"
                autoComplete="off"
                style={{ flex: '1 1 220px', width: 'auto' }}
                placeholder={t('accounts.importRtPlaceholder')}
                value={refreshTokenInput}
                disabled={busy}
                onChange={(e) => setRefreshTokenInput(e.target.value)}
              />
              <Button
                variant="primary"
                disabled={!refreshTokenInput.trim() || busy || authInFlight}
                onClick={() => {
                  const alias = newAlias.trim()
                  const rt = refreshTokenInput.trim()
                  void runAction(async () => {
                    const next = await api.importAccountRefreshToken({
                      mode: 'add',
                      ...(alias ? { alias } : {}),
                      refreshToken: rt,
                    })
                    if (aliveRef.current) {
                      setNewAlias('')
                      setRefreshTokenInput('')
                      setShowRtImport(false)
                    }
                    return next
                  }, true)
                }}
              >
                {t('accounts.importRtSubmit')}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setRefreshTokenInput('')
                  setShowRtImport(false)
                }}
              >
                {t('accounts.importRtCancel')}
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      {authInFlight ? (
        <Card aria-label={t('accounts.authInProgress')}>
          <div className="dpui-row-between">
            <strong>{auth?.message ?? t('accounts.waitingAuth')}</strong>
            <Button onClick={() => { void runAction(() => api.cancelAccountLogin()) }}>
              {t('accounts.cancelLogin')}
            </Button>
          </div>
          {auth?.authUrl ? (
            <div style={{ display: 'grid', gap: '8px' }}>
              <div className="dpui-row">
                <Button onClick={() => copyAuthUrl(auth.authUrl!)}>
                  {copiedState === 'copied'
                    ? t('accounts.copied')
                    : copiedState === 'failed'
                      ? t('accounts.copyFailed')
                      : t('accounts.copyAuthUrl')}
                </Button>
                <a href={auth.authUrl} target="_blank" rel="noreferrer noopener" style={{ fontSize: '12px' }}>
                  {t('accounts.openAuthPage')}
                </a>
              </div>
              <CodeBlock>{auth.authUrl}</CodeBlock>
              <div className="dpui-row">
                <TextInput
                  type="text"
                  style={{ flex: '1 1 200px', width: 'auto' }}
                  placeholder={t('accounts.callbackPlaceholder')}
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                />
                <Button
                  variant="primary"
                  disabled={!callbackUrl.trim() || busy}
                  onClick={() => { void runAction(() => api.submitAccountCallback(callbackUrl.trim())) }}
                >
                  {t('accounts.submitCallback')}
                </Button>
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      <div style={{ display: 'grid', gap: '10px' }}>
        {(state?.accounts ?? []).map((account) => (
          <Card key={account.id} as="article" active={account.active}>
            <div className="dpui-row-between">
              <div className="dpui-row">
                <strong>{account.alias}</strong>
                {account.email ? <span className="dpui-muted">{account.email}</span> : null}
                {account.active ? <Tag tone="ok">{t('accounts.activeTag')}</Tag> : null}
                <Tag>{account.ready ? t('accounts.readyTag') : t('accounts.notReadyTag')}</Tag>
              </div>
              <div className="dpui-row">
                {!account.active ? (
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => { void runAction(() => api.activateAccount(account.id), true) }}
                  >
                    {t('accounts.useAccount')}
                  </Button>
                ) : null}
                {!account.system ? (
                  <>
                    <Button
                      disabled={busy || authInFlight}
                      onClick={() => { void runAction(() => api.startAccountLogin({ mode: 'relogin', id: account.id })) }}
                    >
                      {t('accounts.relogin')}
                    </Button>
                    <ConfirmButton
                      label={t('accounts.delete')}
                      confirmLabel={t('accounts.confirmDelete')}
                      disabled={busy}
                      onConfirm={() => { void runAction(() => api.removeAccount(account.id), { invalidate: true }) }}
                    />
                  </>
                ) : null}
              </div>
            </div>
            <AccountQuotaBlock api={api} account={account} active={active} t={t} />
          </Card>
        ))}
      </div>
    </div>
  )
}
