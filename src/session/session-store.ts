/**
 * 持久化 ACP 会话映射表（format v3）。
 *
 * v1.0 核心简化与修复：
 * - 保留 `routeVersion`、`routeBase` 与 `accountId`：避免重启软失效、避免切档位判死对话、
 *   避免跨账号把旧账号的 sessionId 拿去新账号 `session/resume`；
 * - 方案 A 下进程内只有一个共享 `SessionCoordinator`，彻底移除跨 worker 的 `symbol`
 *   所有权/claim/unclaim 复杂度；
 * - 复用 `atomic-json.ts` 统一原子写。
 */
import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from '../core/guards.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'

/** 单一显式会话生命周期状态视图（从兼容的持久化标志位归一化派生）。 */
export type SessionStatus = 'active' | 'cancelled' | 'in-flight' | 'reset-pending'

export function sessionStatusOf(
  entry: Pick<SessionMapEntry, 'resetPending' | 'inFlight' | 'cancelled'>,
): SessionStatus {
  if (entry.resetPending === true) return 'reset-pending'
  if (entry.inFlight === true) return 'in-flight'
  if (entry.cancelled === true) return 'cancelled'
  return 'active'
}

export interface SessionMapEntry {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  /** 非 developer 对话主干的已发送条数（用于在历史 developer 快照退休后仍原位复用/resume）。 */
  coreSentCount?: number
  /** 非 developer 对话主干的前缀哈希。 */
  coreSentHash?: string
  /** 非 developer 对话主干的耐裁剪骨架前缀哈希（用于跨进程 resume 识别工具结果裁剪与图片 offload）。 */
  coreSkeletonHash?: string
  /** 已发送的 developer 消息短指纹序列（按发送顺序，用于识别纯退休与原地改写/中插）。 */
  sentDeveloperDigests?: readonly string[]
  outputHash: string
  /** 完整路由指纹（provider / 模型 / 思考档位 / system）。 */
  route: string
  /** 去掉思考档位的路由指纹：档位是可运行时调整的旋钮，只变它不该判定会话报废。 */
  routeBase?: string
  /** 去掉模型与思考档位的路由指纹（仅 provider / system）：用于区分同 provider 切模型与系统提示变化。 */
  routeSystem?: string
  routeVersion: number
  /** 建立该 ACP 会话时所属的账号 ID；切账号时走 `reset-fresh` 而非跨账号 resume。 */
  accountId?: string
  updatedAt: number
  /** 最近一次观测到的上下文前缀 token 水位（供跨进程 resume / fork 在热缓存窗口内延续基线）。 */
  lastContextTokens?: number
  /** 历史各轮回复的 `outputHash -> ACP messageId`（`agy 1.5.28+` 用于 `_meta.jetbrains.air.fork` 精确逐轮分叉）。 */
  turnMessageIds?: Record<string, string>
  cancelled?: boolean
  /** prompt 已发出但尚未正常收尾（用于崩溃/重启或取消超时后安全 `reset-fresh`，避免复用脏会话也避免误报无映射）。 */
  inFlight?: boolean
  /**
   * 已决定重建（`reset-fresh`）或远端明确返回 `-32002`（会话已失效），等待下一轮开新会话覆写。
   * 保留磁盘占位而非提前删除条目，防止 `openNew()` 瞬态失败或 `-32002` 后发生进程重启 / 插件重载，
   * 导致永久锁死为 `AGY_SESSION_UNRECOVERABLE`（Issue #23）。
   */
  resetPending?: boolean
}

interface SessionMapFile {
  format: number
  entries: Record<string, SessionMapEntry>
}

export const SESSION_MAP_FORMAT = 3
export const SESSION_MAP_MAX_ENTRIES = 500
export const SESSION_MAP_TTL_MS = 30 * 24 * 60 * 60 * 1000
const FILE_NAME = 'sessions.json'

export interface SessionMapPruneOptions {
  maxEntries?: number
  ttlMs?: number
  now?: number
}

/** 按 updatedAt 降序裁剪会话映射：移除超过 TTL 的陈旧条目，并限制最大保留条数。 */
export function pruneSessionMap(
  entries: Record<string, SessionMapEntry>,
  options: SessionMapPruneOptions = {},
): Record<string, SessionMapEntry> {
  const maxEntries = options.maxEntries ?? SESSION_MAP_MAX_ENTRIES
  const ttlMs = options.ttlMs ?? SESSION_MAP_TTL_MS
  const now = options.now ?? Date.now()
  const kept = Object.entries(entries)
    .filter(([, entry]) => !(ttlMs > 0 && entry.updatedAt > 0 && now - entry.updatedAt > ttlMs))
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
  const bounded = maxEntries > 0 && kept.length > maxEntries ? kept.slice(0, maxEntries) : kept
  return Object.fromEntries(bounded)
}

function mergeAndPruneSessionMap(
  onDisk: Record<string, SessionMapEntry>,
  entries: Record<string, SessionMapEntry>,
  deletedKeys?: ReadonlySet<string>,
  options?: SessionMapPruneOptions,
): Record<string, SessionMapEntry> {
  const merged: Record<string, SessionMapEntry> = { ...onDisk }
  if (deletedKeys) {
    for (const key of deletedKeys) delete merged[key]
  }
  for (const [key, entry] of Object.entries(entries)) {
    const existing = merged[key]
    if (existing === undefined || entry.updatedAt >= existing.updatedAt) merged[key] = entry
  }
  return pruneSessionMap(merged, options)
}

async function readSessionFileSig(cacheDir: string): Promise<string> {
  try {
    const st = await stat(join(cacheDir, FILE_NAME))
    return `${st.ino}:${st.mtimeMs}:${st.size}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'ENOENT'
    return ''
  }
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isShortDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

const MAX_TURN_MESSAGE_IDS = 64

function parseTurnMessageIds(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (!isHash(k) || typeof v !== 'string' || v.trim() === '') continue
    out[k] = v.trim()
    count += 1
    if (count >= MAX_TURN_MESSAGE_IDS) break
  }
  return count > 0 ? out : undefined
}

function parseDeveloperDigests(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every(isShortDigest)) return undefined
  return [...value]
}

export async function readSessionMap(cacheDir: string): Promise<Record<string, SessionMapEntry>> {
  const file = join(cacheDir, FILE_NAME)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SessionMapFile>
    if (parsed.format !== SESSION_MAP_FORMAT || !parsed.entries || typeof parsed.entries !== 'object') {
      return {}
    }
    const entries: Record<string, SessionMapEntry> = {}
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      if (!entry || typeof entry !== 'object') continue
      const row = entry as Partial<SessionMapEntry>
      if (typeof row.sessionId !== 'string' || row.sessionId === '') continue
      if (typeof row.cwd !== 'string' || row.cwd === '') continue
      if (!Number.isSafeInteger(row.sentCount) || row.sentCount === undefined || row.sentCount < 0) continue
      if (!isHash(row.sentHash) || !isHash(row.outputHash) || !isHash(row.route)) continue
      if (row.routeBase !== undefined && !isHash(row.routeBase)) continue
      if (row.routeSystem !== undefined && !isHash(row.routeSystem)) continue
      if (row.accountId !== undefined && (typeof row.accountId !== 'string' || row.accountId.trim() === '')) continue
      const routeVersion =
        typeof row.routeVersion === 'number' && Number.isSafeInteger(row.routeVersion) ? row.routeVersion : 0
      const coreSentCount =
        typeof row.coreSentCount === 'number' && Number.isSafeInteger(row.coreSentCount) && row.coreSentCount >= 0
          ? row.coreSentCount
          : undefined
      const coreSentHash = isHash(row.coreSentHash) ? row.coreSentHash : undefined
      const coreSkeletonHash = isHash(row.coreSkeletonHash) ? row.coreSkeletonHash : undefined
      const sentDeveloperDigests = parseDeveloperDigests(row.sentDeveloperDigests)
      const lastContextTokens =
        typeof row.lastContextTokens === 'number' &&
        Number.isSafeInteger(row.lastContextTokens) &&
        row.lastContextTokens > 0
          ? row.lastContextTokens
          : undefined
      const turnMessageIds = parseTurnMessageIds(row.turnMessageIds)
      entries[key] = {
        sessionId: row.sessionId,
        cwd: row.cwd,
        sentCount: row.sentCount,
        sentHash: row.sentHash,
        ...(coreSentCount !== undefined && coreSentHash !== undefined ? { coreSentCount, coreSentHash } : {}),
        ...(coreSentCount !== undefined && coreSkeletonHash !== undefined ? { coreSkeletonHash } : {}),
        ...(sentDeveloperDigests !== undefined ? { sentDeveloperDigests } : {}),
        outputHash: row.outputHash,
        route: row.route,
        ...(isHash(row.routeBase) ? { routeBase: row.routeBase } : {}),
        ...(isHash(row.routeSystem) ? { routeSystem: row.routeSystem } : {}),
        routeVersion,
        ...(typeof row.accountId === 'string' && row.accountId.trim() !== ''
          ? { accountId: row.accountId.trim() }
          : {}),
        updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
        ...(lastContextTokens !== undefined ? { lastContextTokens } : {}),
        ...(turnMessageIds !== undefined ? { turnMessageIds } : {}),
        ...(row.cancelled === true ? { cancelled: true } : {}),
        ...(row.inFlight === true ? { inFlight: true } : {}),
        ...(row.resetPending === true ? { resetPending: true } : {}),
      }
    }
    return entries
  } catch {
    return {}
  }
}

export interface SessionStoreBackend {
  load(): Promise<Record<string, SessionMapEntry>>
  save(entries: Record<string, SessionMapEntry>, deletedKeys?: ReadonlySet<string>): Promise<void> | void
  onError?(): void
}

export class SessionStore implements AsyncDisposable {
  #entries: Record<string, SessionMapEntry> = {}
  readonly #deleted = new Map<string, number>()
  #deleteSeq = 0
  #ready?: Promise<void>
  #writes: Promise<void> = Promise.resolve()
  #errorReported = false

  constructor(private readonly backend: SessionStoreBackend) {}

  async get(key: string): Promise<SessionMapEntry | undefined> {
    await this.#ensureLoaded()
    const entry = this.#entries[key]
    return entry ? { ...entry } : undefined
  }

  /** 读取内存中已加载的条目快照（不触发磁盘加载）；供已初始化后的同步状态更新路径使用。 */
  peek(key: string): SessionMapEntry | undefined {
    const entry = this.#entries[key]
    return entry ? { ...entry } : undefined
  }

  set(key: string, entry: SessionMapEntry): void {
    this.#deleted.delete(key)
    this.#entries[key] = { ...entry }
    this.#enqueue()
  }

  delete(key: string): void {
    delete this.#entries[key]
    this.#deleted.set(key, ++this.#deleteSeq)
    this.#enqueue()
  }

  async flush(): Promise<void> {
    await this.#writes
  }

  async close(): Promise<void> {
    await this.#ready
    await this.flush()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  async #ensureLoaded(): Promise<void> {
    this.#ready ??= this.backend.load().then(
      (entries) => {
        const merged: Record<string, SessionMapEntry> = { ...entries, ...this.#entries }
        for (const deletedKey of this.#deleted.keys()) {
          delete merged[deletedKey]
        }
        this.#entries = merged
      },
      () => {
        this.#reportError()
      },
    )
    await this.#ready
  }

  #enqueue(): void {
    const snapshot = structuredClone(this.#entries)
    const deletedSnapshot = new Map(this.#deleted)
    const deletedKeys = deletedSnapshot.size > 0 ? new Set(deletedSnapshot.keys()) : undefined
    this.#writes = this.#writes
      .then(async () => {
        await this.#ensureLoaded()
        await this.backend.save(snapshot, deletedKeys)
        for (const [key, seq] of deletedSnapshot) {
          if (this.#deleted.get(key) === seq) this.#deleted.delete(key)
        }
        this.#errorReported = false
      })
      .catch(() => {
        this.#reportError()
      })
  }

  #reportError(): void {
    if (!this.#errorReported) this.backend.onError?.()
    this.#errorReported = true
  }
}

export function createFileSessionStore(
  cacheDir: string,
  onError?: () => void,
  options?: SessionMapPruneOptions,
): SessionStore {
  let cachedSig: string | undefined
  let cachedDisk: Record<string, SessionMapEntry> | undefined

  return new SessionStore({
    load: async () => {
      const entries = await readSessionMap(cacheDir)
      cachedSig = await readSessionFileSig(cacheDir)
      cachedDisk = { ...entries }
      return entries
    },
    save: async (entries, deletedKeys) => {
      const currentSig = await readSessionFileSig(cacheDir)
      const onDisk =
        currentSig && currentSig === cachedSig && cachedDisk !== undefined
          ? cachedDisk
          : await readSessionMap(cacheDir).catch(() => ({}) as Record<string, SessionMapEntry>)
      const ordered = mergeAndPruneSessionMap(onDisk, entries, deletedKeys, options)
      try {
        await mkdir(cacheDir, { recursive: true })
        await writeAtomicJson(join(cacheDir, FILE_NAME), { format: SESSION_MAP_FORMAT, entries: ordered }, 0o600)
      } catch {
        cachedSig = undefined
        cachedDisk = undefined
        throw new Error('Session map write failed')
      }
      cachedSig = await readSessionFileSig(cacheDir)
      cachedDisk = { ...ordered }
    },
    onError,
  })
}
