/**
 * 工具参数签名渲染、参数预检与暴露预算规划（纯函数，无 IO）。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { sanitizeToolSchema } from './tool-schema.js'

export interface ToolArgumentIssues {
  missing: string[]
  unknown: string[]
}

const MAX_ENUM_VALUES = 6
const MAX_UNION_PARTS = 4
const MAX_PATTERN_CHARS = 48

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function requiredKeys(parameters: unknown): string[] {
  const required = asRecord(parameters)?.required
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : []
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function formatNumericRange(node: Record<string, unknown>): string | undefined {
  const min = finiteNumber(node.minimum)
  const exMin = finiteNumber(node.exclusiveMinimum)
  const max = finiteNumber(node.maximum)
  const exMax = finiteNumber(node.exclusiveMaximum)
  const parts: string[] = []
  const hasMin = min !== undefined || exMin !== undefined
  const hasMax = max !== undefined || exMax !== undefined
  if (hasMin && hasMax) {
    const lo = exMin !== undefined ? `>${exMin}` : `${min}`
    const hi = exMax !== undefined ? `<${exMax}` : `${max}`
    parts.push(`${lo}..${hi}`)
  } else if (exMin !== undefined) {
    parts.push(`>${exMin}`)
  } else if (min !== undefined) {
    parts.push(`>=${min}`)
  } else if (exMax !== undefined) {
    parts.push(`<${exMax}`)
  } else if (max !== undefined) {
    parts.push(`<=${max}`)
  }
  const multiple = finiteNumber(node.multipleOf)
  if (multiple !== undefined && multiple > 0) parts.push(`step ${multiple}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function formatCountRange(min: number | undefined, max: number | undefined, prefix = ''): string | undefined {
  if (min !== undefined && max !== undefined) return `${prefix}${min}..${max}`
  if (min !== undefined) return `${prefix}>=${min}`
  if (max !== undefined) return `${prefix}<=${max}`
  return undefined
}

function formatStringConstraints(node: Record<string, unknown>): string | undefined {
  const parts: string[] = []
  if (typeof node.format === 'string' && node.format.trim().length > 0) {
    parts.push(node.format.trim())
  }
  const len = formatCountRange(finiteNumber(node.minLength), finiteNumber(node.maxLength), 'len ')
  if (len) parts.push(len)
  if (typeof node.pattern === 'string' && node.pattern.length > 0) {
    const compact = node.pattern.replace(/[\r\n]+/g, ' ')
    const shown = compact.length > MAX_PATTERN_CHARS ? `${compact.slice(0, MAX_PATTERN_CHARS)}…` : compact
    parts.push(`/${shown}/`)
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}

function renderType(schema: unknown, depth = 0): string {
  const node = asRecord(schema)
  if (!node) return 'any'
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum.slice(0, MAX_ENUM_VALUES).map((value) => JSON.stringify(value))
    return node.enum.length > MAX_ENUM_VALUES ? `${values.join('|')}|…` : values.join('|')
  }
  if (node.const !== undefined) return JSON.stringify(node.const)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const parts = node[key]
    if (Array.isArray(parts) && parts.length > 0 && depth < 2) {
      return parts.slice(0, MAX_UNION_PARTS).map((part) => renderType(part, depth + 1)).join('|')
    }
  }
  const type = node.type
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string').join('|') || 'any'
  if (type === 'array') {
    const base = depth < 2 ? `${renderType(node.items, depth + 1)}[]` : 'array'
    const range = formatCountRange(finiteNumber(node.minItems), finiteNumber(node.maxItems))
    return range ? `${base}(${range})` : base
  }
  if (type === 'integer' || type === 'number') {
    const range = formatNumericRange(node)
    return range ? `${type}(${range})` : type
  }
  if (type === 'string') {
    const constraints = formatStringConstraints(node)
    return constraints ? `string(${constraints})` : 'string'
  }
  if (typeof type === 'string') return type
  return 'any'
}

export function renderToolSignature(tool: ToolSchema): string {
  const parameters = asRecord(tool.parameters)
  const properties = asRecord(parameters?.properties) ?? {}
  const required = new Set(requiredKeys(parameters))
  const names = Object.keys(properties)
  const ordered = [
    ...requiredKeys(parameters).filter((name, index, all) => all.indexOf(name) === index),
    ...names.filter((name) => !required.has(name)),
  ]
  const parts = ordered.map((name) => `${name}${required.has(name) ? '' : '?'}: ${renderType(properties[name])}`)
  return `${tool.name}(${parts.join(', ')})`
}

export function renderToolSignatures(
  tools: readonly ToolSchema[],
  options?: { maxBytes?: number; hardBudgetBytes?: number; perToolOverheadBytes?: number },
): string | undefined {
  if (tools.length === 0) return undefined
  const plan = planExposedTools(tools, options)
  const routedSet = new Set(plan.routedNames)
  const header = [
    '随会话工具的参数签名（参数名必须与此逐字一致）：',
    '- 工具在 agent 侧的名字是 `mcp_dsh-tools_<会话后缀>_<短名>`（以 agent 声明的工具列表为准）；下面按短名列出，参数形状相同。',
    '- 若 agent 的工具声明还包含额外参数（例如 toolSummary），按声明一并提供；那类参数属于 agent 自己的元数据，不会转交给 DSH。',
    '- 不带 ? 的参数是必填项，不得省略；带 ? 的是可选项。',
    '- 不要沿用 agy 原生工具的参数名（如 path / AbsolutePath / CommandLine），也不要自造别名。',
    '- 调用前先对照签名补齐全部必填参数；说明类必填参数（如 description）也必须提供。',
  ]
  if (routedSet.size > 0) {
    header.push(
      `- 标有 \`[via ${BRIDGE_ROUTER_TOOL_NAME}]\` 的工具已收口至统一路由工具 \`mcp_dsh-tools_<会话后缀>_${BRIDGE_ROUTER_TOOL_NAME}\`，调用时传入 \`{ "name": "<短名>", "arguments": { ... } }\`；未标注的工具照常直接调用。`,
      `- 若需查看任意工具（含被压缩或已收口工具）未压缩的完整说明与参数约束，调用 \`mcp_dsh-tools_<会话后缀>_${BRIDGE_ROUTER_TOOL_NAME}\` 传入 \`{ "name": "<短名>", "describe": true }\`（桥侧本地即时返回，不执行工具）。`,
    )
  }
  return [
    ...header,
    ...tools.map((tool) => `- ${renderToolSignature(tool)}${routedSet.has(tool.name) ? ` [via ${BRIDGE_ROUTER_TOOL_NAME}]` : ''}`),
  ].join('\n')
}

export function inspectToolArguments(tool: Pick<ToolSchema, 'parameters'>, args: unknown): ToolArgumentIssues {
  const input = asRecord(args) ?? {}
  const properties = asRecord(asRecord(tool.parameters)?.properties)
  const missing = requiredKeys(tool.parameters).filter((key) => !Object.hasOwn(input, key) || input[key] === undefined)
  const unknown = properties ? Object.keys(input).filter((key) => !Object.hasOwn(properties, key)) : []
  return { missing: [...new Set(missing)], unknown }
}

export function safeKeyNames(keys: readonly string[], limit = 8): string[] {
  return keys.filter((key) => /^[A-Za-z_][\w.-]{0,39}$/.test(key)).slice(0, limit)
}

/**
 * `agy 1.5+` 对暴露给模型的 MCP 工具存在全局 `20,000` customization tokens 上限
 * （`ceil(utf8Bytes / 3)`，且每工具附加 ~340 B 的 `toolSummary` 与前缀开销）以及 64 字符全名上限。
 *
 * 采用「Schema 清洗 + 固定截断阶梯 + 单一溢出路由 `dsh_call_tool`」策略：
 * 1. 先经 `sanitizeToolSchema` 完成 RE2 / `items` / `$ref` 兼容性清洗；
 * 2. 短名超 41 字符（加最坏前缀 >64 字符）或含非法字符的工具无条件收口至 `dsh_call_tool`；
 * 3. 若总估算超预算，按固定阶梯（240 B → 96 B → 0 B）裁剪描述；
 * 4. 若仍超出硬阈值，按 `deferLoading → mcp__* → 非核心` 将长尾工具收口至 `dsh_call_tool`，
 *    并为留下的核心直出工具重新放宽描述阶梯。
 */
export const BRIDGE_ROUTER_TOOL_NAME = 'dsh_call_tool'
/** `agy 1.5.25` 强制校验 MCP 工具全名不超过 64 字符且仅含合法标识符字符。 */
export const MCP_TOOL_MAX_FULL_NAME_LEN = 64
/** 私有桥最坏前缀 `mcp_dsh-tools_<8位hex>_` 占 23 字符，剩余短名安全上限 41 字符。 */
export const MCP_BRIDGE_MAX_PREFIX_LEN = 23
export const MCP_TOOL_MAX_SHORT_NAME_LEN = MCP_TOOL_MAX_FULL_NAME_LEN - MCP_BRIDGE_MAX_PREFIX_LEN
const MCP_DIRECT_TOOL_NAME_RE = /^[A-Za-z0-9_.-]+$/

/** 判断工具短名加上最坏前缀后是否超长（>64 字符）或含非法字符，须强制收口至 `dsh_call_tool`。 */
export function requiresRouterForNameSafety(name: string): boolean {
  return name.length === 0 || name.length > MCP_TOOL_MAX_SHORT_NAME_LEN || !MCP_DIRECT_TOOL_NAME_RE.test(name)
}

export const MCP_TOOLS_SAFE_BUDGET_BYTES = 40_000
export const MCP_TOOLS_HARD_BUDGET_BYTES = 46_000
export const MCP_TOOL_OVERHEAD_BYTES = 340
export const MCP_TOOLS_MIN_BUDGET_BYTES = 10_000
export const MIN_TEXT_BYTES = 24
export const MCP_TOOL_ALWAYS_LOAD_META: Readonly<Record<string, unknown>> = Object.freeze({
  'antigravity/alwaysLoad': true,
})

const COMPACT_STEPS: ReadonlyArray<{ readonly toolDesc: number; readonly propDesc: number }> = [
  { toolDesc: 360, propDesc: 240 },
  { toolDesc: 160, propDesc: 96 },
  { toolDesc: 0, propDesc: 0 },
]

/** 高频核心工具：溢出路由时最后才考虑折叠，优先保留为一等直出工具。 */
const CORE_DIRECT_TOOL_NAMES = new Set([
  'bash', 'read', 'write', 'edit', 'glob', 'grep', 'read_image',
  'ask_user_question', 'subagent', 'subagent_fork', 'list_agents', 'send_message', 'wait_agent',
  'web_search', 'web_fetch', 'working_directory', 'present',
  'job_list', 'job_output', 'job_kill',
  'plugin_manager', 'workflow',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'memory_read', 'memory_search', 'memory_remember', 'memory_update',
  'timeline_tree', 'timeline_tasks', 'timeline_read', 'timeline_pull', 'timeline_reply',
  'create_goal', 'get_goal', 'update_goal',
])

export interface ToolBudgetOptions {
  maxBytes?: number
  hardBudgetBytes?: number
  perToolOverheadBytes?: number
  /** 为 `false` 时关闭溢出路由，仅执行 Schema 清洗与二分水位压缩。默认 `true`。 */
  allowOverflowRouter?: boolean
}

export interface ExposedToolsPlan {
  readonly exposed: readonly ToolSchema[]
  readonly routedNames: readonly string[]
  readonly rawBytes: number
  readonly exposedBytes: number
  readonly estimatedAgyBytes: number
  readonly estimatedAgyTokens: number
  readonly compacted: boolean
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** `agy` customization 预算的精确 token 计费公式：`ceil(UTF-8 bytes / 3)`。 */
export function agyTokens(text: string): number {
  return Math.ceil(utf8Bytes(text) / 3)
}

/**
 * 按 UTF-8 字节上限安全裁剪描述文本：
 * - 先剥离末尾 `Examples?: ...` 块，能直接塞下则不加省略号；
 * - 否则按完整码点截断并尽量收束在句末边界；
 * - 若截断上限低于 `MIN_TEXT_BYTES`（24 B），直接返回 `undefined` 丢弃碎片。
 */
export function cutUtf8Text(text: string, maxBytes: number): string | undefined {
  if (utf8Bytes(text) <= maxBytes) return text
  const bare = text.replace(/\s*\bExamples?:[\s\S]*$/i, '').trimEnd()
  if (bare.length > 0 && utf8Bytes(bare) <= maxBytes) return bare
  if (maxBytes < MIN_TEXT_BYTES) return undefined
  const ellipsisBytes = utf8Bytes('…')
  const room = maxBytes - ellipsisBytes
  if (room < 4) return undefined
  const source = bare.length > 0 ? bare : text
  let out = ''
  let used = 0
  for (const ch of source) {
    const chBytes = utf8Bytes(ch)
    if (used + chBytes > room) break
    out += ch
    used += chBytes
  }
  const stop = Math.max(
    out.lastIndexOf('. '),
    out.lastIndexOf('; '),
    out.lastIndexOf('。'),
    out.lastIndexOf('；'),
  )
  if (stop > out.length / 2) {
    out = out.slice(0, stop + 1)
  }
  const trimmed = out.trimEnd()
  return trimmed.length > 0 ? `${trimmed}…` : undefined
}

function walkSchemaWithCap(node: unknown, propCap: number): unknown {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((item) => walkSchemaWithCap(item, propCap))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'description' && typeof value === 'string') {
      const next = propCap <= 0 ? undefined : cutUtf8Text(value, propCap)
      if (next !== undefined) out.description = next
      continue
    }
    out[key] = walkSchemaWithCap(value, propCap)
  }
  return out
}

function trimToolDescriptions(tool: ToolSchema, toolCap: number, propCap: number): ToolSchema {
  return {
    ...(tool.deferLoading ? { deferLoading: true as const } : {}),
    name: tool.name,
    description: toolCap <= 0 ? '' : (cutUtf8Text(tool.description, toolCap) ?? ''),
    parameters: walkSchemaWithCap(tool.parameters, propCap) as ToolSchema['parameters'],
  }
}

function serializedToolBytes(tool: ToolSchema): number {
  return utf8Bytes(JSON.stringify(tool))
}

function serializedToolsBytes(tools: readonly ToolSchema[]): number {
  return utf8Bytes(JSON.stringify(tools))
}

function estimatedAgyBytesFor(tools: readonly ToolSchema[], overhead: number): number {
  return serializedToolsBytes(tools) + tools.length * overhead
}

function estimatedAgyTokensFor(tools: readonly ToolSchema[], overhead: number): number {
  let tokens = 0
  for (const tool of tools) {
    tokens += Math.ceil((serializedToolBytes(tool) + overhead) / 3)
  }
  return tokens
}

function compactToBudget(
  tools: readonly ToolSchema[],
  maxBytes: number,
  overhead: number,
  maxTokensOverride?: number,
): { tools: readonly ToolSchema[]; compacted: boolean } {
  if (tools.length === 0) return { tools, compacted: false }
  const maxTokens = maxTokensOverride ?? Math.floor(maxBytes / 3)
  const schemaBudget = Math.max(0, maxBytes - tools.length * overhead)
  const fits = (list: readonly ToolSchema[]): boolean =>
    estimatedAgyTokensFor(list, overhead) <= maxTokens
    && estimatedAgyBytesFor(list, overhead) <= maxBytes
    && serializedToolsBytes(list) <= schemaBudget

  if (fits(tools)) return { tools, compacted: false }

  let current: readonly ToolSchema[] = tools
  for (const step of COMPACT_STEPS) {
    current = tools.map((tool) => trimToolDescriptions(tool, step.toolDesc, step.propDesc))
    if (fits(current)) return { tools: current, compacted: true }
  }
  return { tools: current, compacted: true }
}

export function buildRouterToolSchema(routedNames: readonly string[]): ToolSchema {
  const preview = routedNames.slice(0, 10).join(', ')
  const more = routedNames.length > 10 ? ` (+${routedNames.length - 10} more)` : ''
  return {
    name: BRIDGE_ROUTER_TOOL_NAME,
    description: `Call any overflow DSH tool by exact short name (${routedNames.length} tools: ${preview}${more}), or set describe=true to inspect full uncompressed schema of any DSH tool. See <dsh-tool-signatures>.`,
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Exact DSH short tool name listed in <dsh-tool-signatures>.',
        },
        arguments: {
          type: 'object',
          description: 'JSON object matching the target tool parameters.',
        },
        describe: {
          type: 'boolean',
          description: 'When true, return the full uncompressed description and parameter schema for `name` without executing it.',
        },
      },
      required: ['name'],
    },
  }
}

const MAX_FULL_SCHEMA_CHARS = 12_000

/** 渲染单个 DSH 工具未压缩的完整说明与参数 schema，供桥侧本地查表即时返回。 */
export function formatFullToolSchema(tool: ToolSchema): string {
  const lines = [
    `### ${tool.name}`,
    `Signature: ${renderToolSignature(tool)}`,
  ]
  const desc = tool.description.trim()
  if (desc) lines.push(`Description: ${desc}`)
  const paramsJson = JSON.stringify(tool.parameters, null, 2)
  const body = paramsJson.length > MAX_FULL_SCHEMA_CHARS
    ? `${paramsJson.slice(0, MAX_FULL_SCHEMA_CHARS)}\n…(truncated)`
    : paramsJson
  lines.push(`Parameters:\n${body}`)
  return lines.join('\n')
}

/** 为缺参报错提取缺失字段的原始约束与说明，避免模型反复盲猜。 */
export function formatMissingParameterHints(tool: ToolSchema, missing: readonly string[]): string {
  const properties = asRecord(asRecord(tool.parameters)?.properties)
  if (!properties) return ''
  const hints: string[] = []
  for (const key of missing) {
    const prop = asRecord(properties[key])
    if (!prop) continue
    const desc = typeof prop.description === 'string' ? prop.description.trim() : ''
    const typeText = renderType(prop)
    if (desc) {
      const compactDesc = desc.length > 240 ? `${desc.slice(0, 240)}…` : desc
      hints.push(`- ${key} (${typeText}): ${compactDesc}`)
    }
  }
  return hints.length > 0 ? `\n缺失参数说明：\n${hints.join('\n')}` : ''
}

/** 计算溢出路由淘汰优先级（返回值越小越先被收口到 `dsh_call_tool`）。 */
function overflowEvictionTier(tool: ToolSchema): number {
  if (tool.deferLoading === true) return 0
  if (tool.name.startsWith('mcp__')) return 1
  if (!CORE_DIRECT_TOOL_NAMES.has(tool.name)) return 2
  return 3
}

/**
 * 规划暴露给 `agy` 的 MCP 工具集：
 * - 先经 `sanitizeToolSchema` 完成兼容性清洗与装饰键剥离；
 * - 超长/非法字符工具名无条件收口至 `dsh_call_tool`；
 * - 其余工具走固定阶梯（240 B → 96 B → 0 B）压缩，超出硬预算时将低优先级长尾工具收口到 `dsh_call_tool`。
 */
export function planExposedTools(
  tools: readonly ToolSchema[],
  options?: ToolBudgetOptions,
): ExposedToolsPlan {
  const overhead = options?.perToolOverheadBytes ?? MCP_TOOL_OVERHEAD_BYTES
  const safeBudget = options?.maxBytes ?? MCP_TOOLS_SAFE_BUDGET_BYTES
  const hardBudget = Math.max(safeBudget, options?.hardBudgetBytes ?? MCP_TOOLS_HARD_BUDGET_BYTES)
  const safeTokens = Math.floor(safeBudget / 3)
  const hardTokens = Math.floor(hardBudget / 3)
  const allowRouter = options?.allowOverflowRouter !== false

  if (tools.length === 0) {
    return {
      exposed: tools,
      routedNames: [],
      rawBytes: 0,
      exposedBytes: 0,
      estimatedAgyBytes: 0,
      estimatedAgyTokens: 0,
      compacted: false,
    }
  }

  const rawBytes = serializedToolsBytes(tools)
  const sanitized = tools.map((tool) => sanitizeToolSchema(tool))
  const sanitizedBytes = serializedToolsBytes(sanitized)
  const sanitizedChanged = sanitizedBytes !== rawBytes
  const canUseRouter = allowRouter && !sanitized.some((tool) => tool.name === BRIDGE_ROUTER_TOOL_NAME)

  // 前置硬规则（agy 1.5.25）：凡加最坏前缀后超过 64 字符或含非法字符的工具名，
  // 无论总字节预算是否超限，均无条件收口至 `dsh_call_tool`，避免被 agy 静默拒载。
  const forcedRoutedIndices = new Set<number>()
  if (canUseRouter) {
    for (let i = 0; i < sanitized.length; i += 1) {
      if (requiresRouterForNameSafety(sanitized[i]!.name)) forcedRoutedIndices.add(i)
    }
  }

  const firstPass = compactToBudget(sanitized, safeBudget, overhead)
  const firstExposedBytes = serializedToolsBytes(firstPass.tools)
  const firstEst = firstExposedBytes + firstPass.tools.length * overhead
  const firstTokens = estimatedAgyTokensFor(firstPass.tools, overhead)

  if (
    !canUseRouter
    || (forcedRoutedIndices.size === 0 && (
      (firstEst <= hardBudget && firstTokens <= hardTokens)
      || sanitized.length <= 2
    ))
  ) {
    return {
      exposed: firstPass.tools,
      routedNames: [],
      rawBytes,
      exposedBytes: firstExposedBytes,
      estimatedAgyBytes: firstEst,
      estimatedAgyTokens: firstTokens,
      compacted: firstPass.compacted || sanitizedChanged,
    }
  }

  const collectRoutedNames = (indices: ReadonlySet<number>): string[] => {
    const names: string[] = []
    for (let i = 0; i < sanitized.length; i += 1) {
      if (indices.has(i)) names.push(sanitized[i]!.name)
    }
    return names
  }

  const buildWithRouter = (indices: ReadonlySet<number>): {
    exposed: readonly ToolSchema[]
    routedNames: string[]
    exposedBytes: number
    estimatedAgyBytes: number
    estimatedAgyTokens: number
  } => {
    const directRaw: ToolSchema[] = []
    const routedNames: string[] = []
    for (let i = 0; i < sanitized.length; i += 1) {
      if (indices.has(i)) routedNames.push(sanitized[i]!.name)
      else directRaw.push(sanitized[i]!)
    }
    const routerTool = buildRouterToolSchema(routedNames)
    const routerBytes = serializedToolBytes(routerTool)
    const routerCost = routerBytes + overhead
    const routerTokens = Math.ceil(routerCost / 3)
    const commaBytes = directRaw.length > 0 ? 1 : 0
    // 溢出工具移走后，为留下的直出核心工具在真实剩余预算（字节 + token）内重新跑阶梯压缩
    const directBudget = Math.max(0, safeBudget - routerCost - commaBytes)
    const directMaxTokens = Math.max(0, safeTokens - routerTokens)
    const directPass = compactToBudget(directRaw, directBudget, overhead, directMaxTokens)
    const exposed = [...directPass.tools, routerTool]
    const exposedBytes = serializedToolsBytes(exposed)
    return {
      exposed,
      routedNames,
      exposedBytes,
      estimatedAgyBytes: exposedBytes + exposed.length * overhead,
      estimatedAgyTokens: estimatedAgyTokensFor(exposed, overhead),
    }
  }

  // 存在强制收口工具（超长/非法名）时，也必须基于真实路由工具体积校验 hardBudget 与 hardTokens
  if (forcedRoutedIndices.size > 0) {
    const forcedOnly = buildWithRouter(forcedRoutedIndices)
    if (forcedOnly.estimatedAgyBytes <= hardBudget && forcedOnly.estimatedAgyTokens <= hardTokens) {
      return {
        exposed: forcedOnly.exposed,
        routedNames: forcedOnly.routedNames,
        rawBytes,
        exposedBytes: forcedOnly.exposedBytes,
        estimatedAgyBytes: forcedOnly.estimatedAgyBytes,
        estimatedAgyTokens: forcedOnly.estimatedAgyTokens,
        compacted: true,
      }
    }
  }

  // 按最紧裁剪水位测量单工具字节与 token，避免未裁剪描述干扰淘汰判断
  const tightStep = COMPACT_STEPS[COMPACT_STEPS.length - 1]!
  const tightTools = sanitized.map((tool) => trimToolDescriptions(tool, tightStep.toolDesc, tightStep.propDesc))
  const sizeByIndex = tightTools.map((tool) => serializedToolBytes(tool))
  const tokensByIndex = sizeByIndex.map((bytes) => Math.ceil((bytes + overhead) / 3))

  // 按优先级与体积排序决定收口顺序：先强制收口（超长/非法字符），再 deferLoading、mcp__*、非核心、核心。
  const candidates = sanitized
    .map((tool, index) => ({
      index,
      tier: overflowEvictionTier(tool),
      bytes: sizeByIndex[index]!,
      tokens: tokensByIndex[index]!,
    }))
    .filter((candidate) => !forcedRoutedIndices.has(candidate.index))
    .sort((a, b) => a.tier - b.tier || b.bytes - a.bytes || a.index - b.index)

  const routedIndices = new Set<number>(forcedRoutedIndices)
  let directBytesSum = 0
  let directTokensSum = 0
  let directCount = 0
  for (let i = 0; i < sanitized.length; i += 1) {
    if (!routedIndices.has(i)) {
      directBytesSum += sizeByIndex[i]!
      directTokensSum += tokensByIndex[i]!
      directCount += 1
    }
  }

  // 动态基于真实 buildRouterToolSchema(routedNames) 计算路由工具序列化字节与 token，杜绝低估
  const measureCurrentWithRouter = (): { estBytes: number; estTokens: number } => {
    const routerTool = buildRouterToolSchema(collectRoutedNames(routedIndices))
    const routerBytes = serializedToolBytes(routerTool)
    const routerCost = routerBytes + overhead
    const routerTokens = Math.ceil(routerCost / 3)
    const totalCount = directCount + 1
    const jsonBytes = 2 + directBytesSum + routerBytes + Math.max(0, totalCount - 1)
    return {
      estBytes: jsonBytes + totalCount * overhead,
      estTokens: directTokensSum + routerTokens,
    }
  }

  const minDirectKeep = Math.min(8, Math.max(0, sanitized.length - forcedRoutedIndices.size - 1))

  for (const candidate of candidates) {
    if (routedIndices.size > 0) {
      const current = measureCurrentWithRouter()
      const fitsSafe = current.estBytes <= safeBudget && current.estTokens <= safeTokens
      if (fitsSafe) break
      const fitsHard = current.estBytes <= hardBudget && current.estTokens <= hardTokens
      if (fitsHard && directCount <= minDirectKeep) break
    }
    routedIndices.add(candidate.index)
    directBytesSum -= candidate.bytes
    directTokensSum -= candidate.tokens
    directCount -= 1
  }

  if (routedIndices.size === 0) {
    return {
      exposed: firstPass.tools,
      routedNames: [],
      rawBytes,
      exposedBytes: firstExposedBytes,
      estimatedAgyBytes: firstEst,
      estimatedAgyTokens: firstTokens,
      compacted: firstPass.compacted || sanitizedChanged,
    }
  }

  const finalPlan = buildWithRouter(routedIndices)
  return {
    exposed: finalPlan.exposed,
    routedNames: finalPlan.routedNames,
    rawBytes,
    exposedBytes: finalPlan.exposedBytes,
    estimatedAgyBytes: finalPlan.estimatedAgyBytes,
    estimatedAgyTokens: finalPlan.estimatedAgyTokens,
    compacted: true,
  }
}
