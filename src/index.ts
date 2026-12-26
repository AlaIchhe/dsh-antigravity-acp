/**
 * Cordis 插件入口（v1.0 纯装配根 Composition Root）。
 *
 * 只负责依赖装配、宿主事件接入与生命周期清理闭环：
 * - 单一 `AcpRuntimeManager`（方案 A：按账号共享常驻 ACP 进程，切账号优雅排空）
 * - 单一 `CatalogStore`（全局模型目录与按模型隔离的思考档位元数据）
 * - 单一 `AntigravityAcpAdapter`（多对话并发复用、取消宽限等待、会话恢复、MCP 桥）
 * - 单一 `AntigravityRemoteService`（`remote:antigravity` 统一 RPC 网关）
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { createAgyAuthDriver } from './accounts/agy-auth-driver.js'
import { AccountsManager } from './accounts/manager.js'
import { resolveAccountsDir } from './accounts/paths.js'
import { AntigravityRemoteService, registerAntigravityRemote, withStorageDirLock } from './remote/service.js'
import { AcpRuntimeManager } from './runtime/acp-runtime.js'
import {
  agyCliCandidates,
  createEphemeralConversationCleaner,
  createSubprocessCliRun,
  fetchAgyModels,
} from './runtime/agy-cli.js'
import { installAgyCli, resolveDefaultAgyCliInstallDir } from './runtime/agy-cli-install.js'
import { probeQuotaAllowance } from './runtime/agy-usage.js'
import { resolveCacheDir } from './runtime/binary.js'
import type { ProxySettings } from './runtime/proxy.js'
import { createLiveProxiedFetch, resolveHttpsProxy } from './runtime/proxy.js'
import { redactSensitiveText } from './runtime/redact.js'
import { AGY_PROVIDER_ID, AntigravityAcpAdapter } from './session/adapter.js'
import { CatalogStore } from './session/catalog-store.js'
import { createFileSessionStore } from './session/session-store.js'
import type { AntigravityPluginConfig } from './settings.js'
import { liveHostConfig } from './settings.js'
import type { InstallCliResult } from './shared/rpc-contract.js'

export { AGY_PROVIDER_ID } from './session/adapter.js'
export type { AntigravityHostConfig } from './settings.js'
export { Config } from './settings.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: string[][]): void
  }
}

export const name = 'llm-antigravity-acp'
export const inject = ['llm', 'subprocess']

export function apply(ctx: Context, rawConfig: AntigravityPluginConfig = {}): void {
  const config = liveHostConfig(rawConfig)
  const cacheDir = resolveCacheDir()

  const log = {
    info: (message: string) => ctx.logger?.info?.(message),
    warn: (message: string, error?: unknown) => {
      const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : ''
      ctx.logger?.warn?.(redactSensitiveText(`${message}${detail}`))
    },
  }

  const readProxySettings = (): ProxySettings | undefined => {
    const url = config.proxyUrl?.trim()
    return url ? { url } : undefined
  }

  const pluginFetch = createLiveProxiedFetch(() => resolveHttpsProxy(readProxySettings()))

  const findCli = (): string | undefined =>
    agyCliCandidates(process.env, homedir(), config.agyCliPath).find((candidate) => existsSync(candidate))

  const cliRun = createSubprocessCliRun(ctx.subprocess, readProxySettings)
  const ephemeralCleaner = createEphemeralConversationCleaner({
    run: (req) => withStorageDirLock(req.homeDir, () => cliRun(req)),
    resolveCliPath: findCli,
  })

  const notifyCatalogChanged = (): void => {
    ctx.emit('llm/models-updated', AGY_PROVIDER_ID)
  }

  let runtimeRef: AcpRuntimeManager | undefined
  let catalogRef: CatalogStore | undefined
  let adapterRef: AntigravityAcpAdapter | undefined

  const authDriver = createAgyAuthDriver({
    subprocess: ctx.subprocess,
    resolveCliPath: findCli,
    readProxy: readProxySettings,
    log,
  })

  const accounts = new AccountsManager({
    baseDir: resolveAccountsDir(),
    authDriver,
    beforeReplaceOrRemoveAccountDir: async (accountId) => {
      await runtimeRef?.retireForAccount(accountId).catch(() => undefined)
    },
    onChange: () => {
      catalogRef?.clearCliModels()
      notifyCatalogChanged()
      void runtimeRef?.retireIfAccountChanged().catch(() => undefined)
    },
    log,
  })

  let attachmentStore: AttachmentStore | undefined

  const catalog = new CatalogStore({
    cacheDir,
    readHiddenModels: () => config.hiddenModels,
    canReadImages: () => attachmentStore !== undefined,
    loadCliModels: async (_force, signal) => {
      const cliPath = findCli()
      if (!cliPath) return []
      await accounts.syncHostGatewayIfNeeded().catch(() => undefined)
      const account = accounts.active()
      if (!account) return []
      return fetchAgyModels(cliRun, cliPath, account.dir, signal)
    },
    onCatalogChanged: notifyCatalogChanged,
    log,
  })
  catalogRef = catalog

  const sessionStore = createFileSessionStore(cacheDir, () => {
    log.warn('antigravity-acp: 会话映射读写失败（恢复能力已降级）')
  })

  const runtime = new AcpRuntimeManager({
    subprocess: ctx.subprocess,
    readConfig: () => config,
    resolveAccount: () => accounts.active(),
    beforeResolveAccount: async () => {
      await accounts.syncHostGatewayIfNeeded()
    },
    cacheDir,
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    resolveOtelConfig: () => adapterRef?.ensureOtelConfig() ?? Promise.resolve(undefined),
    log,
  })
  runtimeRef = runtime

  const accountTierNames = new Map<string, string>()
  const unsubAccountTiers = accounts.subscribe((event) => {
    if (event.kind === 'remove' || event.kind === 'login') {
      accountTierNames.delete(event.accountId)
    }
  })

  const adapter = new AntigravityAcpAdapter({
    catalog,
    getLink: (handlers, signal) => runtime.getLink(handlers, signal),
    recycleLink: (link) => runtime.recycle(link),
    retireLink: (link) => runtime.retireLink(link),
    resolveAccount: () => accounts.active(),
    beforeListModels: async () => {
      await accounts.syncHostGatewayIfNeeded()
    },
    onTierObserved: (tierName, acc) => {
      if (acc?.id) accountTierNames.set(acc.id, tierName)
    },
    // 429 / 额度耗尽通告的交叉校验：绕开 Host 侧 2 分钟额度缓存，现场强制读一次 `agy usage --json`。
    probeQuotaAllowance: (model, account, signal, probeOptions) => {
      if (account?.authKind === 'gateway') return Promise.resolve('unknown')
      const cliPath = findCli()
      if (!cliPath) return Promise.resolve('unknown')
      return probeQuotaAllowance(cliRun, cliPath, model, account?.dir, signal, probeOptions)
    },
    isSeededSession: (dshSessionId) => {
      const sessions = ctx.get('sessions') as
        | { get?(id: string): { header?: { isSeeded?: boolean } } | undefined }
        | undefined
      return sessions?.get?.(dshSessionId)?.header?.isSeeded === true
    },
    resolveParentSessionId: (dshSessionId) => {
      // DSH 0.3.0 中普通 fork 省略 parentSession（仍保留 isSeeded: true 以走平滑 reset-fresh），
      // subagent / 侧边会话保留 parentSession，可触发 ACP session/fork 免冷重放。
      const sessions = ctx.get('sessions') as
        | { get?(id: string): { header?: { isSeeded?: boolean; parentSession?: string } } | undefined }
        | undefined
      const header = sessions?.get?.(dshSessionId)?.header
      if (header?.isSeeded !== true || !header.parentSession) return undefined
      return String(header.parentSession)
    },
    resolveSessionCwd: (dshSessionId) => {
      // 优先读取 DSH 工作目录服务（涵盖 session.header.cwd 初始值及 enter_worktree 等 workspace-root/change 动态切换），
      // 其次降级读取 session.header.cwd，最后回退 defaultDirectory；不依赖宿主进程 process.cwd()（Issue #29）。
      try {
        const sessions = ctx.get('sessions') as
          | { get?(id: string): { header?: { cwd?: string } } | undefined }
          | undefined
        const workingDirectory = ctx.get('workingDirectory') as
          | { get?(session: unknown): string | undefined; defaultDirectory?: string }
          | undefined
        const session = dshSessionId ? sessions?.get?.(dshSessionId) : undefined
        if (session) {
          const current = workingDirectory?.get?.(session)
          if (typeof current === 'string' && current.trim().length > 0) return current.trim()
          const headerCwd = session.header?.cwd
          if (typeof headerCwd === 'string' && headerCwd.trim().length > 0) return headerCwd.trim()
        }
        const fallback = workingDirectory?.defaultDirectory
        return typeof fallback === 'string' && fallback.trim().length > 0 ? fallback.trim() : undefined
      } catch {
        return undefined
      }
    },
    onEphemeralSessionClosed: (ephemeralSessionId, acc) => {
      ephemeralCleaner.enqueue(ephemeralSessionId, acc?.dir)
    },
    onLinkIdle: () => {
      void runtime.drainRetired().catch(() => undefined)
    },
    sessionStore,
    readSettings: () => ({
      resumeSessions: config.resumeSessions,
      cancelGraceMs: config.cancelGraceMs,
      idleRecycleMs: config.idleRecycleMs,
      promptTimeoutMs: config.promptTimeoutMs,
      bridgeParkSettleMs: config.bridgeParkSettleMs,
      enableNativeImageGeneration: config.enableNativeImageGeneration,
    }),
    canReadImages: () => attachmentStore !== undefined,
    readImage: (ref, signal) => {
      if (!attachmentStore) {
        throw LlmError.fromFailure({ message: '宿主附件服务不可用，无法读取图片', code: 'AGY_IMAGE_UNAVAILABLE' })
      }
      return attachmentStore.readImage(ref, signal)
    },
    log,
  })
  adapterRef = adapter

  // 弱依赖附件服务：动态感知图像输入能力。
  ctx.inject(['attachments'], (scope) => {
    const store = scope.attachments
    attachmentStore = store
    notifyCatalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === store) {
        attachmentStore = undefined
        notifyCatalogChanged()
      }
    })
  })

  // 响应隐藏模型、CLI 路径、代理地址与空闲回收时长等即时设置变更。
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'hiddenModels')) {
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'agyCliPath')) {
      catalog.clearCliModels()
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'proxyUrl' || path[0] === 'enableNativeImageGeneration')) {
      void runtime.retireIfRuntimeConfigChanged().catch(() => undefined)
    }
    if (paths.some((path) => path[0] === 'idleRecycleMs')) {
      adapter.refreshIdleTimer()
    }
  })

  // 宿主卸载内存活会话（含进程关闭/重启与 live → cold 切换）时仅释放内存句柄、MCP 作用域与
  // ACP 进程侧活跃会话，保留 sessions.json 持久化映射以便重新打开或重启后 session/resume。
  ctx.on('session/disposed', (session) => {
    try {
      adapter.releaseConversation(String(session.id))
    } catch (error) {
      log.warn('antigravity-acp: 释放已卸载会话失败', error)
    }
  })

  const unregisterAdapter = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)

  // 注册唯一 RPC 网关：`remote:antigravity`。
  registerAntigravityRemote(ctx)
  ctx.plugin(AntigravityRemoteService, {
    accounts,
    cacheDir,
    readPlanName: (accountId) => accountTierNames.get(accountId),
    resolveCli: () => {
      const cliPath = findCli()
      return cliPath ? { run: cliRun, cliPath } : undefined
    },
    listModels: async (force) => {
      try {
        await accounts.syncHostGatewayIfNeeded().catch(() => undefined)
        const activeAccount = accounts.active()
        if (!activeAccount) {
          return {
            status: 'ok',
            models: [],
            reason: 'no-account',
            message: '尚未配置 Antigravity 账号，请前往「账号」页登录、导入 RT 或导入网关配置',
            messageKey: 'rpc.models.noAccount',
          }
        }
        if (findCli()) await catalog.refreshCliModels(force)
        else if (force) await adapter.discoverModels()
        const models = await catalog.listAllModels(AGY_PROVIDER_ID)
        return {
          status: 'ok',
          models: models.map(({ id, name: modelName }) => ({
            id,
            name: modelName,
          })),
        }
      } catch (error) {
        return {
          status: 'error',
          models: [],
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        }
      }
    },
    installCli: async (onProgress): Promise<InstallCliResult> => {
      const existing = findCli()
      if (existing) {
        return {
          installed: false,
          message: `官方 CLI 已存在：${existing}`,
          messageKey: 'rpc.cli.alreadyInstalled',
          messageParams: { path: existing },
        }
      }
      const outcome = await installAgyCli({
        targetDir: resolveDefaultAgyCliInstallDir(),
        fetchImpl: pluginFetch as unknown as typeof fetch,
        onProgress,
      })
      catalogRef?.clearCliModels()
      notifyCatalogChanged()
      log.info(`antigravity-acp: 已安装官方 CLI ${outcome.version} → ${outcome.path}`)
      return {
        installed: true,
        message: `已安装官方 CLI ${outcome.version}（${outcome.path}）`,
        messageKey: 'rpc.cli.installed',
        messageParams: { version: outcome.version, path: outcome.path },
      }
    },
    log,
  })

  // 抑制自动表单生成，由自定义客户端卡片接管设置页。
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as {
      configure: (opts: { auto: boolean }, fiber: unknown) => () => void
    }
    settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'antigravity-acp: custom settings card')
  })

  // 卸载清理闭环（逆序释放）。
  ctx.effect(function* () {
    yield () => {
      ephemeralCleaner.dispose()
      unsubAccountTiers()
      accountTierNames.clear()
      unregisterAdapter()
    }
    yield async () => {
      try {
        await adapter.dispose()
      } finally {
        try {
          await runtime.dispose()
        } finally {
          try {
            await accounts.dispose()
          } finally {
            try {
              await sessionStore.close()
            } finally {
              await pluginFetch.close()
            }
          }
        }
      }
    }
  }, 'antigravity-acp: lifecycle teardown')
}
