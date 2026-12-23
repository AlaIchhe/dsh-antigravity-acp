import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  type ClientContextLike,
  createAntigravityClientApi,
  createSettingsRemoteFacade,
  mountAntigravityRemote,
} from '../src/client/remote.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME } from '../src/shared/rpc-contract.js'

class TypertProbe extends Service {
  readonly contributions: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, 'typert')
  }

  register(contribution: unknown): () => void {
    this.contributions.push(contribution)
    return () => {}
  }
}

class RemoteProbe extends Service {
  readonly mounted: Array<{ package: string; descriptors: unknown[] }> = []

  constructor(ctx: Context) {
    super(ctx, 'remote')
  }

  async $mount(spec: { package: string; descriptors: unknown[] }): Promise<() => void> {
    // Same access pattern as dsh-api-gateway's mountContribution: it reads
    // `typert` from `this.ctx`, which must resolve through Cordis's shadow
    // context (the gateway's context that injected `typert`).
    ;(this.ctx as unknown as { typert: TypertProbe }).typert.register(spec)
    this.mounted.push(spec)
    return () => {}
  }
}

describe('mountAntigravityRemote', () => {
  it('keeps the gateway shadow context by calling ctx.remote.$mount as a method', async () => {
    const root = new Context()
    let typert: TypertProbe | undefined
    let remote: RemoteProbe | undefined
    await root.plugin({
      name: 'typert-probe',
      apply(ctx) {
        typert = new TypertProbe(ctx)
      },
    })
    await root.plugin({
      name: 'gateway-probe',
      inject: ['typert'],
      apply(ctx) {
        remote = new RemoteProbe(ctx)
      },
    })

    let dispose: (() => void | Promise<void>) | undefined
    await root.plugin({
      name: 'client-probe',
      inject: ['remote'],
      async apply(ctx) {
        dispose = await mountAntigravityRemote(ctx as unknown as ClientContextLike)
      },
    })

    expect(dispose).toBeTypeOf('function')
    expect(remote?.mounted).toHaveLength(1)
    expect(remote?.mounted[0]?.package).toBe(PACKAGE_NAME)
    expect(remote?.mounted[0]?.descriptors).toHaveLength(ANTIGRAVITY_REMOTE_INVOCATIONS.length)
    expect(typert?.contributions).toHaveLength(1)

    await dispose?.()
    await root.fiber.dispose()
  })

  it('resolves both DSH 0.4.x colon keys (remote:*) and DSH 0.3.x dot keys (remote.*) without touching uninjected ctx.remote.settings', async () => {
    for (const sep of [':', '.'] as const) {
      let mutatedWith: unknown[] | undefined
      const settingsFace = {
        describe: async () => ({ writable: true, namespaces: [] }),
        mutate: async (...args: unknown[]) => {
          mutatedWith = args
          return { ok: true }
        },
      }
      const agyFace = {
        readQuota: async () => ({ status: 'ok', updatedAt: '2026-12-24T00:00:00Z', groups: [] }),
        listModels: async () => ({ status: 'ok', models: [] }),
        listAccounts: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        startAccountLogin: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        importAccountRefreshToken: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        submitAccountCallback: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        cancelAccountLogin: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        activateAccount: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        removeAccount: async () => ({
          accounts: [],
          activeAccountId: 'system',
          auth: { phase: 'idle' },
          cliInstalled: true,
        }),
        installCli: async () => ({ installed: true, message: 'ok' }),
        getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
        maintainStorage: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
      }

      const ctx: ClientContextLike = {
        get: (name) => {
          if (name === `remote${sep}antigravity`) return agyFace
          if (name === `remote${sep}settings`) return settingsFace
          return undefined
        },
        remote: {
          $on: () => () => undefined,
          get settings(): never {
            throw new Error(`unexpected direct ctx.remote.settings access (${sep})`)
          },
        },
      }

      const api = createAntigravityClientApi(ctx)
      const snap = await api.readCurrentQuota()
      expect(snap.status).toBe('ok')

      const facade = createSettingsRemoteFacade(ctx)
      expect(await facade?.settings?.describe()).toEqual({ writable: true, namespaces: [] })
      expect(await facade?.settings?.mutate('llm-antigravity-acp', [{ op: 'set', path: ['a'], value: 1 }], 2)).toEqual({
        ok: true,
      })
      expect(mutatedWith).toEqual(['llm-antigravity-acp', [{ op: 'set', path: ['a'], value: 1 }], 2])
    }
  })
})
