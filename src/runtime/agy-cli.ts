/**
 * 官方 `agy` CLI 的只读取数通道：模型清单（`models`）、套餐额度（`usage --json`）与
 * AI Credits（`-p /credits`）。绝不发对话、绝不写凭据，子进程一律经 ctx.subprocess。
 */
import { homedir } from 'node:os'
import { dirname, posix, win32 } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { CreditsSnapshot, QuotaBucket, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { buildSubprocessEnv } from './process-env.js'
import type { ProxySettings } from './proxy.js'
import { redactSensitiveText } from './redact.js'

export interface CliRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface CliRunRequest {
  argv: readonly string[]
  timeoutMs?: number
  homeDir?: string
}

export type CliRun = (request: CliRunRequest) => Promise<CliRunResult>

export const AGY_CLI_TIMEOUT_MS = 45_000
/** Host 侧额度快照缓存有效期（CLI 单次冷启约 6–7s，2 分钟缓存 + SWR 兼顾实时性与流畅度）。 */
export const QUOTA_CACHE_MS = 120_000

const VERIFICATION_CONTINUE = 'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini'
const VERIFICATION_URL_RE = /https:\/\/accounts\.google\.com\/v3\/signin\/continue\?[^\s"'<>]+/g
const MAX_VERIFICATION_TEXT = 8_192

const VERIFICATION_TEXT_RE = /verify your account|VALIDATION_REQUIRED|verification required\.?\s*please complete verification/i
const BARE_VERIFICATION_LINE_RE = /^\s*⚠\s*Verification Required\s*$/i
const LICENSE_REFUSED_RE = /#3501\b|do not have a valid license of this product/i
const ACCOUNT_DISABLED_RE = /account has been disabled|disabled for (?:a )?violation|violation of (?:our )?Terms of Service|disabled this account/i

export interface AgyAccountRefusal {
  readonly kind: 'verification-required' | 'license-refused' | 'account-disabled'
  readonly code: 'verification-required' | 'request-failed'
  readonly message: string
  readonly verificationUrl?: string
}

/**
 * 从 `agy /usage` 等错误报告中提取 Google 账号二次验证链接（VALIDATION_REQUIRED）。
 * 先反转义 JSON/HTML 中的 `\u0026` / `&amp;`，再执行严格白名单校验：
 * 仅接受 `https://accounts.google.com/v3/signin/continue?...` 且 `continue`
 * 参数精确指向 `developers.google.com/gemini-code-assist/auth/auth_success_gemini` 的链接，
 * 绝不透传其它来源 URL。
 */
export function extractVerificationUrl(text: string): string | undefined {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_VERIFICATION_TEXT) return undefined
  const unescaped = text.replace(/\\u0026/gi, '&').replace(/&amp;/gi, '&')
  if (!VERIFICATION_TEXT_RE.test(unescaped)) return undefined
  const matches = unescaped.match(VERIFICATION_URL_RE)
  if (!matches) return undefined
  for (const raw of matches) {
    const cleaned = raw.replace(/[).,;\\]+$/, '')
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'accounts.google.com') continue
      if (parsed.pathname !== '/v3/signin/continue') continue
      if (parsed.searchParams.get('continue') !== VERIFICATION_CONTINUE) continue
      return parsed.toString()
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * 识别官方 `agy` 明确返回的三类 Google 账号拒绝：
 * - `verification-required`（403 VALIDATION_REQUIRED，含带/不带验证链接及裸行 `⚠ Verification Required`）
 * - `license-refused`（403 #3501 无产品授权）
 * - `account-disabled`（账号访问已被 Google 停用）
 */
export function classifyAgyAccountRefusal(text: string): AgyAccountRefusal | undefined {
  if (typeof text !== 'string' || text.trim().length === 0) return undefined
  const verificationUrl = extractVerificationUrl(text)
  if (verificationUrl || VERIFICATION_TEXT_RE.test(text) || BARE_VERIFICATION_LINE_RE.test(text)) {
    return {
      kind: 'verification-required',
      code: 'verification-required',
      message: verificationUrl
        ? 'Google 要求完成账号验证后才能继续使用，请点击下方验证链接完成验证'
        : 'Google 要求完成账号验证后才能继续使用，请在浏览器中完成账号验证后重试',
      ...(verificationUrl ? { verificationUrl } : {}),
    }
  }
  if (LICENSE_REFUSED_RE.test(text)) {
    return {
      kind: 'license-refused',
      code: 'request-failed',
      message: 'Google 拒绝了该账号的 Antigravity 产品授权（403 #3501），请确认账号资格或切换其它 Google 账号',
    }
  }
  if (ACCOUNT_DISABLED_RE.test(text)) {
    return {
      kind: 'account-disabled',
      code: 'request-failed',
      message: 'Google 已停用该账号的 Antigravity 访问权限，请向 Google 提交申诉或切换其它账号',
    }
  }
  return undefined
}

export class AgyCliError extends Error {
  readonly code: 'cli-missing' | 'cli-failed' | 'cli-bad-output'
  constructor(code: 'cli-missing' | 'cli-failed' | 'cli-bad-output', message: string) {
    super(redactSensitiveText(message))
    this.name = 'AgyCliError'
    this.code = code
  }
}

export function agyCliCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  explicitPath?: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const override = explicitPath?.trim() || env.AGY_CLI_BIN?.trim()
  if (override) return [override]
  const paths = platform === 'win32' ? win32 : posix
  const executable = platform === 'win32' ? 'agy.exe' : 'agy'
  const searchPath = Object.entries(env).find(([key]) =>
    platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH',
  )?.[1]
  const fromPath = (searchPath ?? '').split(paths.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => paths.isAbsolute(entry))
    .map((entry) => paths.join(entry, executable))
  const localAppData = env.LOCALAPPDATA?.trim()
  const defaults = platform === 'win32'
    ? [
        ...(localAppData ? [win32.join(localAppData, 'agy', 'bin', 'agy.exe')] : []),
        win32.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      ]
    : [posix.join(home, '.local', 'bin', 'agy'), posix.join(home, 'bin', 'agy')]
  return [...new Set([...fromPath, ...defaults])]
}

/* ── `agy models` 解析与家族折叠 ───────────────────────────────────── */

const TIER_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i
const TIER_LABEL_RE = /\s*\((Low|Medium|High|Extra High|XHigh|Max)\)\s*$/i
const TIER_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const EXCLUDED_FAMILIES = new Set(['gpt-oss-120b'])

function tierRank(tier: string): number {
  const index = (TIER_ORDER as readonly string[]).indexOf(tier)
  return index === -1 ? TIER_ORDER.length : index
}

export interface CliModelEntry {
  id: string
  name: string
  /** 该家族在 `agy models` 原始清单中实际出现过的思考档位（`[]` 表示无档位模型）。 */
  tiers?: readonly string[]
}

export function parseAgyModels(text: string): CliModelEntry[] {
  const out: CliModelEntry[] = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tab = trimmed.indexOf('\t')
    const id = (tab === -1 ? trimmed : trimmed.slice(0, tab)).trim()
    const name = (tab === -1 ? '' : trimmed.slice(tab + 1)).trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: name || id })
  }
  return out
}

/**
 * 把 `agy models` 档位化的原始行（如 `claude-opus-5-5-high`、`gemini-4-hydrogen-xhigh`）
 * 折叠成家族行，并保留每个家族实际声明的档位清单（供 `CatalogStore` 精准按模型暴露档位）。
 */
export function foldCliModelFamilies(rows: readonly CliModelEntry[]): CliModelEntry[] {
  const byFamily = new Map<string, { id: string; name: string; tiers: Set<string> }>()
  for (const row of rows) {
    const tierMatch = TIER_SUFFIX_RE.exec(row.id)
    const familyId = tierMatch ? row.id.slice(0, tierMatch.index) : row.id
    if (EXCLUDED_FAMILIES.has(familyId.toLowerCase())) continue
    let entry = byFamily.get(familyId)
    if (!entry) {
      const cleanName = row.name.replace(TIER_LABEL_RE, '').trim() || familyId
      entry = { id: familyId, name: cleanName, tiers: new Set() }
      byFamily.set(familyId, entry)
    }
    if (tierMatch?.[1]) entry.tiers.add(tierMatch[1].toLowerCase())
  }
  return [...byFamily.values()].map((entry) => ({
    id: entry.id,
    name: entry.name,
    tiers: [...entry.tiers].sort((a, b) => tierRank(a) - tierRank(b)),
  }))
}

export async function fetchAgyModels(run: CliRun, cliPath: string, homeDir?: string): Promise<CliModelEntry[]> {
  const result = await run({
    argv: [cliPath, 'models'],
    timeoutMs: AGY_CLI_TIMEOUT_MS,
    ...(homeDir ? { homeDir } : {}),
  })
  if (result.exitCode !== 0) {
    const refusal = classifyAgyAccountRefusal(result.stderr) ?? classifyAgyAccountRefusal(result.stdout)
    if (refusal) {
      throw new AgyCliError('cli-failed', refusal.message)
    }
    throw new AgyCliError('cli-failed', `agy models 退出码 ${result.exitCode}：${result.stderr.slice(-300)}`)
  }
  const models = parseAgyModels(result.stdout)
  if (models.length === 0) {
    throw new AgyCliError('cli-bad-output', 'agy models 输出里没有模型')
  }
  return foldCliModelFamilies(models)
}

/* ── `agy -p /usage` 解析 ──────────────────────────────────────────── */

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

export function parseAgyUsage(value: unknown, updatedAt = new Date().toISOString()): QuotaSnapshot {
  const root = asRecord(value)
  const command = asRecord(root.command)
  const data = asRecord(command.data)
  if (root.status !== 'SUCCESS' || command.name !== 'usage') {
    throw new AgyCliError('cli-bad-output', 'agy /usage 未返回成功的本地额度报告')
  }
  const plan = firstString(data.plan_name) ?? firstString(data.planName) ?? firstString(data.tier)
  const rawGroups = Array.isArray(data.groups) ? data.groups : Array.isArray(data.quota_groups) ? data.quota_groups : []
  const groups: QuotaGroup[] = rawGroups.map((item) => {
    const g = asRecord(item)
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : []
    const buckets: QuotaBucket[] = rawBuckets.map((entry) => {
      const b = asRecord(entry)
      const fraction = typeof b.remaining_fraction === 'number'
        ? b.remaining_fraction
        : typeof b.remainingFraction === 'number'
          ? b.remainingFraction
          : undefined
      const pct = typeof b.remaining_pct === 'number'
        ? b.remaining_pct
        : typeof b.remainingPct === 'number'
          ? b.remainingPct
          : fraction !== undefined && fraction >= 0 && fraction <= 1
            ? Math.round(fraction * 10000) / 100
            : undefined
      const desc = firstString(b.description)
      const win = firstString(b.window)
      const reset = firstString(b.reset_time) ?? firstString(b.resetTime)
      return {
        name: firstString(b.display_name) ?? firstString(b.displayName) ?? firstString(b.name) ?? '额度',
        ...(desc ? { description: desc } : {}),
        ...(win ? { window: win } : {}),
        ...(fraction !== undefined && fraction >= 0 && fraction <= 1 ? { remainingFraction: fraction } : {}),
        ...(pct !== undefined ? { remainingPct: pct } : {}),
        ...(reset ? { resetTime: reset } : {}),
        disabled: b.disabled === true,
      }
    })
    const id = firstString(g.group_id) ?? firstString(g.groupId) ?? firstString(g.id)
    const desc = firstString(g.description)
    const models = stringArray(g.models) ?? stringArray(g.model_ids) ?? stringArray(g.modelIds)
    return {
      ...(id ? { id } : {}),
      name: firstString(g.display_name) ?? firstString(g.displayName) ?? firstString(g.name) ?? '额度',
      ...(desc ? { description: desc } : {}),
      ...(models ? { models } : {}),
      buckets,
    }
  })
  return {
    status: 'ok',
    updatedAt,
    ...(plan ? { plan } : {}),
    groups,
  }
}

const CLI_USAGE_UNAUTH_RE = /Authentication required|Please visit the URL to log in|Please sign in|not signed in|not logged (?:in|into)|authentication failed/i

export async function fetchAgyUsage(run: CliRun, cliPath: string, homeDir?: string): Promise<QuotaSnapshot> {
  const updatedAt = new Date().toISOString()
  try {
    // 统一走官方 `agy usage --json`（agy 1.5.22+）：不创建对话记录、不写 conversations/*.db。
    const result = await run({
      argv: [cliPath, 'usage', '--json'],
      timeoutMs: AGY_CLI_TIMEOUT_MS,
      ...(homeDir ? { homeDir } : {}),
    })
    let parsedJson: unknown
    try {
      if (result.stdout.trim()) parsedJson = JSON.parse(result.stdout)
    } catch {
      parsedJson = undefined
    }
    const jsonErrorText = typeof asRecord(parsedJson).error === 'string' ? (asRecord(parsedJson).error as string) : ''
    const refusal = classifyAgyAccountRefusal(jsonErrorText)
      ?? classifyAgyAccountRefusal(result.stderr)
      ?? classifyAgyAccountRefusal(result.stdout)
    if (refusal) {
      return {
        status: 'error',
        updatedAt,
        groups: [],
        error: {
          code: refusal.code,
          message: refusal.message,
          ...(refusal.verificationUrl ? { verificationUrl: refusal.verificationUrl } : {}),
        },
      }
    }
    if (result.exitCode !== 0) {
      const rawDetail = jsonErrorText || result.stderr.trim() || result.stdout.trim()
      const detail = redactSensitiveText(rawDetail.slice(-500))
      const unauth = CLI_USAGE_UNAUTH_RE.test(detail)
      return {
        status: 'error',
        updatedAt,
        groups: [],
        error: {
          code: unauth ? 'token-missing' : 'request-failed',
          message: unauth
            ? '当前账号未登录或登录已失效，请重新登录 Antigravity 账号'
            : `agy usage 退出码 ${result.exitCode}${detail ? `：${detail}` : ''}`,
        },
      }
    }
    if (parsedJson === undefined) {
      throw new AgyCliError('cli-bad-output', 'agy usage 输出不是合法 JSON')
    }
    return parseAgyUsage(parsedJson, updatedAt)
  } catch (error) {
    const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
    const refusal = classifyAgyAccountRefusal(message)
    if (refusal) {
      return {
        status: 'error',
        updatedAt,
        groups: [],
        error: {
          code: refusal.code,
          message: refusal.message,
          ...(refusal.verificationUrl ? { verificationUrl: refusal.verificationUrl } : {}),
        },
      }
    }
    const unauth = /无法完成登录态刷新|Authentication required|Please sign in|not signed in|未登录/i.test(message)
    return {
      status: 'error',
      updatedAt,
      groups: [],
      error: {
        code: error instanceof AgyCliError && error.code === 'cli-bad-output'
          ? 'bad-response'
          : unauth
            ? 'token-missing'
            : 'request-failed',
        message,
      },
    }
  }
}

/* ── `agy -p /credits` 解析 ────────────────────────────────────────── */

export function parseAgyCredits(value: unknown): Pick<CreditsSnapshot, 'remainingCredits' | 'planName'> {
  const envelope = asRecord(value)
  const command = asRecord(envelope.command)
  const data = asRecord(command.data)
  if (envelope.status !== 'SUCCESS' || command.name !== 'credits') {
    throw new AgyCliError('cli-bad-output', 'agy /credits 未返回成功的本地余额报告')
  }
  const remaining = data.remaining_credits
  if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining) || remaining < 0) {
    throw new AgyCliError('cli-bad-output', 'agy /credits 缺少有效的 remaining_credits 非负整数')
  }
  const planName = firstString(data.plan_name)
  return {
    remainingCredits: remaining,
    ...(planName ? { planName } : {}),
  }
}

export async function fetchAgyCredits(run: CliRun, cliPath: string, homeDir?: string): Promise<CreditsSnapshot> {
  const updatedAt = new Date().toISOString()
  let ephemeralConversationId: string | undefined
  try {
    const result = await run({
      argv: [cliPath, '--output-format', 'json', '--print', '/credits'],
      timeoutMs: AGY_CLI_TIMEOUT_MS,
      ...(homeDir ? { homeDir } : {}),
    })
    let payload: unknown
    try {
      if (result.stdout.trim()) payload = JSON.parse(result.stdout)
    } catch {
      payload = undefined
    }
    const envelope = asRecord(payload)
    ephemeralConversationId = firstString(envelope.conversation_id)
    const jsonErrorText = firstString(envelope.error) ?? ''
    const finishedReason = firstString(envelope.finished_reason)

    if (result.exitCode !== 0) {
      const combined = `${jsonErrorText}\n${result.stderr}\n${result.stdout}`
      const message = redactSensitiveText((jsonErrorText || result.stderr.trim() || result.stdout.trim()).slice(-500))
      if (/no credits? info(?:rmation)? (?:is available|found)/i.test(combined)) {
        return { status: 'unavailable', updatedAt, error: { code: 'no-credit-info', message: '官方 CLI 未提供此账户的 AI Credits 信息' } }
      }
      if (/(?:unknown|unsupported|unrecognized|not supported)[^\n]*\/?credits|\/?credits[^\n]*(?:unknown|unsupported|not supported)/i.test(combined)) {
        return { status: 'unavailable', updatedAt, error: { code: 'unsupported', message: '当前官方 CLI 不支持无头 /credits 查询' } }
      }
      const suffix = finishedReason ? `（finished_reason=${finishedReason}）` : ''
      return { status: 'error', updatedAt, error: { code: 'request-failed', message: `agy /credits 退出码 ${result.exitCode}${suffix}${message ? `：${message}` : ''}` } }
    }
    if (payload === undefined) {
      throw new AgyCliError('cli-bad-output', 'agy /credits 输出不是合法 JSON')
    }
    if (finishedReason && envelope.status !== 'SUCCESS') {
      const detail = redactSensitiveText(jsonErrorText.slice(-300))
      return {
        status: 'error',
        updatedAt,
        error: {
          code: 'request-failed',
          message: `agy /credits 未正常完成（finished_reason=${finishedReason}）${detail ? `：${detail}` : ''}`,
        },
      }
    }
    return { status: 'ok', updatedAt, ...parseAgyCredits(payload) }
  } catch (error) {
    return {
      status: 'error',
      updatedAt,
      error: {
        code: error instanceof AgyCliError && error.code === 'cli-bad-output' ? 'bad-response' : 'request-failed',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      },
    }
  } finally {
    // `agy --print /credits` 每次执行会落盘一条临时对话，查完即顺手清理避免磁盘堆积。
    if (ephemeralConversationId) {
      void cleanAgyConversationIds(run, cliPath, [ephemeralConversationId], homeDir).catch(() => undefined)
    }
  }
}

/* ── `agy conversations list / clean / compact` 磁盘治理（1.5.19+） ─── */

const CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{3,127}$/
const CONVERSATIONS_SUMMARY_RE = /Saved conversations:\s*(\d+)\s*\(total\s+([^)]+)\)/i
const CONVERSATIONS_BACKUPS_RE = /backups?[^0-9]*([0-9]+(?:\.[0-9]+)?\s*(?:[KMGT]?B))/i

export interface ConversationsStorageSummary {
  count: number
  totalSize: string
  backupsSize?: string
}

export function parseAgyConversationsList(stdout: string): ConversationsStorageSummary {
  if (/No saved conversations found/i.test(stdout)) {
    return { count: 0, totalSize: '0 B' }
  }
  const match = CONVERSATIONS_SUMMARY_RE.exec(stdout)
  if (!match) {
    throw new AgyCliError('cli-bad-output', 'agy conversations list 输出无法解析')
  }
  const count = Number.parseInt(match[1] ?? '0', 10)
  const totalSize = (match[2] ?? '0 B').trim()
  const backupsMatch = CONVERSATIONS_BACKUPS_RE.exec(stdout)
  const backupsSize = backupsMatch?.[1]?.trim()
  return {
    count: Number.isSafeInteger(count) && count >= 0 ? count : 0,
    totalSize,
    ...(backupsSize ? { backupsSize } : {}),
  }
}

export async function fetchAgyConversationsSummary(
  run: CliRun,
  cliPath: string,
  homeDir?: string,
): Promise<ConversationsStorageSummary> {
  const result = await run({
    argv: [cliPath, 'conversations', 'list', '--limit', '1'],
    timeoutMs: AGY_CLI_TIMEOUT_MS,
    ...(homeDir ? { homeDir } : {}),
  })
  if (result.exitCode !== 0) {
    const detail = redactSensitiveText((result.stderr.trim() || result.stdout.trim()).slice(-300))
    throw new AgyCliError('cli-failed', `agy conversations list 失败（退出码 ${result.exitCode}）${detail ? `：${detail}` : ''}`)
  }
  return parseAgyConversationsList(result.stdout)
}

export async function cleanAgyConversationIds(
  run: CliRun,
  cliPath: string,
  ids: readonly string[],
  homeDir?: string,
): Promise<boolean> {
  const safeIds = ids.map((id) => id.trim()).filter((id) => CONVERSATION_ID_RE.test(id))
  if (safeIds.length === 0) return false
  const result = await run({
    argv: [cliPath, 'conversations', 'clean', '--yes', ...safeIds],
    timeoutMs: AGY_CLI_TIMEOUT_MS,
    ...(homeDir ? { homeDir } : {}),
  })
  return result.exitCode === 0
}

export type ConversationsMaintenanceAction = 'compact' | 'clean-old'

export async function maintainAgyConversations(
  run: CliRun,
  cliPath: string,
  action: ConversationsMaintenanceAction,
  homeDir?: string,
): Promise<{ summary: ConversationsStorageSummary; detail: string }> {
  const timeoutMs = 120_000
  if (action === 'compact') {
    const compacted = await run({
      argv: [cliPath, 'conversations', 'compact', '--yes'],
      timeoutMs,
      ...(homeDir ? { homeDir } : {}),
    })
    if (compacted.exitCode !== 0) {
      const detail = redactSensitiveText((compacted.stderr.trim() || compacted.stdout.trim()).slice(-300))
      throw new AgyCliError('cli-failed', `压缩会话失败（退出码 ${compacted.exitCode}）${detail ? `：${detail}` : ''}`)
    }
    // 压缩完成后顺手清理预压缩备份以实际释放磁盘空间（若无备份也会安全退出 0）。
    await run({
      argv: [cliPath, 'conversations', 'compact', '--delete-backups', '--yes'],
      timeoutMs,
      ...(homeDir ? { homeDir } : {}),
    }).catch(() => undefined)
    const summary = await fetchAgyConversationsSummary(run, cliPath, homeDir)
    const firstLine = compacted.stdout.trim().split('\n')[0]?.trim() || '已完成闲置会话压缩'
    return { summary, detail: redactSensitiveText(firstLine.slice(0, 200)) }
  }

  const cleaned = await run({
    argv: [cliPath, 'conversations', 'clean', '--older-than', '30d', '--keep-recent', '50', '--yes'],
    timeoutMs,
    ...(homeDir ? { homeDir } : {}),
  })
  if (cleaned.exitCode !== 0) {
    const detail = redactSensitiveText((cleaned.stderr.trim() || cleaned.stdout.trim()).slice(-300))
    throw new AgyCliError('cli-failed', `清理旧会话失败（退出码 ${cleaned.exitCode}）${detail ? `：${detail}` : ''}`)
  }
  const summary = await fetchAgyConversationsSummary(run, cliPath, homeDir)
  const firstLine = cleaned.stdout.trim().split('\n')[0]?.trim() || '已完成旧会话清理'
  return { summary, detail: redactSensitiveText(firstLine.slice(0, 200)) }
}

/* ── Subprocess 实现 ───────────────────────────────────────────────── */

const CLI_AUTH_REQUIRED_RE = /Authentication required|Please visit the URL to log in|not logged (?:in|into)/i
const MAX_CLI_STDERR_BYTES = 32 * 1024

function describeCliAuthFailure(stderr: string, exitCode: number | null): string | undefined {
  if (!CLI_AUTH_REQUIRED_RE.test(stderr)) return undefined
  return `官方 agy CLI 无法完成登录态刷新${exitCode === null ? '（已提前中止等待）' : `（退出码 ${exitCode}）`}：登录已失效，或当前网络/代理无法访问 Google；请先检查出网代理，再重新登录 Antigravity 账号`
}

export function createSubprocessCliRun(
  subprocess: SubprocessRuntime,
  readProxy?: () => ProxySettings | undefined,
): CliRun {
  return async ({ argv, timeoutMs, homeDir }) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? AGY_CLI_TIMEOUT_MS)
    let handle: ReturnType<SubprocessRuntime['spawn']> | undefined
    const stderrChunks: Buffer[] = []
    let stderrBytes = 0
    let stderrText = ''
    let authAborted = false
    try {
      handle = subprocess.spawn({
        argv,
        cwd: dirname(String(argv[0])),
        env: buildSubprocessEnv({
          proxy: readProxy?.(),
          disableAutoUpdate: true,
          ...(homeDir ? { homeDir } : {}),
        }),
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 512 * 1024 },
          stderr: 'pipe',
        },
        graceMs: 3_000,
        signal: controller.signal,
      })
      if (handle.stderr) {
        handle.stderr.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          if (stderrBytes < MAX_CLI_STDERR_BYTES) {
            const slice = buf.subarray(0, MAX_CLI_STDERR_BYTES - stderrBytes)
            stderrChunks.push(slice)
            stderrBytes += slice.length
            stderrText = Buffer.concat(stderrChunks).toString('utf8')
          }
          // 未登录时 `agy --print /usage` 会等待 60 秒人工登录；一旦 stderr 出现登录提示立刻中止，避免卡死。
          if (!authAborted && CLI_AUTH_REQUIRED_RE.test(stderrText)) {
            authAborted = true
            controller.abort()
          }
        })
      }
      const outcome = await handle.done
      const finalStderr = stderrText || (handle.collected.stderr?.readFrom(0).text ?? '')
      const authMessage = describeCliAuthFailure(finalStderr, authAborted ? null : outcome.exitCode)
      if (authMessage) throw new Error(authMessage)
      return {
        exitCode: outcome.exitCode,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: finalStderr,
      }
    } catch (error) {
      const finalStderr = stderrText || (handle?.collected.stderr?.readFrom(0).text ?? '')
      const authMessage = describeCliAuthFailure(finalStderr, null)
      if (authMessage) throw new Error(authMessage)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}
