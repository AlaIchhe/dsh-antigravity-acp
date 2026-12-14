/**
 * Issue #13 极窄白名单路径守卫：
 * 仅允许 `agy` 原生只读 `read_file` / `view_file` 在当前回合已回传工具图片的前提下，
 * 读取位于当前账号当前会话 `.../brain/<sessionId>/.system_generated/steps/<N>/media_<I>.<ext>` 的落盘图片。
 *
 * 全链路 fail-closed：拒绝控制字符、双斜杠 Windows 盘符 URI、设备前缀、NTFS ADS、`..` 遍历与越界符号链接。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { isRecord } from '../core/guards.js'

const NATIVE_MEDIA_READ_TOOLS = new Set(['read_file', 'view_file'])
const MEDIA_PATH_FIELDS = ['Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'absolute_path'] as const
const OFFLOADED_MEDIA_TAIL_RE =
  /(?:^|\/)brain\/([^/]+)\/\.system_generated\/steps\/\d+\/media_\d+(?:_[0-9a-f]+)?\.(?:png|jpe?g|webp|gif)$/i

const CONTROL_CHARS_RE = /[\x00-\x1f]/
const WIN_DEVICE_PREFIX_RE = /^(?:\\\\|\/\/)[?.][\\/]/
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:(?=[\\/])/

export function stripFileScheme(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return undefined
  if (!/^file:\/\//i.test(trimmed)) return trimmed
  // WHATWG URL 会将双斜杠 Windows 盘符 URI（file://C:/...）静默规范化为 file:///C:/...，须显式拒绝
  if (/^file:\/\/[A-Za-z]:/i.test(trimmed)) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'file:') return undefined
  if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') return undefined
  let out: string
  try {
    out = fileURLToPath(parsed)
  } catch {
    try {
      out = decodeURIComponent(parsed.pathname)
    } catch {
      return undefined
    }
  }
  if (!out || CONTROL_CHARS_RE.test(out)) return undefined
  const winDrive = /^\/([A-Za-z]:[\\/].*)$/.exec(out)
  return winDrive ? winDrive[1]! : out
}

export function hasUnsafePathSyntax(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHARS_RE.test(rawPath)) return true
  if (WIN_DEVICE_PREFIX_RE.test(rawPath)) return true
  const withoutDrive = rawPath.replace(WIN_DRIVE_PREFIX_RE, '')
  // 拒绝 NTFS Alternate Data Streams（如 media_0.png:stream / ::$DATA）与无斜杠相对盘符（C:foo）
  if (withoutDrive.includes(':')) return true
  for (const segment of withoutDrive.split(/[\\/]+/)) {
    if (!segment) continue
    if (segment === '..' || (segment.length > 1 && segment.endsWith('.')) || segment.endsWith(' ')) {
      return true
    }
  }
  return false
}

function toPosixComparable(pathText: string): string {
  const unified = pathText.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(unified) ? unified.toLowerCase() : unified
}

function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined
}

/**
 * 解析用于边界 containment 判定的真实路径（fail-closed）：
 * - `realpathSync` 命中直接返回；
 * - 遇到 `ELOOP`（符号链接循环）、`EACCES`/`EPERM` 等非 `ENOENT`/`ENOTDIR` 错误一律拒绝（返回 `undefined`）；
 * - 遇到 `ENOENT`/`ENOTDIR` 时：
 *   - 非 Windows 主机上的 Windows 盘符路径（跨平台测试/字符串路径）保留原样交给正则与前缀判定；
 *   - 本机路径先通过 `lstatSync` 拒绝悬空/断链符号链接，再回溯最深存在祖先做 `realpathSync`，
 *     确保任何符号链接祖先逃逸出 `allowedBrainRoots` 时均无法绕过。
 */
function resolveForContainment(rawPath: string): string | undefined {
  try {
    return realpathSync(rawPath)
  } catch (error) {
    const code = errnoCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
    if (WIN_DRIVE_PREFIX_RE.test(rawPath) && process.platform !== 'win32') return rawPath

    try {
      const stat = lstatSync(rawPath)
      if (stat.isSymbolicLink()) return undefined
    } catch (statError) {
      const statCode = errnoCode(statError)
      if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') return undefined
    }

    const abs = WIN_DRIVE_PREFIX_RE.test(rawPath) ? rawPath : resolve(rawPath)
    const tail: string[] = []
    let cursor = abs
    for (;;) {
      const parent = dirname(cursor)
      if (parent === cursor) return abs
      tail.unshift(basename(cursor))
      cursor = parent
      try {
        const realParent = realpathSync(cursor)
        return join(realParent, ...tail)
      } catch (ancError) {
        const ancCode = errnoCode(ancError)
        if (ancCode !== 'ENOENT' && ancCode !== 'ENOTDIR') return undefined
      }
    }
  }
}

function isInsideBrainSteps(resolvedTarget: string, sessionId: string, allowedBrainRoots: readonly string[]): boolean {
  if (allowedBrainRoots.length === 0) return false
  const targetComparable = toPosixComparable(resolvedTarget)
  for (const root of allowedBrainRoots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue
    if (hasUnsafePathSyntax(root)) continue
    const resolvedRoot = resolveForContainment(root)
    if (!resolvedRoot) continue
    const expectedSteps = join(resolvedRoot, sessionId, '.system_generated', 'steps')
    if (WIN_DRIVE_PREFIX_RE.test(resolvedRoot) || WIN_DRIVE_PREFIX_RE.test(resolvedTarget)) {
      const prefix = `${toPosixComparable(expectedSteps).replace(/\/+$/, '')}/`
      if (targetComparable.startsWith(prefix)) return true
      continue
    }
    const rel = relative(normalize(expectedSteps), normalize(resolvedTarget))
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) return true
  }
  return false
}

/**
 * 四重锁死极窄白名单（Issue #13）：当且仅当本回合已向 `agy` 回传过工具图片时，
 * 允许 `agy` 原生只读 `read_file` / `view_file` 读取当前账号当前会话刚落盘的
 * `.../brain/<sessionId>/.system_generated/steps/<N>/media_<I>.<ext>` 图片文件。
 */
export function matchOffloadedMediaRead(
  request: RequestPermissionRequest,
  context: {
    sessionId: string
    hasDeliveredImage: boolean
    allowedBrainRoots?: readonly string[]
  },
): string | undefined {
  if (!context.hasDeliveredImage) return undefined
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  const name = request.toolCall.name
  if (typeof name !== 'string' || !NATIVE_MEDIA_READ_TOOLS.has(name)) return undefined
  const kind = request.toolCall.kind
  if (kind != null && kind !== 'read') return undefined

  const input = isRecord(request.toolCall.rawInput) ? request.toolCall.rawInput : undefined
  const candidates: string[] = []
  if (input) {
    for (const field of MEDIA_PATH_FIELDS) {
      const value = input[field]
      if (typeof value === 'string' && value.trim().length > 0) candidates.push(value)
    }
  }
  const locations = request.toolCall.locations
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc.path === 'string' && loc.path.trim().length > 0) {
        candidates.push(loc.path)
      }
    }
  }
  if (candidates.length === 0) return undefined

  let canonicalFirst: string | undefined
  for (const raw of candidates) {
    const stripped = stripFileScheme(raw)
    if (!stripped || hasUnsafePathSyntax(stripped)) return undefined
    const resolved = resolveForContainment(stripped)
    if (!resolved) return undefined
    const posix = resolved.replace(/\\/g, '/')
    const matched = OFFLOADED_MEDIA_TAIL_RE.exec(posix)
    if (!matched || matched[1] !== context.sessionId) return undefined
    if (!isInsideBrainSteps(resolved, context.sessionId, context.allowedBrainRoots ?? [])) return undefined
    const comparable = toPosixComparable(resolved)
    if (canonicalFirst === undefined) canonicalFirst = comparable
    else if (canonicalFirst !== comparable) return undefined
  }
  return stripFileScheme(candidates[0]!)
}
