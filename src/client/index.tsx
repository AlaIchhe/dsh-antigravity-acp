/**
 * Web Client 插件入口（经 rolldown 打包成单文件 `dist/client.js`）。
 *
 * 硬契约：
 * - 不得导入任何 Node 原生模块（`tsconfig.client.json` 编译期锁定）；
 * - `remote.settings` 显式声明在 `inject` 中；
 * - `remote.antigravity` 绝不写进 `inject`（贡献型 remote 须在 `$mount` 后按需查询）。
 */
import {
  registerComposerQuotaSlot,
  registerProviderSettings,
} from 'dsh-provider-ui'
import type { SettingsSectionIconProps, SlotsServiceLike } from 'dsh-provider-ui'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { registerClientLocales } from './i18n.js'
import type { ClientLocaleServiceLike } from './i18n.js'
import { AgYQuotaPill } from './quota-view.js'
import type { ModelDirectoryStoreLike } from './quota-view.js'
import { createAntigravityClientApi, mountAntigravityRemote } from './remote.js'
import type { ClientContextLike } from './remote.js'
import { AntigravitySettingsCard } from './settings/SettingsCard.js'

interface ClientCordisContext extends ClientContextLike {
  slots: SlotsServiceLike
  modelDirectories?: { directoryFor(sessionId: string): { store: ModelDirectoryStoreLike } }
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientCordisContext) => void): void
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already registered/i.test(message)
}

function AntigravityNavIcon({ size }: SettingsSectionIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <circle cx="18" cy="18" r="10.5" stroke="currentColor" strokeWidth="2.4" />
      <path d="M18 11.4 L22.8 18 L18 24.6 L13.2 18 Z" fill="currentColor" />
      <circle cx="18" cy="7.5" r="2.2" fill="currentColor" />
      <circle cx="27.1" cy="23.2" r="1.8" fill="currentColor" />
    </svg>
  )
}

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote', 'remote.settings'],
  apply(ctx: ClientCordisContext): void {
    const getLocale = (): ClientLocaleServiceLike | undefined =>
      ctx.get?.('locale') as ClientLocaleServiceLike | undefined

    ctx.effect(() => registerClientLocales(getLocale()), 'antigravity-acp: locales')

    ctx.effect(() => {
      let disposed = false
      let unmount: (() => void | Promise<void>) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let attempts = 0

      const tryMount = async (): Promise<void> => {
        if (disposed || unmount !== undefined) return
        try {
          const release = await mountAntigravityRemote(ctx)
          if (disposed) {
            await release()
            return
          }
          unmount = release
        } catch (error) {
          if (disposed) return
          if (isAlreadyRegisteredError(error) && attempts < CLIENT_MOUNT_RETRY_LIMIT) {
            attempts += 1
            timer = setTimeout(() => { void tryMount() }, CLIENT_MOUNT_RETRY_MS)
            return
          }
          console.error(`[${PACKAGE_NAME}] remote 客户端挂载失败:`, error)
        }
      }

      void tryMount()

      return () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        const release = unmount
        unmount = undefined
        return release?.()
      }
    }, 'antigravity-acp: mount remote')

    const api = createAntigravityClientApi(ctx)

    registerProviderSettings(
      ctx,
      {
        id: 'antigravity-acp',
        order: 42,
        label: () => 'Antigravity ACP',
        icon: AntigravityNavIcon,
        inject: () => ({ remote: ctx.remote, api, locale: getLocale() }),
      },
      AntigravitySettingsCard,
    )

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      registerComposerQuotaSlot(
        scope,
        {
          id: 'antigravity-quota',
          order: 1002,
          inject: (sessionId: string) => ({
            store: scope.modelDirectories!.directoryFor(sessionId).store,
            api,
            remote: ctx.remote,
            locale: getLocale(),
          }),
        },
        AgYQuotaPill,
      )
    })
  },
}

export default clientPlugin
