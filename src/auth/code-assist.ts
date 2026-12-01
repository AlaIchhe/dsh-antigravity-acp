/**
 * Cloud Code Assist HTTP 套餐额度取数（`loadCodeAssist` → `retrieveUserQuotaSummary`）。
 *
 * 只读目标账号 HOME 下的官方 CLI 登录态，过期时在内存中换发 access_token（不写回磁盘），
 * 线身份头复用 `@cortexkit/antigravity-auth-core` 的 `buildAntigravityHarnessBootstrapHeaders`。
 */
import { homedir } from 'node:os'
import { buildAntigravityHarnessBootstrapHeaders } from '@cortexkit/antigravity-auth-core'
import type { QuotaErrorCode, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { refreshAccessToken, resolveOAuthClient } from './oauth-client.js'
import { isTokenUsable, readCliTokenDetail } from './token-store.js'
import type { KeyringReader, TokenState } from './token-store.js'

export const CODE_ASSIST_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
export const QUOTA_CACHE_MS = 300_000
export const PROJECT_CACHE_MS = 30 * 60_000
export const QUOTA_HTTP_TIMEOUT_MS = 20_000
const ACCESS_TOKEN_SAFETY_MARGIN_MS = 60_000
const FALLBACK_ACCESS_TOKEN_TTL_MS = 50 * 60_000

export class QuotaError extends Error {
  constructor(
    readonly code: QuotaErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'QuotaError'
  }
}

export interface CodeAssistProject {
  projectId: string
  plan?: string
}

/** 单账号进程内轻量缓存：复用仍有效的内存 accessToken 与 projectId，把刷新额度从 3 次串行外网请求降至 1 次。 */
export interface CodeAssistSessionCache {
  accessToken?: string
  accessTokenExpiresAt?: number
  project?: CodeAssistProject
  projectAt?: number
}

export interface CodeAssistDeps {
  fetchImpl?: typeof fetch
  readFileImpl?: (path: string) => Promise<string>
  /** 仅系统账号传入：在 CLI token 文件缺失时只读回退系统钥匙串。 */
  readKeyring?: KeyringReader
  /** 可选：调用方持有的按账号隔离的内存缓存（仅存进程内存，不落盘）。 */
  sessionCache?: CodeAssistSessionCache
  env?: Readonly<Record<string, string | undefined>>
  now?: () => number
  homedir?: () => string
  baseUrl?: string
  tokenUrl?: string
  httpTimeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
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

function normalizeFraction(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return undefined
  return value
}

function effectiveTimeoutMs(deps: CodeAssistDeps): number {
  return deps.httpTimeoutMs !== undefined && deps.httpTimeoutMs > 0 ? deps.httpTimeoutMs : QUOTA_HTTP_TIMEOUT_MS
}

function describeRequestError(method: string, error: unknown, deps: CodeAssistDeps): string {
  const timeoutMs = effectiveTimeoutMs(deps)
  if (error instanceof Error && error.name === 'TimeoutError') {
    const label = timeoutMs >= 1_000 ? `${Math.round(timeoutMs / 1_000)} 秒` : `${timeoutMs} 毫秒`
    return `${method} 请求超过 ${label}未完成；请检查网络或代理设置`
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return `${method} 请求在完成前被中止`
  }
  return `请求 ${method} 失败：${redactSensitiveText(error instanceof Error ? error.message : String(error))}`
}

async function postCodeAssist(
  method: string,
  payload: Record<string, unknown>,
  accessToken: string,
  deps: CodeAssistDeps,
): Promise<Record<string, unknown>> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const base = (deps.baseUrl ?? CODE_ASSIST_BASE_URL).replace(/\/+$/, '')
  const headers: Record<string, string> = {
    ...buildAntigravityHarnessBootstrapHeaders(accessToken),
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  let response: Response
  try {
    response = await fetchImpl(`${base}:${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(effectiveTimeoutMs(deps)),
    })
  } catch (error) {
    throw new QuotaError('request-failed', describeRequestError(method, error, deps))
  }
  if (!response.ok) {
    throw new QuotaError('request-failed', `${method} 失败（HTTP ${response.status}）`, response.status)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new QuotaError('bad-response', '响应不是合法 JSON')
  }
  return isRecord(body) ? body : {}
}

export async function loadCodeAssist(accessToken: string, deps: CodeAssistDeps = {}): Promise<CodeAssistProject> {
  const payload = await postCodeAssist('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } }, accessToken, deps)
  const projectId = typeof payload.cloudaicompanionProject === 'string' ? payload.cloudaicompanionProject : ''
  if (!projectId) {
    throw new QuotaError('bad-response', 'loadCodeAssist 未返回 cloudaicompanionProject')
  }
  const plan = [payload.paidTier, payload.currentTier]
    .map((tier) => (isRecord(tier) && typeof tier.name === 'string' ? tier.name : undefined))
    .find((name) => name)
  return { projectId, ...(plan ? { plan } : {}) }
}

export function parseQuotaSummary(raw: unknown): QuotaGroup[] {
  const root = isRecord(raw) ? raw : {}
  const rawGroups = Array.isArray(root.groups) ? root.groups : []
  return rawGroups.filter(isRecord).map((group) => {
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    const id = firstString(group.groupId) ?? firstString(group.id)
    const desc = firstString(group.description)
    const models = stringArray(group.models) ?? stringArray(group.modelIds)
    return {
      ...(id ? { id } : {}),
      name: firstString(group.displayName) ?? '额度',
      ...(desc ? { description: desc } : {}),
      ...(models ? { models } : {}),
      buckets: rawBuckets.filter(isRecord).map((bucket) => {
        const fraction = normalizeFraction(bucket.remainingFraction)
        const bDesc = firstString(bucket.description)
        const win = firstString(bucket.window)
        const reset = firstString(bucket.resetTime)
        return {
          name: firstString(bucket.displayName) ?? firstString(bucket.bucketId) ?? '额度',
          ...(bDesc ? { description: bDesc } : {}),
          ...(win ? { window: win } : {}),
          ...(fraction === undefined ? {} : { remainingFraction: fraction, remainingPct: Math.round(fraction * 10000) / 100 }),
          ...(reset ? { resetTime: reset } : {}),
          disabled: bucket.disabled === true,
        }
      }),
    }
  })
}

function failure(updatedAt: string, code: QuotaErrorCode, message: string): QuotaSnapshot {
  return { status: 'error', updatedAt, groups: [], error: { code, message: redactSensitiveText(message) } }
}

async function refreshInMemory(
  state: TokenState,
  deps: CodeAssistDeps,
): Promise<{ accessToken: string; expiresAt: number }> {
  if (!state.refreshToken) {
    throw new QuotaError('token-expired', 'access token 已过期且登录态缺少 refresh_token，请重新登录')
  }
  const now = deps.now ?? Date.now
  const client = resolveOAuthClient(deps.env)
  try {
    const refreshed = await refreshAccessToken({
      refreshToken: state.refreshToken,
      client,
      fetchImpl: deps.fetchImpl,
      tokenUrl: deps.tokenUrl,
      timeoutMs: effectiveTimeoutMs(deps),
      now,
    })
    return {
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt ?? (now() + FALLBACK_ACCESS_TOKEN_TTL_MS),
    }
  } catch (error) {
    throw new QuotaError('refresh-failed', error instanceof Error ? error.message : String(error))
  }
}

function cachedProjectIfFresh(cache: CodeAssistSessionCache | undefined, currentTime: number): CodeAssistProject | undefined {
  if (!cache?.project || cache.projectAt === undefined) return undefined
  return currentTime - cache.projectAt < PROJECT_CACHE_MS ? cache.project : undefined
}

async function queryQuotaWithToken(
  accessToken: string,
  updatedAt: string,
  deps: CodeAssistDeps,
  currentTime: number,
): Promise<QuotaSnapshot> {
  const cache = deps.sessionCache
  const cachedProject = cachedProjectIfFresh(cache, currentTime)
  let project = cachedProject
  if (!project) {
    project = await loadCodeAssist(accessToken, deps)
    if (cache) {
      cache.project = project
      cache.projectAt = currentTime
    }
  }
  try {
    const summary = await postCodeAssist('retrieveUserQuotaSummary', { project: project.projectId }, accessToken, deps)
    return {
      status: 'ok',
      updatedAt,
      ...(project.plan ? { plan: project.plan } : {}),
      groups: parseQuotaSummary(summary),
    }
  } catch (error) {
    // 仅当本次复用了缓存的 projectId 且并非鉴权失效（401/403 由外层刷新 token）时，清缓存重拉一次 loadCodeAssist。
    if (
      cachedProject
      && cache
      && (!(error instanceof QuotaError) || (error.status !== 401 && error.status !== 403))
    ) {
      delete cache.project
      delete cache.projectAt
      const freshProject = await loadCodeAssist(accessToken, deps)
      cache.project = freshProject
      cache.projectAt = currentTime
      const summary = await postCodeAssist('retrieveUserQuotaSummary', { project: freshProject.projectId }, accessToken, deps)
      return {
        status: 'ok',
        updatedAt,
        ...(freshProject.plan ? { plan: freshProject.plan } : {}),
        groups: parseQuotaSummary(summary),
      }
    }
    throw error
  }
}

async function loadCliTokenState(deps: CodeAssistDeps): Promise<TokenState> {
  const home = (deps.homedir ?? homedir)()
  const detail = await readCliTokenDetail(home, {
    ...(deps.readFileImpl ? { readFileImpl: deps.readFileImpl } : {}),
    ...(deps.readKeyring ? { readKeyring: deps.readKeyring } : {}),
  })
  const state = detail.state
  if (!state) {
    if (detail.keyringStatus === 'denied') {
      throw new QuotaError(
        'token-missing',
        '无法读取系统钥匙串中的官方 CLI 登录态（钥匙串已锁定或未授权），请解锁钥匙串或改用「添加账号」登录',
      )
    }
    const message = deps.readKeyring
      ? '读不到官方 CLI 登录态（antigravity-oauth-token 与系统钥匙串均未找到），请先用 agy 登录或改用「添加账号」'
      : '读不到官方 CLI 登录态（antigravity-oauth-token）'
    throw new QuotaError('token-missing', message)
  }
  if (!state.accessToken && !state.refreshToken) {
    throw new QuotaError('token-missing', '官方 CLI 登录态里没有可用 token，请先在 Antigravity 登录')
  }
  return state
}

/** 读取一次套餐额度快照（无全局缓存；可选 `deps.sessionCache` 由 remote/service.ts 按账号托管）。 */
export async function fetchQuotaSnapshot(deps: CodeAssistDeps = {}): Promise<QuotaSnapshot> {
  const now = deps.now ?? Date.now
  const currentTime = now()
  const updatedAt = new Date(currentTime).toISOString()
  const cache = deps.sessionCache
  try {
    let state: TokenState | undefined
    let accessToken: string
    if (
      cache?.accessToken
      && cache.accessTokenExpiresAt !== undefined
      && cache.accessTokenExpiresAt > currentTime + ACCESS_TOKEN_SAFETY_MARGIN_MS
    ) {
      accessToken = cache.accessToken
    } else {
      state = await loadCliTokenState(deps)
      if (isTokenUsable(state, currentTime)) {
        accessToken = state.accessToken as string
        if (cache) {
          const parsedExpiry = state.expiry ? Date.parse(state.expiry) : Number.NaN
          cache.accessToken = accessToken
          cache.accessTokenExpiresAt = Number.isFinite(parsedExpiry)
            ? parsedExpiry
            : (currentTime + FALLBACK_ACCESS_TOKEN_TTL_MS)
        }
      } else {
        const refreshed = await refreshInMemory(state, deps)
        accessToken = refreshed.accessToken
        if (cache) {
          cache.accessToken = refreshed.accessToken
          cache.accessTokenExpiresAt = refreshed.expiresAt
        }
      }
    }

    try {
      return await queryQuotaWithToken(accessToken, updatedAt, deps, currentTime)
    } catch (error) {
      if (error instanceof QuotaError && error.code === 'request-failed' && (error.status === 401 || error.status === 403)) {
        if (cache) {
          delete cache.accessToken
          delete cache.accessTokenExpiresAt
          delete cache.project
          delete cache.projectAt
        }
        state ??= await loadCliTokenState(deps)
        const refreshed = await refreshInMemory(state, deps)
        if (cache) {
          cache.accessToken = refreshed.accessToken
          cache.accessTokenExpiresAt = refreshed.expiresAt
        }
        return await queryQuotaWithToken(refreshed.accessToken, updatedAt, deps, currentTime)
      }
      throw error
    }
  } catch (error) {
    const code: QuotaErrorCode = error instanceof QuotaError ? error.code : 'request-failed'
    const message = error instanceof Error ? error.message : String(error)
    return failure(updatedAt, code, message)
  }
}
