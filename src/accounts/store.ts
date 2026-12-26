/**
 * 账号列表的持久化：统一经 `atomic-fs.ts` 原子写，严格校验目录包含性（含符号链接逃逸防护）与 schema 版本。
 */
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isRecord } from '../core/guards.js'
import { writeAtomicJsonSync } from '../storage/atomic-fs.js'
import { accountsFilePath } from './paths.js'
import type { AccountRecord } from './types.js'

const FILE_VERSION = 1

export interface AccountsFile {
  version: number
  accounts: AccountRecord[]
  activeAccountId?: string
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/

export function isValidAccountId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id)
}

/**
 * 沿路径向上解析最近已存在祖先的 `realpathSync`，并拼回尚未落盘的尾段。
 * 用于在目标目录已存在或尚未创建时均能准确识别符号链接逃逸。
 */
function resolveCanonicalPath(targetPath: string): string {
  let current = resolve(targetPath)
  const suffix: string[] = []
  while (true) {
    try {
      const real = realpathSync(current)
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') return resolve(targetPath)
      const parent = dirname(current)
      if (parent === current) return resolve(targetPath)
      suffix.push(basename(current))
      current = parent
    }
  }
}

function isStrictDescendant(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function isContainedDir(baseDir: string, dir: unknown): dir is string {
  if (typeof dir !== 'string' || dir.length === 0) return false
  const root = resolve(baseDir)
  const target = resolve(dir)
  if (!isStrictDescendant(root, target)) return false
  return isStrictDescendant(resolveCanonicalPath(root), resolveCanonicalPath(target))
}

export function normalizeAccounts(baseDir: string, raw: unknown): AccountRecord[] {
  const source = isRecord(raw) ? raw : {}
  const rows = Array.isArray(source.accounts) ? source.accounts : []
  const seen = new Set<string>()
  const accounts: AccountRecord[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = row.id
    if (!isValidAccountId(id) || seen.has(id)) continue
    const dir = row.dir
    if (!isContainedDir(baseDir, dir)) continue
    const email = typeof row.email === 'string' && row.email.trim() ? row.email.trim().slice(0, 254) : undefined
    const authKind = row.authKind === 'gateway' || row.authKind === 'oauth' ? row.authKind : undefined
    const gatewayUrl =
      typeof row.gatewayUrl === 'string' && row.gatewayUrl.trim() ? row.gatewayUrl.trim().slice(0, 2048) : undefined
    const gatewayHost =
      typeof row.gatewayHost === 'string' && row.gatewayHost.trim() ? row.gatewayHost.trim().slice(0, 255) : undefined
    const autoSyncHostConfig = typeof row.autoSyncHostConfig === 'boolean' ? row.autoSyncHostConfig : undefined
    const alias =
      typeof row.alias === 'string' && row.alias.trim()
        ? row.alias.trim().slice(0, 80)
        : (email ?? (gatewayHost ? `Gateway (${gatewayHost})` : `账号 ${accounts.length + 1}`))
    const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : Date.now()
    seen.add(id)
    accounts.push({
      id,
      alias,
      ...(email ? { email } : {}),
      ...(authKind ? { authKind } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
      ...(gatewayHost ? { gatewayHost } : {}),
      ...(autoSyncHostConfig !== undefined ? { autoSyncHostConfig } : {}),
      dir,
      createdAt,
    })
  }
  return accounts
}

function readAccountsFile(file: string): AccountsFile | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const parsed = JSON.parse(raw) as unknown
  if (!isRecord(parsed)) {
    throw new Error(`账号文件结构无效（不是对象）: ${file}`)
  }
  if (typeof parsed.version === 'number' && parsed.version > FILE_VERSION) {
    throw new Error(`不支持的账号文件版本 ${parsed.version}（当前仅支持 <= ${FILE_VERSION}）: ${file}`)
  }
  if (!Array.isArray(parsed.accounts)) throw new Error(`账号文件缺少 accounts 数组: ${file}`)
  return {
    version: FILE_VERSION,
    accounts: parsed.accounts as AccountRecord[],
    ...(typeof parsed.activeAccountId === 'string' ? { activeAccountId: parsed.activeAccountId } : {}),
  }
}

export function loadAccountsFile(baseDir: string): AccountsFile {
  const primary = readAccountsFile(accountsFilePath(baseDir))
  if (primary) return { ...primary, accounts: normalizeAccounts(baseDir, primary) }
  return { version: FILE_VERSION, accounts: [] }
}

export function saveAccountsFile(baseDir: string, data: AccountsFile, knownIds?: ReadonlySet<string>): void {
  const own = normalizeAccounts(baseDir, data)
  const accounts = [...own]
  if (knownIds) {
    const seen = new Set(own.map((row) => row.id))
    for (const row of loadAccountsFile(baseDir).accounts) {
      if (knownIds.has(row.id) || seen.has(row.id)) continue
      accounts.push(row)
      seen.add(row.id)
    }
  }
  const payload: AccountsFile = {
    version: FILE_VERSION,
    accounts,
    ...(data.activeAccountId ? { activeAccountId: data.activeAccountId } : {}),
  }
  writeAtomicJsonSync(accountsFilePath(baseDir), payload, 0o600)
}

export function accountDirFor(baseDir: string, id: string): string {
  return join(baseDir, id)
}
