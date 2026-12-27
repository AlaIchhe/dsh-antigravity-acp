/** Web Client：由父作用域挂载 Remote，子作用域在命名空间就绪后注册 UI。 */
import {
  type Disposer,
  type DshClientContext,
  type DshComposerSlotProps,
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  type DshPluginChangesService,
  type DshPluginNavigationService,
  type DshSettingsPageProps,
  type DshSettingsSectionIconProps,
  type DshSlotRegistry,
  registerComposerQuotaSlot,
  registerModelMenuOptionSlot,
  registerModelMenuPaneSlot,
  registerProviderSettings,
} from 'dsh-provider-ui'
import React from 'react'
import { startConflictRetry } from '../shared/retry.js'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { useBundleChanging } from './hooks.js'
import { type ClientLocaleServiceLike, registerClientLocales, resolveProviderUiMessages } from './i18n.js'
import { AgYModelMenuOption, AgYModelMenuPane, MODEL_MENU_PANE_KEY } from './model-menu.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike } from './quota-view.js'
import {
  type ClientContextLike,
  type ClientMountContext,
  createAntigravityClientApi,
  mountAntigravityRemote,
} from './remote.js'
import { AntigravitySettingsCard } from './settings/SettingsCard.js'

interface ClientCordisContext extends ClientContextLike, DshClientContext {
  slots: DshSlotRegistry
  modelDirectories?: { directoryFor(sessionId: string): { store: ModelDirectoryStoreLike } }
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientCordisContext) => Disposer): { dispose: Disposer }
  inject(deps: string[], fn: (scope: ClientCordisContext) => void): { dispose: Disposer }
}

/** 插件管理页只在当前用户具备权限时提供导航。可选服务的增删由 Cordis 子作用域负责。 */
function observeService<T>(ctx: ClientCordisContext, name: string) {
  let current: T | undefined
  const listeners = new Set<() => void>()
  function update(value: T | undefined) {
    current = value
    for (const listener of listeners) listener()
  }
  ctx.inject([name], (scope) => {
    scope.effect(() => {
      update(scope.get(name) as T)
      return () => update(undefined)
    })
  })
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const snapshot = () => current
  return { subscribe, snapshot }
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

function AntigravityNavIcon({ size }: DshSettingsSectionIconProps) {
  return (
    <svg width={size} height={size} viewBox="4 4 28 28" fill="currentColor" aria-hidden="true">
      <path d="M15.6 8.4Q18 4 20.4 8.4L29.5 25.6Q30.3 27.3 28.3 26.8C23.9 25.6 21.3 22.8 18 16.1C14.7 22.8 12.1 25.6 7.7 26.8Q5.7 27.3 6.5 25.6Z" />
      <path d="M18 21.2Q19 24.1 22 25.2Q19 26.3 18 29.2Q17 26.3 14 25.2Q17 24.1 18 21.2Z" />
    </svg>
  )
}

type Navigation = ReturnType<typeof observeService<DshPluginNavigationService>>
function useOpenSettings({ subscribe, snapshot }: Navigation) {
  const navigation = React.useSyncExternalStore(subscribe, snapshot, snapshot)
  return React.useMemo(
    () =>
      navigation
        ? () => {
            navigation.openBundle(PACKAGE_NAME)
          }
        : undefined,
    [navigation],
  )
}
function ConnectedQuotaPill({
  navigation,
  changes,
  ...props
}: React.ComponentProps<typeof AgYQuotaPill> & {
  navigation: Navigation
  changes: ReturnType<typeof observeService<DshPluginChangesService>>
}) {
  const service = React.useSyncExternalStore(changes.subscribe, changes.snapshot, changes.snapshot)
  return (
    <AgYQuotaPill
      {...props}
      paused={useBundleChanging(service, PACKAGE_NAME)}
      onOpenSettings={useOpenSettings(navigation)}
    />
  )
}
function ConnectedModelMenuPane({
  navigation,
  ...props
}: React.ComponentProps<typeof AgYModelMenuPane> & { navigation: Navigation }) {
  return <AgYModelMenuPane {...props} onOpenSettings={useOpenSettings(navigation)} />
}

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote', 'remote:settings', 'theme', 'uiResponsive', 'locale'],
  apply(ctx: ClientCordisContext & ClientMountContext): void {
    ctx.effect(
      () =>
        startConflictRetry({
          intervalMs: CLIENT_MOUNT_RETRY_MS,
          maxAttempts: CLIENT_MOUNT_RETRY_LIMIT,
          attempt: () => mountAntigravityRemote(ctx),
          release: (unmount) => unmount(),
          onFatal: (error) => {
            console.error(`[${PACKAGE_NAME}] remote 客户端挂载失败:`, error)
          },
        }),
      'antigravity-acp: mount remote',
    )

    ctx.inject(['remote:antigravity'], registerUi)
  },
}

function registerUi(ctx: ClientCordisContext): void {
  const api = createAntigravityClientApi(ctx)
  const settingsRemote = ctx.remote
  const locale = ctx.get('locale') as ClientLocaleServiceLike
  const navigation = observeService<DshPluginNavigationService>(ctx, 'pluginNavigation')
  const changes = observeService<DshPluginChangesService>(ctx, 'pluginChanges')
  ctx.effect(() => registerClientLocales(locale), 'antigravity-acp: locales')
  ctx.effect(() => api.startEventStream(), 'antigravity-acp: watch host events')

  function boundSettingsPage(props: DshSettingsPageProps) {
    const form = 'form' in props ? props.form : undefined
    return <AntigravitySettingsCard remote={settingsRemote} form={form} api={api} locale={locale} />
  }
  boundSettingsPage.displayName = 'AntigravityBoundSettingsPage'

  ctx.effect(
    () =>
      registerProviderSettings(
        ctx,
        {
          id: 'antigravity-acp',
          order: 42,
          label: () => 'Antigravity ACP',
          icon: AntigravityNavIcon,
          bundleKey: PACKAGE_NAME,
          messages: () => resolveProviderUiMessages(locale),
        },
        boundSettingsPage,
      ),
    'antigravity-acp: settings slots',
  )

  ctx.inject(['slots', 'modelDirectories'], (scope) => {
    const renderQuotaPill = (props: DshComposerSlotProps) => {
      const sessionId = props.sessionId
      const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
      return (
        <ConnectedQuotaPill
          store={store}
          api={api}
          remote={settingsRemote}
          locale={locale}
          changes={changes}
          navigation={navigation}
        />
      )
    }
    renderQuotaPill.displayName = 'AntigravityBoundQuotaPill'

    scope.effect(
      () =>
        registerComposerQuotaSlot(
          scope,
          {
            id: 'antigravity-quota',
            order: 1002,
            messages: () => resolveProviderUiMessages(locale),
          },
          renderQuotaPill,
        ),
      'antigravity-acp: composer quota slot',
    )

    const renderModelMenuOption = (props: DshModelMenuOptionsSlotProps) => {
      const sessionId = props.sessionId
      const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
      return <AgYModelMenuOption openPane={props.openPane} store={store} api={api} locale={locale} />
    }
    renderModelMenuOption.displayName = 'AntigravityBoundModelMenuOption'

    scope.effect(
      () =>
        registerModelMenuOptionSlot(
          scope,
          {
            id: 'antigravity-account-quota',
            order: 100,
            messages: () => resolveProviderUiMessages(locale),
          },
          renderModelMenuOption,
        ),
      'antigravity-acp: model menu option slot',
    )

    const renderModelMenuPane = (props: DshModelMenuPaneSlotProps) => (
      <ConnectedModelMenuPane
        locked={props.locked}
        reportFailure={props.reportFailure}
        api={api}
        locale={locale}
        navigation={navigation}
      />
    )
    renderModelMenuPane.displayName = 'AntigravityBoundModelMenuPane'

    scope.effect(
      () =>
        registerModelMenuPaneSlot(
          scope,
          {
            key: MODEL_MENU_PANE_KEY,
            messages: () => resolveProviderUiMessages(locale),
          },
          renderModelMenuPane,
        ),
      'antigravity-acp: model menu pane slot',
    )
  })
}

export default clientPlugin
