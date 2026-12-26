/**
 * 设置页「账号」标签（全面适配 `dsh-provider-ui@1.5.0` 原语 + `watchEvents` 实时同步）。
 */

import {
  Button,
  Card,
  Chip,
  CodeBlock,
  ConfirmButton,
  EmptyState,
  Field,
  Notice,
  QuotaProgressBar,
  Row,
  SecretInput,
  SettingsGroup,
  Stack,
  Switch,
  Tag,
  Text,
  Textarea,
  TextInput,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import type { AccountsResult, AccountView, CliInstallProgress } from '../../shared/rpc-contract.js'
import { useQuotaSnapshot } from '../hooks.js'
import { createStaticTranslator, resolveLocalizedMessage, type TranslateFn } from '../i18n.js'
import { QuotaDetails } from '../quota-view.js'
import type { AntigravityClientApi } from '../remote.js'

const DEFAULT_T = createStaticTranslator('zh')
const SAFE_AUTH_ORIGINS = ['https://accounts.google.com/', 'https://antigravity.google/']

function isSafeAuthUrl(url: string | undefined): url is string {
  return typeof url === 'string' && SAFE_AUTH_ORIGINS.some((prefix) => url.startsWith(prefix))
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${Math.round(bytes)} B`
}

function formatInstallProgress(
  progress: CliInstallProgress,
  t: TranslateFn,
): { label: string; valueText: string; subtitle?: string; percent: number | null } {
  const sizePart =
    progress.downloadedBytes !== undefined && progress.totalBytes !== undefined
      ? `${formatByteSize(progress.downloadedBytes)} / ${formatByteSize(progress.totalBytes)}`
      : progress.downloadedBytes !== undefined
        ? formatByteSize(progress.downloadedBytes)
        : undefined
  const speedPart =
    progress.bytesPerSecond !== undefined && progress.bytesPerSecond > 0
      ? `${formatByteSize(progress.bytesPerSecond)}/s`
      : undefined
  const downloadSubtitle =
    [sizePart, speedPart].filter((part): part is string => Boolean(part)).join(' · ') || undefined

  if (progress.phase === 'manifest') {
    return {
      label: t('accounts.installStageManifest'),
      valueText: t('accounts.installingCli'),
      percent: null,
    }
  }
  if (progress.phase === 'verifying') {
    return {
      label: t('accounts.installStageVerifying'),
      valueText: '100%',
      subtitle: sizePart,
      percent: 100,
    }
  }
  if (progress.phase === 'writing') {
    return {
      label: t('accounts.installStageWriting'),
      valueText: '100%',
      subtitle: sizePart,
      percent: 100,
    }
  }
  const label = progress.version
    ? t('accounts.installStageDownloadingVersion', { version: progress.version })
    : t('accounts.installStageDownloading')
  const percent = progress.percent ?? null
  const valueText =
    percent !== null
      ? `${Math.round(percent)}%`
      : progress.downloadedBytes !== undefined
        ? formatByteSize(progress.downloadedBytes)
        : t('accounts.installingCli')
  return {
    label,
    valueText,
    subtitle: downloadSubtitle,
    percent,
  }
}

function AccountCard({
  api,
  account,
  active,
  busy,
  authInFlight,
  hasHostGateway,
  onActivate,
  onRelogin,
  onEditGateway,
  onSyncHostGateway,
  onToggleAutoSync,
  onRemove,
  t,
}: {
  api: AntigravityClientApi
  account: AccountView
  active: boolean
  busy: boolean
  authInFlight: boolean
  hasHostGateway: boolean
  onActivate: () => void
  onRelogin: () => void
  onEditGateway: () => void
  onSyncHostGateway: () => void
  onToggleAutoSync: (enabled: boolean) => void
  onRemove: () => void
  t: TranslateFn
}) {
  const isGateway = account.authKind === 'gateway'
  const { data, refreshing, refresh } = useQuotaSnapshot({
    api,
    accountId: account.id,
    enabled: active && account.ready && !isGateway,
  })
  const subtitle = isGateway
    ? account.gatewayHost && account.alias !== `Gateway (${account.gatewayHost})`
      ? account.gatewayHost
      : undefined
    : account.email && account.email !== account.alias
      ? account.email
      : undefined

  return (
    <Card as="article" active={account.active}>
      <Stack gap="8px">
        <Row between wrap>
          <Row gap="8px" wrap>
            <strong>{account.alias}</strong>
            {subtitle ? (
              <Text size="xs" tone="muted">
                {subtitle}
              </Text>
            ) : null}
            {account.active ? <Tag tone="ok">{t('accounts.activeTag')}</Tag> : null}
            {isGateway ? <Tag tone="brand">{t('accounts.gatewayTag')}</Tag> : null}
            <Tag>{account.ready ? t('accounts.readyTag') : t('accounts.notReadyTag')}</Tag>
            {isGateway && account.hostSyncOutOfDate ? (
              <Tag tone="warn">{t('accounts.hostSyncOutOfDateTag')}</Tag>
            ) : null}
            {!isGateway && data?.plan ? <Tag tone="brand">{data.plan}</Tag> : null}
          </Row>
          <Row gap="8px" wrap>
            {!account.active ? (
              <Button variant="primary" size="sm" disabled={busy} onClick={onActivate}>
                {t('accounts.useAccount')}
              </Button>
            ) : null}
            {isGateway ? (
              <>
                {hasHostGateway && api.syncAccountHostGateway ? (
                  <Button
                    size="sm"
                    variant={account.hostSyncOutOfDate ? 'primary' : 'default'}
                    disabled={busy || authInFlight}
                    onClick={onSyncHostGateway}
                  >
                    {t('accounts.syncHostGateway')}
                  </Button>
                ) : null}
                {api.importAccountGateway ? (
                  <Button size="sm" disabled={busy || authInFlight} onClick={onEditGateway}>
                    {t('accounts.updateGateway')}
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  loading={refreshing}
                  disabled={refreshing}
                  onClick={() => {
                    void refresh(true)
                  }}
                >
                  {refreshing ? t('accounts.refreshing') : t('accounts.refreshQuota')}
                </Button>
                <Button size="sm" disabled={busy || authInFlight} onClick={onRelogin}>
                  {t('accounts.relogin')}
                </Button>
              </>
            )}
            <ConfirmButton
              size="sm"
              label={t('accounts.delete')}
              confirmLabel={t('accounts.confirmDelete')}
              disabled={busy}
              onConfirm={onRemove}
            />
          </Row>
        </Row>
        {isGateway ? (
          <Row between wrap>
            <Text size="xs" tone="muted">
              {t('accounts.gatewayQuotaHint')}
            </Text>
            {api.setAccountAutoSync ? (
              <Row gap="8px" wrap={false}>
                <Text size="xs" tone="muted">
                  {t('accounts.autoSyncLabel')}
                </Text>
                <Switch
                  checked={Boolean(account.autoSyncHostConfig)}
                  disabled={busy || authInFlight}
                  aria-label={t('accounts.autoSyncLabel')}
                  onChange={onToggleAutoSync}
                />
              </Row>
            ) : null}
          </Row>
        ) : !account.ready && !data ? null : (
          <QuotaDetails data={data} t={t} />
        )}
      </Stack>
    </Card>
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
  const [showGatewayImport, setShowGatewayImport] = React.useState(false)
  const [gatewayEditId, setGatewayEditId] = React.useState<string | null>(null)
  const [gatewayMode, setGatewayMode] = React.useState<'manual' | 'json'>('manual')
  const [gatewayUrlInput, setGatewayUrlInput] = React.useState('')
  const [gatewayApiKeyInput, setGatewayApiKeyInput] = React.useState('')
  const [gatewayProtocolInput, setGatewayProtocolInput] = React.useState('genai')
  const [gatewayDefaultModelInput, setGatewayDefaultModelInput] = React.useState('')
  const [gatewayJsonInput, setGatewayJsonInput] = React.useState('')
  const [installingCli, setInstallingCli] = React.useState(false)
  const [installProgress, setInstallProgress] = React.useState<CliInstallProgress | null>(null)
  const aliveRef = React.useRef(true)
  const accountsReqRef = React.useRef(0)
  const pollInflightRef = React.useRef(false)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const applyAccountSnapshot = React.useCallback(
    (next: AccountsResult) => {
      setState(next)
      if (next.auth.phase === 'done') {
        setNotice({ kind: 'ok', text: resolveLocalizedMessage(t, next.auth, t('accounts.loginSuccess')) ?? '' })
        setCallbackUrl('')
        api.notifyAccountChanged({ invalidate: true })
      } else if (next.auth.phase === 'failed') {
        setNotice({ kind: 'error', text: resolveLocalizedMessage(t, next.auth, t('accounts.loginFailed')) ?? '' })
      } else if (next.cliInstalled) {
        setInstallProgress(null)
        setNotice((prev) => (prev?.kind === 'busy' ? null : prev))
      }
    },
    [api, t],
  )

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
        setNotice({ kind: 'error', text: errorMessage(error) })
      }
    }
  }, [api])

  React.useEffect(() => {
    if (!active) return
    void refresh()
  }, [active, refresh])

  // 订阅 Host `watchEvents` 实时推送，登录完成、账号变更或 CLI 安装阶段推进时立即同步 UI。
  React.useEffect(() => {
    if (!active) return
    return api.subscribeHostEvents((event) => {
      if (event.kind === 'cli-install-progress') {
        if (event.installProgress) {
          setInstallProgress(event.installProgress)
          setNotice((prev) => (prev?.kind === 'busy' || prev?.kind === 'error' ? null : prev))
        } else if (event.message) {
          setNotice({ kind: 'busy', text: event.message })
        } else {
          setInstallProgress(null)
        }
        return
      }
      if (event.kind !== 'accounts-changed' && event.kind !== 'auth-changed') return
      const reqId = ++accountsReqRef.current
      void api.listAccounts().then(
        (next) => {
          if (aliveRef.current && reqId === accountsReqRef.current) {
            applyAccountSnapshot(next)
          }
        },
        () => undefined,
      )
    })
  }, [active, api, applyAccountSnapshot])

  // 等待浏览器授权或换码期间保留低频兜底轮询（Tab 不可见或页面隐藏时自动暂停，错误显式提示）。
  const authPhase = state?.auth.phase
  React.useEffect(() => {
    if (!active) return
    if (authPhase !== 'preparing' && authPhase !== 'waiting' && authPhase !== 'exchanging') return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (pollInflightRef.current) return
      pollInflightRef.current = true
      const reqId = ++accountsReqRef.current
      void api
        .listAccounts()
        .then(
          (next) => {
            if (aliveRef.current && reqId === accountsReqRef.current) {
              applyAccountSnapshot(next)
            }
          },
          (error) => {
            if (aliveRef.current && reqId === accountsReqRef.current) {
              setNotice({ kind: 'error', text: errorMessage(error) })
            }
          },
        )
        .finally(() => {
          pollInflightRef.current = false
        })
    }, 1_500)
    return () => clearInterval(timer)
  }, [active, api, authPhase, applyAccountSnapshot])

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
      if (next.auth.phase === 'failed') {
        setNotice({
          kind: 'error',
          text: resolveLocalizedMessage(t, next.auth) ?? resolveLocalizedMessage(t, next) ?? t('accounts.loginFailed'),
        })
      } else {
        const localized = resolveLocalizedMessage(t, next)
        if (localized) {
          setNotice({ kind: 'ok', text: localized })
        }
      }
      if (notifyOptions !== false || next.auth.phase === 'done') {
        const invalidate =
          next.auth.phase === 'done' || (typeof notifyOptions === 'object' && notifyOptions.invalidate === true)
        api.notifyAccountChanged({ invalidate })
      }
    } catch (error) {
      if (aliveRef.current) setNotice({ kind: 'error', text: errorMessage(error) })
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const handleInstallCli = async () => {
    setInstallingCli(true)
    setNotice(null)
    setInstallProgress({ phase: 'manifest' })
    try {
      const outcome = await api.installCli()
      if (!aliveRef.current) return
      setInstallProgress(null)
      setNotice({ kind: 'ok', text: resolveLocalizedMessage(t, outcome) ?? outcome.message })
      await refresh()
    } catch (error) {
      if (aliveRef.current) {
        setInstallProgress(null)
        setNotice({ kind: 'error', text: errorMessage(error) })
      }
    } finally {
      if (aliveRef.current) setInstallingCli(false)
    }
  }

  const auth = state?.auth
  const authInFlight = auth?.phase === 'preparing' || auth?.phase === 'waiting' || auth?.phase === 'exchanging'
  const cliInstallActive = installingCli || installProgress !== null
  const installProgressView = installProgress ? formatInstallProgress(installProgress, t) : null

  const startAddLogin = () => {
    if (busy || authInFlight) return
    const alias = newAlias.trim()
    setNewAlias('')
    void runAction(() => api.startAccountLogin({ mode: 'add', ...(alias ? { alias } : {}) }))
  }

  const submitRtImport = () => {
    if (busy || authInFlight || !refreshTokenInput.trim()) return
    const alias = newAlias.trim()
    const token = refreshTokenInput.trim()
    void runAction(async () => {
      const next = await api.importAccountRefreshToken({
        mode: 'add',
        ...(alias ? { alias } : {}),
        refreshToken: token,
      })
      if (next.auth.phase === 'done') {
        setNewAlias('')
        setRefreshTokenInput('')
        setShowRtImport(false)
      }
      return next
    }, true)
  }

  const submitCallbackInput = () => {
    if (!callbackUrl.trim() || busy) return
    void runAction(() => api.submitAccountCallback(callbackUrl.trim()))
  }

  const resetGatewayForm = () => {
    setGatewayEditId(null)
    setGatewayUrlInput('')
    setGatewayApiKeyInput('')
    setGatewayProtocolInput('genai')
    setGatewayDefaultModelInput('')
    setGatewayJsonInput('')
    setShowGatewayImport(false)
  }

  const openGatewayEditor = (account?: AccountView) => {
    setShowRtImport(false)
    if (account) {
      setGatewayEditId(account.id)
      setGatewayMode('manual')
      setGatewayUrlInput(account.gatewayUrl ?? '')
      setGatewayApiKeyInput('')
      setGatewayProtocolInput('genai')
      setGatewayDefaultModelInput('')
      setGatewayJsonInput('')
      setShowGatewayImport(true)
      return
    }
    setGatewayEditId(null)
    setShowGatewayImport((prev) => !prev)
  }

  const submitHostGatewayImport = (targetId?: string) => {
    if (busy || authInFlight || !api.importAccountGateway) return
    const alias = newAlias.trim()
    void runAction(async () => {
      const next = await api.importAccountGateway!({
        mode: targetId ? 'relogin' : 'add',
        ...(targetId ? { id: targetId } : {}),
        ...(!targetId && alias ? { alias } : {}),
        source: 'host',
        autoSyncHostConfig: true,
      })
      if (next.auth.phase === 'done') {
        if (!targetId) setNewAlias('')
        resetGatewayForm()
      }
      return next
    }, true)
  }

  const submitGatewayImport = () => {
    if (busy || authInFlight || !api.importAccountGateway) return
    const alias = newAlias.trim()
    const isEdit = gatewayEditId !== null
    if (gatewayMode === 'json') {
      const configJson = gatewayJsonInput.trim()
      if (!configJson) return
      void runAction(async () => {
        const next = await api.importAccountGateway!({
          mode: isEdit ? 'relogin' : 'add',
          ...(isEdit ? { id: gatewayEditId } : {}),
          ...(!isEdit && alias ? { alias } : {}),
          source: 'json',
          configJson,
        })
        if (next.auth.phase === 'done') {
          if (!isEdit) setNewAlias('')
          resetGatewayForm()
        }
        return next
      }, true)
      return
    }
    const url = gatewayUrlInput.trim()
    if (!url) return
    const apiKey = gatewayApiKeyInput.trim()
    const wireProtocol = gatewayProtocolInput.trim()
    const defaultModelId = gatewayDefaultModelInput.trim()
    void runAction(async () => {
      const next = await api.importAccountGateway!({
        mode: isEdit ? 'relogin' : 'add',
        ...(isEdit ? { id: gatewayEditId } : {}),
        ...(!isEdit && alias ? { alias } : {}),
        source: 'manual',
        url,
        ...(apiKey ? { apiKey } : {}),
        ...(wireProtocol ? { wireProtocol } : {}),
        ...(defaultModelId ? { defaultModelId } : {}),
      })
      if (next.auth.phase === 'done') {
        if (!isEdit) setNewAlias('')
        resetGatewayForm()
      }
      return next
    }, true)
  }

  const hostGateway = state?.hostGateway
  const hasMatchingHostGatewayAccount = Boolean(
    hostGateway &&
      (state?.accounts ?? []).some((acc) => acc.authKind === 'gateway' && acc.gatewayHost === hostGateway.host),
  )
  const gatewaySubmitDisabled =
    busy || authInFlight || (gatewayMode === 'json' ? !gatewayJsonInput.trim() : !gatewayUrlInput.trim())

  return (
    <Stack gap="12px">
      {notice ? (
        <Notice
          kind={notice.kind}
          dismissible={notice.kind !== 'busy' && (state !== null || notice.kind !== 'error')}
          onDismiss={() => {
            setNotice(null)
          }}
          action={
            !state && notice.kind === 'error' ? (
              <Button
                size="sm"
                onClick={() => {
                  void refresh()
                }}
              >
                {t('accounts.retry')}
              </Button>
            ) : undefined
          }
        >
          {notice.text}
        </Notice>
      ) : null}

      <Row gap="8px" wrap>
        <TextInput
          type="text"
          aria-label={t('accounts.newAliasLabel')}
          placeholder={t('accounts.newAliasPlaceholder')}
          value={newAlias}
          onChange={(e) => setNewAlias(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              startAddLogin()
            }
          }}
        />
        <Button variant="primary" disabled={busy || authInFlight} onClick={startAddLogin}>
          {t('accounts.addLogin')}
        </Button>
        <Button
          disabled={busy || authInFlight}
          onClick={() => {
            setShowGatewayImport(false)
            setShowRtImport((prev) => !prev)
          }}
        >
          {t('accounts.importRt')}
        </Button>
        {api.importAccountGateway ? (
          <Button disabled={busy || authInFlight} onClick={() => openGatewayEditor()}>
            {t('accounts.importGateway')}
          </Button>
        ) : null}
        {state && !state.cliInstalled ? (
          <Button
            loading={cliInstallActive}
            disabled={cliInstallActive}
            onClick={() => {
              void handleInstallCli()
            }}
          >
            {cliInstallActive ? t('accounts.installingCli') : t('accounts.installCli')}
          </Button>
        ) : null}
      </Row>

      {hostGateway && api.importAccountGateway && !hasMatchingHostGatewayAccount ? (
        <Notice
          kind="info"
          action={
            <Button
              variant="primary"
              size="sm"
              disabled={busy || authInFlight}
              onClick={() => submitHostGatewayImport()}
            >
              {t('accounts.importHostGatewayAction')}
            </Button>
          }
        >
          {t('accounts.hostGatewayDetected', { host: hostGateway.host })}
        </Notice>
      ) : null}

      {installProgressView ? (
        <Card aria-label={t('accounts.installCliProgress')}>
          <QuotaProgressBar
            label={installProgressView.label}
            valueText={installProgressView.valueText}
            subtitle={installProgressView.subtitle}
            percent={installProgressView.percent}
            tone="brand"
          />
        </Card>
      ) : null}

      {showRtImport ? (
        <Card aria-label={t('accounts.importRtTitle')}>
          <Stack gap="8px">
            <Text as="strong" size="sm" weight="semibold">
              {t('accounts.importRtTitle')}
            </Text>
            <Row gap="8px" wrap>
              <SecretInput
                hideOnBlur
                aria-label={t('accounts.importRtLabel')}
                placeholder={t('accounts.importRtPlaceholder')}
                showLabel={t('accounts.showToken')}
                hideLabel={t('accounts.hideToken')}
                value={refreshTokenInput}
                onChange={(e) => setRefreshTokenInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    submitRtImport()
                  }
                }}
              />
              <Button
                variant="primary"
                disabled={busy || authInFlight || !refreshTokenInput.trim()}
                onClick={submitRtImport}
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
            </Row>
          </Stack>
        </Card>
      ) : null}

      {showGatewayImport && api.importAccountGateway ? (
        <Card aria-label={gatewayEditId ? t('accounts.updateGatewayTitle') : t('accounts.importGatewayTitle')}>
          <Stack gap="10px">
            <Row between wrap>
              <Text as="strong" size="sm" weight="semibold">
                {gatewayEditId ? t('accounts.updateGatewayTitle') : t('accounts.importGatewayTitle')}
              </Text>
              <Row gap="6px" wrap>
                <Chip type="button" active={gatewayMode === 'manual'} onClick={() => setGatewayMode('manual')}>
                  {t('accounts.gatewayModeManual')}
                </Chip>
                <Chip type="button" active={gatewayMode === 'json'} onClick={() => setGatewayMode('json')}>
                  {t('accounts.gatewayModeJson')}
                </Chip>
                {hostGateway ? (
                  <Button
                    size="sm"
                    disabled={busy || authInFlight}
                    onClick={() => submitHostGatewayImport(gatewayEditId ?? undefined)}
                  >
                    {t('accounts.importHostGatewayShort', { host: hostGateway.host })}
                  </Button>
                ) : null}
              </Row>
            </Row>
            <Text size="xs" tone="muted">
              {t('accounts.importGatewayHint')}
            </Text>
            {gatewayMode === 'manual' ? (
              <Stack gap="8px">
                <Field label={t('accounts.gatewayUrlLabel')} required>
                  <TextInput
                    type="url"
                    placeholder={t('accounts.gatewayUrlPlaceholder')}
                    value={gatewayUrlInput}
                    onChange={(e) => setGatewayUrlInput(e.target.value)}
                  />
                </Field>
                <Field label={t('accounts.gatewayApiKeyLabel')}>
                  <SecretInput
                    hideOnBlur
                    placeholder={t('accounts.gatewayApiKeyPlaceholder')}
                    showLabel={t('accounts.showToken')}
                    hideLabel={t('accounts.hideToken')}
                    value={gatewayApiKeyInput}
                    onChange={(e) => setGatewayApiKeyInput(e.target.value)}
                  />
                </Field>
                <Row gap="8px" wrap>
                  <Field label={t('accounts.gatewayProtocolLabel')}>
                    <TextInput
                      type="text"
                      placeholder="genai"
                      value={gatewayProtocolInput}
                      onChange={(e) => setGatewayProtocolInput(e.target.value)}
                    />
                  </Field>
                  <Field label={t('accounts.gatewayDefaultModelLabel')}>
                    <TextInput
                      type="text"
                      placeholder="gemini-4-helium"
                      value={gatewayDefaultModelInput}
                      onChange={(e) => setGatewayDefaultModelInput(e.target.value)}
                    />
                  </Field>
                </Row>
              </Stack>
            ) : (
              <Field label={t('accounts.gatewayJsonLabel')}>
                <Textarea
                  rows={5}
                  placeholder={t('accounts.gatewayJsonPlaceholder')}
                  value={gatewayJsonInput}
                  onChange={(e) => setGatewayJsonInput(e.target.value)}
                />
              </Field>
            )}
            <Row gap="8px" wrap>
              <Button variant="primary" disabled={gatewaySubmitDisabled} onClick={submitGatewayImport}>
                {gatewayEditId ? t('accounts.updateGatewaySubmit') : t('accounts.importGatewaySubmit')}
              </Button>
              <Button disabled={busy} onClick={resetGatewayForm}>
                {t('accounts.importRtCancel')}
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {authInFlight ? (
        <Card aria-label={t('accounts.authInProgress')}>
          <Stack gap="8px">
            <Row between>
              <strong>{resolveLocalizedMessage(t, auth, t('accounts.waitingAuth'))}</strong>
              <Button
                onClick={() => {
                  void runAction(() => api.cancelAccountLogin())
                }}
              >
                {t('accounts.cancelLogin')}
              </Button>
            </Row>
            {auth?.authUrl ? (
              <Stack gap="8px">
                {isSafeAuthUrl(auth.authUrl) ? (
                  <Row gap="8px">
                    <a href={auth.authUrl} target="_blank" rel="noreferrer noopener">
                      {t('accounts.openAuthPage')}
                    </a>
                  </Row>
                ) : null}
                <CodeBlock
                  copyText={auth.authUrl}
                  copyLabel={t('accounts.copyAuthUrl')}
                  copiedLabel={t('accounts.copied')}
                  copyFailedLabel={t('accounts.copyFailed')}
                >
                  {auth.authUrl}
                </CodeBlock>
                <Row gap="8px" wrap>
                  <TextInput
                    type="text"
                    aria-label={t('accounts.callbackLabel')}
                    placeholder={t('accounts.callbackPlaceholder')}
                    value={callbackUrl}
                    onChange={(e) => setCallbackUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        submitCallbackInput()
                      }
                    }}
                  />
                  <Button variant="primary" disabled={!callbackUrl.trim() || busy} onClick={submitCallbackInput}>
                    {t('accounts.submitCallback')}
                  </Button>
                </Row>
              </Stack>
            ) : null}
          </Stack>
        </Card>
      ) : null}

      <SettingsGroup title={t('accounts.groupTitle')}>
        <Stack gap="10px">
          {state === null && !notice ? (
            <Text size="xs" tone="muted">
              {t('modelMenu.accountsLoading')}
            </Text>
          ) : state && state.accounts.length === 0 ? (
            <EmptyState
              surface="card"
              align="start"
              compact
              title={t('accounts.emptyTitle')}
              description={state.cliInstalled ? t('accounts.emptyDesc') : t('accounts.emptyCliHint')}
            />
          ) : null}
          {(state?.accounts ?? []).map((account) => (
            <AccountCard
              key={account.id}
              api={api}
              account={account}
              active={active}
              busy={busy}
              authInFlight={authInFlight}
              hasHostGateway={Boolean(hostGateway)}
              onActivate={() => {
                void runAction(() => api.activateAccount(account.id), true)
              }}
              onRelogin={() => {
                void runAction(() => api.startAccountLogin({ mode: 'relogin', id: account.id }))
              }}
              onEditGateway={() => {
                openGatewayEditor(account)
              }}
              onSyncHostGateway={() => {
                if (!api.syncAccountHostGateway) return
                void runAction(() => api.syncAccountHostGateway!(account.id), { invalidate: true })
              }}
              onToggleAutoSync={(enabled) => {
                if (!api.setAccountAutoSync) return
                void runAction(() => api.setAccountAutoSync!(account.id, enabled), false)
              }}
              onRemove={() => {
                void runAction(() => api.removeAccount(account.id), { invalidate: true })
              }}
              t={t}
            />
          ))}
        </Stack>
      </SettingsGroup>
    </Stack>
  )
}
