/**
 * Host 与 Web Client 共享的模型展示分组、上游驱动额度分组与隐藏列表规范化（纯函数，无 Node 依赖）。
 *
 * 设计边界：
 * - 模型列表展示分组（`modelDisplayGroup`）仅负责 UI 归类，按厂商/主前缀动态推导，不写死特定子系列；
 * - 额度分组（`groupedQuotas`）完全以上游返回的 `QuotaGroup` 为准，保留原始组名、描述与模型归属列表；
 * - 模型到额度组的匹配（`resolveQuotaGroupForModel`）采用 4 级匹配：
 *   1. 上游 `models` 显式声明（`exact`）
 *   2. 模型高特异性子词元匹配组名/描述（`specific`，如上游有独立 Argon 组时优先命中）
 *   3. 主家族词元匹配组名/描述（`family-fallback`，无独立组时透明回退至所属主家族组）
 *   4. 未命中返回 `undefined`。
 */
import { TIER_SUFFIX_RE } from './model-families.js'
import type { QuotaBucket, QuotaSnapshot } from './rpc-contract.js'

/** 拆词时忽略的泛化修饰词（避免 `pro` / `preview` 等词误匹配无关额度组）。 */
const GENERIC_MODEL_TOKENS = new Set([
  'pro',
  'preview',
  'latest',
  'exp',
  'experimental',
  'beta',
  'alpha',
  'chat',
  'thinking',
  'model',
  'models',
  'oss',
])

const DISPLAY_GROUP_PRIORITY = ['gemini', 'claude', 'gpt'] as const

const CANONICAL_DISPLAY_NAMES: Record<string, string> = {
  gemini: 'Gemini',
  claude: 'Claude',
  gpt: 'GPT',
}

export interface ModelDisplayGroup {
  key: string
  name: string
}

/** 去掉模型 ID 末尾的思考档位后缀（如 `-xhigh`）。 */
export function stripModelTierSuffix(modelId: string): string {
  return modelId.trim().replace(TIER_SUFFIX_RE, '')
}

/**
 * 为设置页模型列表推导展示分组（与额度池解耦，按主前缀动态归类）。
 */
export function modelDisplayGroup(id: string | undefined | null, fallbackName = '其它'): ModelDisplayGroup {
  const trimmed = id?.trim()
  if (!trimmed) return { key: 'other', name: fallbackName }
  const lower = trimmed.toLowerCase()
  if (/gemini/i.test(lower)) return { key: 'gemini', name: 'Gemini' }
  if (/claude/i.test(lower)) return { key: 'claude', name: 'Claude' }
  if (/(?:^|[^a-z0-9])gpt(?:[^a-z0-9]|$)/i.test(lower)) return { key: 'gpt', name: 'GPT' }
  const firstToken = lower.split(/[^a-z0-9]+/).find((token) => /[a-z]/.test(token))
  if (!firstToken) return { key: 'other', name: fallbackName }
  const canonical = CANONICAL_DISPLAY_NAMES[firstToken]
  if (canonical) return { key: firstToken, name: canonical }
  return {
    key: firstToken,
    name: firstToken.charAt(0).toUpperCase() + firstToken.slice(1),
  }
}

/** 设置页模型分组排序权重（常见厂商靠前，未知动态分组按字典序，other 垫底）。 */
export function compareModelDisplayGroups(a: ModelDisplayGroup, b: ModelDisplayGroup): number {
  if (a.key === b.key) return 0
  if (a.key === 'other') return 1
  if (b.key === 'other') return -1
  const ai = (DISPLAY_GROUP_PRIORITY as readonly string[]).indexOf(a.key)
  const bi = (DISPLAY_GROUP_PRIORITY as readonly string[]).indexOf(b.key)
  if (ai !== -1 && bi !== -1) return ai - bi
  if (ai !== -1) return -1
  if (bi !== -1) return 1
  return a.name.localeCompare(b.name)
}

/** 规范化隐藏模型列表：去空白、去重、字典序排序，确保脏值比较与序列化稳定。 */
export function canonicalHiddenModels(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const unique = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) unique.add(trimmed)
  }
  return [...unique].sort()
}

export function sameHiddenModels(a: unknown, b: unknown): boolean {
  const left = canonicalHiddenModels(a)
  const right = canonicalHiddenModels(b)
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

export interface GroupedQuotaEntry {
  key: string
  id?: string
  name: string
  description?: string
  models: string[]
  buckets: QuotaBucket[]
}

/**
 * 以上游返回的 `groups` 为准构建额度分组视图（按 id/名称合并同类项，保留空 buckets 组便于排障）。
 */
export function groupedQuotas(
  data: QuotaSnapshot | null | undefined,
  fallbackOtherName = '其他额度',
): GroupedQuotaEntry[] {
  const entries = new Map<string, GroupedQuotaEntry>()

  for (const group of data?.groups ?? []) {
    const id = group.id?.trim() || undefined
    const name = group.name?.trim() || fallbackOtherName
    const key = (id ?? name).toLowerCase()
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    const models = Array.isArray(group.models) ? group.models.map((m) => m.trim()).filter(Boolean) : []

    const existing = entries.get(key)
    if (existing) {
      existing.buckets.push(...buckets)
      if (!existing.description && group.description?.trim()) {
        existing.description = group.description.trim()
      }
      if (models.length > 0) {
        const seen = new Set(existing.models)
        for (const m of models) {
          if (!seen.has(m)) {
            seen.add(m)
            existing.models.push(m)
          }
        }
      }
    } else {
      entries.set(key, {
        key,
        ...(id ? { id } : {}),
        name,
        ...(group.description?.trim() ? { description: group.description.trim() } : {}),
        models: [...new Set(models)],
        buckets: [...buckets],
      })
    }
  }

  return [...entries.values()]
}

export type QuotaMatchKind = 'exact' | 'specific' | 'family-fallback'

export interface QuotaGroupMatch {
  group: GroupedQuotaEntry
  matchKind: QuotaMatchKind
}

function extractModelTokens(modelId: string): { primary?: string; specifics: string[] } {
  const tokens = stripModelTierSuffix(modelId)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && /[a-z]/.test(token) && !GENERIC_MODEL_TOKENS.has(token))

  if (tokens.length === 0) return { specifics: [] }
  const [primary, ...rest] = tokens
  return {
    primary,
    specifics: [...new Set(rest)],
  }
}

function groupHaystack(group: GroupedQuotaEntry): string {
  return [group.id, group.name, group.description].filter(Boolean).join(' ').toLowerCase()
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasWholeToken(haystack: string, token: string): boolean {
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`, 'i')
  return re.test(haystack)
}

function pickBestCandidate(
  candidates: readonly { group: GroupedQuotaEntry; score: number }[],
): GroupedQuotaEntry | undefined {
  if (candidates.length === 0) return undefined
  const sorted = [...candidates].sort((a, b) => {
    const aHasBuckets = a.group.buckets.length > 0 ? 1 : 0
    const bHasBuckets = b.group.buckets.length > 0 ? 1 : 0
    if (aHasBuckets !== bHasBuckets) return bHasBuckets - aHasBuckets
    return b.score - a.score
  })
  return sorted[0]?.group
}

/**
 * 为给定模型匹配最相关的上游额度组，并返回命中层级（`exact` / `specific` / `family-fallback`）。
 */
export function resolveQuotaGroupForModel(
  groups: readonly GroupedQuotaEntry[],
  model: string | undefined,
): QuotaGroupMatch | undefined {
  if (!model?.trim() || groups.length === 0) return undefined
  const normModel = model.trim().toLowerCase()
  const baseModel = stripModelTierSuffix(normModel)

  // L1：上游显式声明的模型归属列表
  const exactCandidates = groups
    .filter((group) =>
      group.models.some((declared) => {
        const normDeclared = declared.trim().toLowerCase()
        return normDeclared === normModel || normDeclared === baseModel
      }),
    )
    .map((group) => ({ group, score: 1 }))
  const exactHit = pickBestCandidate(exactCandidates)
  if (exactHit) return { group: exactHit, matchKind: 'exact' }

  const { primary, specifics } = extractModelTokens(model)

  // L2：高特异性子系列词元匹配（如上游存在独立 Argon 组时优先命中）
  if (specifics.length > 0) {
    const specificCandidates: Array<{ group: GroupedQuotaEntry; score: number }> = []
    for (const group of groups) {
      const haystack = groupHaystack(group)
      let hits = 0
      for (const token of specifics) {
        if (hasWholeToken(haystack, token)) hits += 1
      }
      if (hits > 0) specificCandidates.push({ group, score: hits })
    }
    const specificHit = pickBestCandidate(specificCandidates)
    if (specificHit) return { group: specificHit, matchKind: 'specific' }
  }

  // L3：主家族词元匹配（无独立子系列组时，回退至所属主家族额度组）
  if (primary) {
    const familyCandidates: Array<{ group: GroupedQuotaEntry; score: number }> = []
    for (const group of groups) {
      const haystack = groupHaystack(group)
      if (hasWholeToken(haystack, primary)) {
        familyCandidates.push({ group, score: 1 })
      }
    }
    const familyHit = pickBestCandidate(familyCandidates)
    if (familyHit) return { group: familyHit, matchKind: 'family-fallback' }
  }

  return undefined
}

/** 为给定模型匹配最相关的额度组（薄包装，需要区分命中层级时请用 `resolveQuotaGroupForModel`）。 */
export function matchQuotaGroupForModel(
  groups: readonly GroupedQuotaEntry[],
  model: string | undefined,
): GroupedQuotaEntry | undefined {
  return resolveQuotaGroupForModel(groups, model)?.group
}

/**
 * 429 交叉校验：模型所属额度组的每个已知窗口至少要有这么多剩余，才判定「额度仍有余量」。
 * 取 2% 是为了不把贴着上限的尾巴当成余量。
 */
export const QUOTA_ALLOWANCE_MIN_FRACTION = 0.02

/**
 * 额度交叉校验结论：
 * - `remaining`：模型所属额度组的每个已知窗口都有余量；
 * - `exhausted`：至少一个窗口不高于 {@link QUOTA_ALLOWANCE_MIN_FRACTION}；
 * - `unknown`：快照不可用、没有匹配的额度组，或有启用窗口拿不出能证明高于阈值的读数。
 */
export type QuotaAllowance = 'remaining' | 'exhausted' | 'unknown'

/** 额度交叉校验选项。 */
export interface QuotaProbeOptions {
  /**
   * 是否允许仅靠主家族词元回退（`family-fallback`）命中的额度组推翻上游通告；默认 `true`。
   * 对上游显式 `QUOTA` 耗尽文案（如 `Individual quota reached` / `5-hour usage limit reached`）设为 `false`，
   * 避免未知子模型因主家族组仍有余量而误把真实子限额耗尽改判为 `RATE_LIMIT`。
   */
  readonly allowFamilyFallback?: boolean
}

/** 额度交叉校验的详细判定结果（保留额度组命中层级）。 */
export interface QuotaAllowanceCheck {
  readonly allowance: QuotaAllowance
  readonly matchKind?: QuotaMatchKind
}

/**
 * 从额度快照判定指定模型是否还有额度并返回命中层级（纯函数，无 IO）。
 * 上游 429 的文案分不清「套餐额度耗尽」与「按分钟的速率限制」，这里以额度组各窗口的剩余比例为准。
 */
export function checkQuotaAllowanceForModel(snapshot: QuotaSnapshot, model: string | undefined): QuotaAllowanceCheck {
  if (snapshot.status !== 'ok') return { allowance: 'unknown' }
  const matched = resolveQuotaGroupForModel(groupedQuotas(snapshot), model)
  if (!matched) return { allowance: 'unknown' }
  const { group, matchKind } = matched
  let exhausted = false
  let unknown = false
  let considered = 0
  for (const bucket of group.buckets) {
    if (bucket.disabled === true) continue
    considered += 1
    if (typeof bucket.remainingFraction === 'number') {
      // 生产入口（`parseAgyUsage`）已过滤非法比例；这里是纯函数，手工构造的快照同样不能被当成余量。
      if (!Number.isFinite(bucket.remainingFraction) || bucket.remainingFraction < 0 || bucket.remainingFraction > 1) {
        unknown = true
        continue
      }
      if (bucket.remainingFraction <= QUOTA_ALLOWANCE_MIN_FRACTION) exhausted = true
      continue
    }
    // 没有剩余比例的窗口（例如按次数计的额度）：明确为零即耗尽；其余读数证明不了有余量，保守按未知。
    if (bucket.remainingAmount === 0 || bucket.remainingPct === 0) exhausted = true
    else unknown = true
  }
  if (considered === 0) return { allowance: 'unknown', matchKind }
  if (exhausted) return { allowance: 'exhausted', matchKind }
  return { allowance: unknown ? 'unknown' : 'remaining', matchKind }
}

/**
 * 从额度快照判定指定模型是否还有额度（纯函数，无 IO）。
 * 需区分命中层级时请用 {@link checkQuotaAllowanceForModel}。
 */
export function quotaAllowanceForModel(snapshot: QuotaSnapshot, model: string | undefined): QuotaAllowance {
  return checkQuotaAllowanceForModel(snapshot, model).allowance
}
