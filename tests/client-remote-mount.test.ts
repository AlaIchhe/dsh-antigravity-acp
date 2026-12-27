import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { type ClientMountContext, createAntigravityClientApi, mountAntigravityRemote } from '../src/client/remote.js'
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
        dispose = await mountAntigravityRemote(ctx as unknown as ClientMountContext)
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

  it('uses the injected namespace once and stops the event stream on scope disposal', async () => {
    const calls: string[] = []
    let signal: AbortSignal | undefined
    const api = createAntigravityClientApi({
      get(name) {
        calls.push(name)
        return {
          async *watchEvents(s: AbortSignal) {
            signal = s
            await new Promise((resolve) => s.addEventListener('abort', resolve, { once: true }))
          },
          readQuota: async () => ({ status: 'ok', groups: [] }),
        }
      },
    })
    const dispose = api.startEventStream()
    expect((await api.readCurrentQuota()).status).toBe('ok')
    expect(signal?.aborted).toBe(false)
    dispose()
    expect(signal?.aborted).toBe(true)
    expect(calls).toEqual(['remote:antigravity'])
  })
})
