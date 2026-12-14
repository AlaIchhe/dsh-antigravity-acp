/**
 * 账号登录 / RT 导入事务原语：
 * - 单一判别联合 `ActiveAuthOp`（统一 `starting` / `interactive` / `importing` 并发互斥与取消）；
 * - 统一的 `LoginTarget` 校验与暂存目录准备（`staging` 非空）；
 * - 统一的暂存目录原子替换、回滚与失败日志告警。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgyInteractiveLoginSession } from './agy-auth-driver.js'
import { accountDirFor, isValidAccountId } from './store.js'
import { type AccountRecord, SYSTEM_ACCOUNT_ID } from './types.js'

export interface AccountsLogger {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface LoginTarget {
  readonly kind: 'add' | 'relogin'
  readonly id: string
  readonly alias?: string
  readonly staging: string
  readonly home: string
}

export type ActiveAuthOp =
  | {
      readonly kind: 'starting'
      readonly target: LoginTarget
      readonly abort: AbortController
      cancelled: boolean
      done?: Promise<void>
    }
  | {
      readonly kind: 'interactive'
      readonly target: LoginTarget
      readonly abort: AbortController
      readonly session: AgyInteractiveLoginSession
      cancelled: boolean
      done?: Promise<void>
    }
  | {
      readonly kind: 'importing'
      readonly target: LoginTarget
      readonly abort: AbortController
      cancelled: boolean
      done?: Promise<void>
    }

export interface PrepareTargetOptions {
  readonly mode: 'add' | 'relogin'
  readonly id?: string
  readonly alias?: string
  readonly stagingKind: 'login' | 'rt'
  readonly systemReloginMessage: string
  readonly baseDir: string
  readonly accounts: readonly AccountRecord[]
  readonly now: () => number
  readonly randomId: () => string
}

export function prepareLoginTarget(opts: PrepareTargetOptions): LoginTarget {
  if (opts.mode === 'relogin') {
    const id = opts.id?.trim() ?? ''
    if (id === SYSTEM_ACCOUNT_ID) throw new Error(opts.systemReloginMessage)
    const record = opts.accounts.find((row) => row.id === id)
    if (!record) throw new Error('账号不存在或已删除')
    const staging = join(opts.baseDir, `.staging-${opts.stagingKind}-${record.id}-${opts.now()}`)
    return { kind: 'relogin', id: record.id, alias: record.alias, staging, home: record.dir }
  }
  const id = opts.randomId()
  if (!isValidAccountId(id)) throw new Error('生成的账号标识不合法')
  const home = accountDirFor(opts.baseDir, id)
  const staging =
    opts.stagingKind === 'rt' ? join(opts.baseDir, `.staging-rt-${id}`) : join(opts.baseDir, `.staging-${id}`)
  const alias = opts.alias?.trim().slice(0, 80) || undefined
  return { kind: 'add', id, ...(alias ? { alias } : {}), staging, home }
}

/** 取消当前认证事务（触发 `AbortController` 与交互会话终止），返回关联的完成期约（若有）。 */
export function abortAuthOp(op: ActiveAuthOp): Promise<void> | undefined {
  op.cancelled = true
  op.abort.abort()
  if (op.kind === 'interactive') {
    op.session.cancel()
  }
  return op.done
}

/**
 * 等待取消中的事务子进程在短窗口内退出后再删除暂存目录，避免子进程仍在写盘时产生 `EBUSY` 竞态；
 * 若底层驱动未响应 signal，则在超时后平滑返回，由事务自身 `finally` 收尾。
 */
export async function settleAuthOpBounded(done: Promise<void> | undefined, waitMs: number): Promise<boolean> {
  if (!done) return true
  let settled = false
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs)
    timer.unref?.()
    done.then(
      () => {
        settled = true
        clearTimeout(timer)
        resolve()
      },
      () => {
        settled = true
        clearTimeout(timer)
        resolve()
      },
    )
  })
  return settled
}

export async function removePathQuietly(path: string | undefined, log?: AccountsLogger): Promise<void> {
  if (!path) return
  try {
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    log?.warn?.(`antigravity-acp: 清理账号目录失败 (${path})`, error)
  }
}

export async function replaceAccountDir(
  baseDir: string,
  staging: string,
  targetHome: string,
  now: () => number,
  log?: AccountsLogger,
): Promise<void> {
  await mkdir(baseDir, { recursive: true })
  if (!existsSync(targetHome)) {
    await rename(staging, targetHome)
    return
  }
  const backup = join(baseDir, `.staging-backup-${now()}-${randomBytes(4).toString('hex')}`)
  await rename(targetHome, backup)
  try {
    await rename(staging, targetHome)
  } catch (error) {
    await rename(backup, targetHome).catch(() => undefined)
    throw error
  }
  await removePathQuietly(backup, log)
}

export function cleanupStagingDirs(baseDir: string, log?: AccountsLogger): void {
  try {
    if (!existsSync(baseDir)) return
    for (const name of readdirSync(baseDir)) {
      if (name.startsWith('.staging-')) {
        rmSync(join(baseDir, name), { recursive: true, force: true })
      }
    }
  } catch (error) {
    log?.warn?.('antigravity-acp: 启动时清理遗留暂存目录失败', error)
  }
}
