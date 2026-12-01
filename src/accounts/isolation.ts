/**
 * 官方 `agy` 多账号目录隔离与只读元数据校验。
 *
 * 原则：
 * - 常规登录、状态探测、额度取数与对话启动均**不打开或读取** `agy` 的凭据文件内容；
 * - 隔离账号统一使用 `<accountDir>/.gemini/antigravity-cli`，经官方 `--gemini-dir`、
 *   `--app-data-dir antigravity-cli` 与 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 隔离；
 * - 登录/导入期间以 `.dsh-isolation-unverified` 实施 fail-closed 保护：唯有官方 `agy`
 *   确实在隔离目录落盘并完成隔离验证后才移除标记，防止静默退回系统钥匙串；
 * - 唯一写凭据入口仅限显式「导入 Refresh Token」：仅写入不含 `client_id` / `client_secret`
 *   的过期种子文件，后续换发与校验全部交由官方 `agy` 自身完成。
 */
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { writeAtomicJson } from '../storage/atomic-json.js'

export const APP_DATA_DIR_NAME = 'antigravity-cli'
export const CLI_TOKEN_FILENAME = 'antigravity-oauth-token'
export const CLI_TOKEN_SUBPATH = ['.gemini', APP_DATA_DIR_NAME, CLI_TOKEN_FILENAME] as const
export const ISOLATION_UNVERIFIED_FILENAME = '.dsh-isolation-unverified'

/** `agy` 或操作系统在未登录时就可能写入 `appDataDir` 的非凭据文件（实测 `agy 1.5.18–1.5.21`）。 */
const NON_STORE_APPDATA_NAMES = new Set([
  'installation_id',
  'jetski_state.pbtxt',
  'last_check.timestamp',
  'cli.log',
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
  'conversation_summaries.db-journal',
  'jetbox_summaries_proto.pb',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
])

const MAX_EMAIL_LEN = 254
const EMAIL_SHAPE = /^[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/
const LOG_EMAIL_PATTERNS = [
  /OAuth: authenticated successfully as (\S+)/g,
  /applyAuthResult: email=([^,\s]+)/g,
] as const

export interface StoreFileStat {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly ino: number
}

export function geminiDirOf(accountDir: string): string {
  return join(accountDir, '.gemini')
}

export function appDataDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', APP_DATA_DIR_NAME)
}

export function isolationUnverifiedFileOf(accountDir: string): string {
  return join(accountDir, ISOLATION_UNVERIFIED_FILENAME)
}

export function ensureAccountSubdirs(accountDir: string): void {
  mkdirSync(appDataDirOf(accountDir), { recursive: true, mode: 0o700 })
}

/** 是否为官方 `agy` CLI（支持 `--gemini-dir` 与 `--app-data-dir`）。 */
export function isAgyCliExecutable(executablePath: string): boolean {
  const base = basename(executablePath).toLowerCase()
  return base === 'agy' || base === 'agy.exe'
}

/** 为官方 `agy acp` 构造隔离目录参数；系统账号或旧版独立 `agy_acp_server` 返回空数组。 */
export function isolationArgsForAccount(executablePath: string, accountDir?: string): string[] {
  if (!accountDir || !isAgyCliExecutable(executablePath)) return []
  return ['--gemini-dir', geminiDirOf(accountDir), '--app-data-dir', APP_DATA_DIR_NAME]
}

export function isIsolationUnverified(accountDir: string): boolean {
  try {
    lstatSync(isolationUnverifiedFileOf(accountDir))
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code !== 'ENOENT'
  }
}

export function markIsolationUnverified(accountDir: string): void {
  mkdirSync(accountDir, { recursive: true, mode: 0o700 })
  writeFileSync(isolationUnverifiedFileOf(accountDir), `${new Date().toISOString()}\n`, { mode: 0o600 })
}

export function clearIsolationUnverified(accountDir: string): void {
  rmSync(isolationUnverifiedFileOf(accountDir), { force: true })
}

function isNonStoreAppDataName(name: string): boolean {
  const lower = name.toLowerCase()
  return NON_STORE_APPDATA_NAMES.has(lower)
    || lower.endsWith('.log')
    || lower.startsWith('.dsh-')
    || lower.includes('.broken-')
}

/**
 * 仅通过目录元数据（`readdirSync` + `lstatSync`，绝不打开或读取文件内容）
 * 快照 `<accountDir>/.gemini/antigravity-cli` 下由 `agy` 写入的非空凭据存储文件。
 */
export function snapshotIsolatedStoreFiles(accountDir: string): Map<string, StoreFileStat> {
  const files = new Map<string, StoreFileStat>()
  const dir = appDataDirOf(accountDir)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return files
  }
  for (const name of names) {
    if (isNonStoreAppDataName(name)) continue
    try {
      const stat = lstatSync(join(dir, name))
      if (stat.isFile() && stat.size > 0) {
        files.set(name, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino })
      }
    } catch {
      // 文件已消失或不可访问
    }
  }
  return files
}

export function hasIsolatedStoreFile(accountDir: string): boolean {
  return snapshotIsolatedStoreFiles(accountDir).size > 0
}

export function hasVerifiedIsolatedSignIn(accountDir: string): boolean {
  return hasIsolatedStoreFile(accountDir) && !isIsolationUnverified(accountDir)
}

export function hasUpdatedIsolatedStoreFile(
  before: ReadonlyMap<string, StoreFileStat>,
  after: ReadonlyMap<string, StoreFileStat>,
): boolean {
  for (const [name, stat] of after.entries()) {
    const prev = before.get(name)
    if (
      !prev
      || prev.size !== stat.size
      || prev.mtimeMs !== stat.mtimeMs
      || prev.ctimeMs !== stat.ctimeMs
      || prev.ino !== stat.ino
    ) {
      return true
    }
  }
  return false
}

/**
 * 从官方 `agy acp --log-file` 日志中提取最后一次记录的登录邮箱（不含任何凭据）。
 */
export function emailFromAgyLog(text: string): string | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined
  for (const pattern of LOG_EMAIL_PATTERNS) {
    let found: string | undefined
    for (const match of text.matchAll(pattern)) {
      if (match[1]) found = match[1]
    }
    if (found && found.length <= MAX_EMAIL_LEN && EMAIL_SHAPE.test(found)) {
      return found
    }
  }
  return undefined
}

/**
 * 为「导入 Refresh Token」在隔离账号目录写入最小过期种子文件（0600 原子落盘）。
 *
 * 不含任何 `client_id` / `client_secret`，也不调用 Google OAuth HTTP；
 * 写入后立刻交由官方 `agy` 自身用内置 OAuth 客户端刷新、校验并回写正式凭据。
 */
export async function writeRefreshTokenSeed(accountDir: string, refreshToken: string): Promise<string> {
  const tokenPath = join(accountDir, ...CLI_TOKEN_SUBPATH)
  await writeAtomicJson(tokenPath, {
    token: {
      access_token: '',
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
  }, 0o600)
  return tokenPath
}
