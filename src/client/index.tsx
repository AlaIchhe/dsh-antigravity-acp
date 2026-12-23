/**
 * Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
 *
 * 全面适配 `dsh-provider-ui@1.2.3`：
 * - 通过 `registerProviderSettings` 完成双槽位注册（`settings.section` + `plugins.bundle.config`，
 *   遵循联合类型 `DshSettingsPageProps` 与内部 `ctx.inject(['slots', 'theme', 'uiResponsive'])` 生命周期契约）；
 * - 通过 `registerComposerQuotaSlot` 自动桥接 `DocumentPortal` / `DocumentViewport` / `Theme` / `Mobile`；
 * - 通过 `registerModelMenuOptionSlot` + `registerModelMenuPaneSlot` 在模型选择器内提供 Antigravity 账号切换与额度子面板；
 * - `remote:antigravity` 绝不写进 `inject`，采用共享 `startConflictRetry` 挂载并启动 `watchEvents` 实时流。
 */
import {
  type Disposer,
  type DshClientContext,
  type DshComposerSlotProps,
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  type DshSettingsPageProps,
  type DshSettingsSectionIconProps,
  type DshSlotRegistry,
  registerComposerQuotaSlot,
  registerModelMenuOptionSlot,
  registerModelMenuPaneSlot,
  registerProviderSettings,
} from 'dsh-provider-ui'
import { startConflictRetry } from '../shared/retry.js'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { type ClientLocaleServiceLike, registerClientLocales, resolveProviderUiMessages } from './i18n.js'
import { AgYModelMenuOption, AgYModelMenuPane, MODEL_MENU_PANE_KEY } from './model-menu.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike } from './quota-view.js'
import {
  type ClientContextLike,
  createAntigravityClientApi,
  createSettingsRemoteFacade,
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

const clientPlugin = {
  name: PACKAGE_NAME,
  // 仅声明顶层稳定服务键；`remote:settings` / `remote.settings` 由 `createSettingsRemoteFacade`
  // 经 `ctx.get()` 动态解析，同时兼容 DSH 0.3.x（点号）与 0.4.x（冒号，不依赖过渡期 P19 兼容）。
  inject: ['slots', 'remote', 'theme', 'uiResponsive'],
  apply(ctx: ClientCordisContext): void {
    const getLocale = (): ClientLocaleServiceLike | undefined =>
      ctx.get?.('locale') as ClientLocaleServiceLike | undefined

    ctx.effect(() => registerClientLocales(getLocale()), 'antigravity-acp: locales')

    const api = createAntigravityClientApi(ctx)
    const settingsRemote = createSettingsRemoteFacade(ctx)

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

    ctx.effect(() => api.startEventStream(), 'antigravity-acp: watch host events')

    function BoundSettingsPage(_props: DshSettingsPageProps) {
      return <AntigravitySettingsCard remote={settingsRemote} api={api} locale={getLocale()} />
    }
    BoundSettingsPage.displayName = 'AntigravityBoundSettingsPage'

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
            messages: () => resolveProviderUiMessages(getLocale()),
          },
          BoundSettingsPage,
        ),
      'antigravity-acp: settings slots',
    )

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      const renderQuotaPill = (props: DshComposerSlotProps) => {
        const sessionId = props.sessionId
        const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
        return <AgYQuotaPill store={store} api={api} remote={settingsRemote} locale={getLocale()} />
      }
      renderQuotaPill.displayName = 'AntigravityBoundQuotaPill'

      scope.effect(
        () =>
          registerComposerQuotaSlot(
            scope,
            {
              id: 'antigravity-quota',
              order: 1002,
              messages: () => resolveProviderUiMessages(getLocale()),
            },
            renderQuotaPill,
          ),
        'antigravity-acp: composer quota slot',
      )

      const renderModelMenuOption = (props: DshModelMenuOptionsSlotProps) => {
        const sessionId = props.sessionId
        const store = sessionId ? scope.modelDirectories?.directoryFor(sessionId)?.store : undefined
        return <AgYModelMenuOption openPane={props.openPane} store={store} api={api} locale={getLocale()} />
      }
      renderModelMenuOption.displayName = 'AntigravityBoundModelMenuOption'

      scope.effect(
        () =>
          registerModelMenuOptionSlot(
            scope,
            {
              id: 'antigravity-account-quota',
              order: 100,
              messages: () => resolveProviderUiMessages(getLocale()),
            },
            renderModelMenuOption,
          ),
        'antigravity-acp: model menu option slot',
      )

      const renderModelMenuPane = (props: DshModelMenuPaneSlotProps) => (
        <AgYModelMenuPane locked={props.locked} reportFailure={props.reportFailure} api={api} locale={getLocale()} />
      )
      renderModelMenuPane.displayName = 'AntigravityBoundModelMenuPane'

      scope.effect(
        () =>
          registerModelMenuPaneSlot(
            scope,
            {
              key: MODEL_MENU_PANE_KEY,
              messages: () => resolveProviderUiMessages(getLocale()),
            },
            renderModelMenuPane,
          ),
        'antigravity-acp: model menu pane slot',
      )
    })
  },
}

export default clientPlugin
