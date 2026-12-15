/**
 * Antigravity ACP 设置页（适配 `dsh-provider-ui@1.1.0` `SettingsPage` + `SettingsTabs` + `DirtyBar`）。
 *
 * 自动感知 `useUi().embedded`，在设置侧栏（`section`）与插件管理配置页（`embedded`）双槽位下
 * 渲染原生的 DSH 视觉层级与只读态保护。
 */

import { DirtyBar, Notice, SettingsPage, SettingsTabs, Stack, UiProvider, useUi } from 'dsh-provider-ui'
import React from 'react'
import { useAntigravitySettings } from '../hooks.js'
import { buildProviderUiMessages, type ClientLocaleServiceLike, useClientTranslator } from '../i18n.js'
import type { AntigravityClientApi, ClientContextLike } from '../remote.js'
import { AccountsTab } from './AccountsTab.js'
import { AdvancedTab } from './AdvancedTab.js'
import { ModelsTab } from './ModelsTab.js'

export function AntigravitySettingsCard({
  remote,
  api,
  locale,
}: {
  remote: ClientContextLike['remote']
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const ui = useUi()
  const [tab, setTab] = React.useState<'account' | 'models' | 'advanced'>('account')
  const {
    models,
    refreshingModels,
    writable,
    settingsLoaded,
    hiddenDraft,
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
    discardAdvanced,
  } = useAntigravitySettings(remote, api, t)

  const readOnly = settingsLoaded && !writable

  return (
    <UiProvider messages={uiMessages}>
      <SettingsPage
        className="antigravity-settings-card"
        variant={ui.embedded ? 'embedded' : 'section'}
        title={ui.embedded ? undefined : t('settings.pageTitle')}
        description={ui.embedded ? undefined : t('settings.pageDesc')}
      >
        <SettingsTabs
          value={tab}
          onChange={setTab}
          ariaLabel={t('settings.tablist')}
          tabs={[
            {
              id: 'account',
              label: t('settings.tab.account'),
              keepMounted: true,
              content: <AccountsTab api={api} active={tab === 'account'} t={t} />,
            },
            {
              id: 'models',
              label: t('settings.tab.models'),
              keepMounted: true,
              content: (
                <Stack gap="10px">
                  {modelsError ? <Notice kind="error">{modelsError}</Notice> : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <ModelsTab
                    models={models}
                    hiddenModels={hiddenDraft}
                    disabled={!writable}
                    refreshing={refreshingModels}
                    onToggle={toggleModel}
                    onBatchToggle={batchToggleModels}
                    onRefresh={() => {
                      void loadModels(true)
                    }}
                    t={t}
                  />
                </Stack>
              ),
            },
            {
              id: 'advanced',
              label: t('settings.tab.advanced'),
              keepMounted: true,
              content: (
                <Stack gap="12px">
                  {status ? <Notice kind={status.kind}>{status.text}</Notice> : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <AdvancedTab
                    draft={advDraft}
                    disabled={!writable || saving}
                    onChange={setAdvDraft}
                    api={api}
                    active={tab === 'advanced'}
                    t={t}
                  />
                  <DirtyBar
                    dirty={advDirty}
                    saving={saving}
                    disabled={!writable}
                    saveLabel={t('settings.saveAdvanced')}
                    savingLabel={t('settings.saving')}
                    discardLabel={t('settings.discard')}
                    onSave={saveAdvanced}
                    onDiscard={discardAdvanced}
                  >
                    {!advValid ? t('settings.invalidAdvanced') : undefined}
                  </DirtyBar>
                </Stack>
              ),
            },
          ]}
        />
      </SettingsPage>
    </UiProvider>
  )
}
