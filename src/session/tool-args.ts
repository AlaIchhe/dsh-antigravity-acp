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
  } else if (plan.exposed.some((tool) => tool.name === BRIDGE_SCHEMA_TOOL_NAME)) {
    header.push(
      `- 部分工具描述已按预算压缩；若需查看任意工具未压缩的完整说明与参数约束，调用 \`mcp_dsh-tools_<会话后缀>_${BRIDGE_SCHEMA_TOOL_NAME}\` 传入 \`{ "names": ["<短名>"] }\`（桥侧本地即时返回，不执行工具）。`,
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
 * `agy 1.5+` 对暴露给模型的 MCP 工具存在双关卡：
 * 1. `SplitEnabledToolsByEagerLazy`：单工具超过 ~691 tokens（~2,073 B）时可能被划入 `Lazy`；
 *    可通过 `_meta: { "antigravity/alwaysLoad": true }` 强制保持在 `Eager`。
 * 2. 全局 `20,000` customization tokens 硬上限（MCP Tools + Skills + Workflows + Subagents 共享），
 *    精确计费公式为 `ceil(utf8Bytes / 3)`，且 `agy` 会为每个 MCP 工具注入约 320–350 B 的
 *    `toolSummary` 参数与前缀开销；超限时按单工具体积从大到小静默丢弃。
 *
 * 采用「Schema 清洗 + A 层二分水位削峰 + B 层溢出路由」混合自适应策略：
 * - **预处理**：经 `sanitizeToolSchema` 剥离 `$schema`/`title`/`examples`，修复 RE2 正则、缺 `items` 数组与 `$ref`/`allOf`/`const`；
 * - **A（二分水位削峰 / Water-Filling）**：按 `ceil(utf8Bytes / 3)` 精算 token，在保守共享水位（默认 40 KB ≈ 13,333 tok，
 *   为内置 skills 与其它 MCP 预留 ~6,667 tok 余量）内二分求最大可行水位 `L*`：
 *   普通属性 `1×L`、顶层工具描述 `2.5×L`、裸 `object`/联合变体契约属性 `11×L`；截断后 `< 24 B` 的半截碎片直接丢弃。
 * - **B（溢出路由兜底）**：当工具数过多（如 150–300 个）、连 `L = 0` 仍超出硬阈值（46 KB ≈ 15,333 tok）时，
 *   自动将低优先级/长尾工具收口到单一路由工具 `dsh_call_tool(name, arguments)`，死保核心工具始终一等直出，
 *   并在腾出预算后对留下的直出工具重新跑二分水位以恢复清晰描述。
 */
export const BRIDGE_ROUTER_TOOL_NAME = 'dsh_call_tool'
export const BRIDGE_SCHEMA_TOOL_NAME = 'dsh_tool_schema'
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

const SINGLE_TOOL_HYGIENE_MIN_COUNT = 20
const SINGLE_TOOL_HYGIENE_MAX_BYTES = 1_800
const SINGLE_TOOL_HYGIENE_WATER_LEVEL = 96
const TOOL_DESC_WEIGHT = 2.5
const CONTRACT_DESC_WEIGHT = 11
const CONTRACT_HINT_RE = /\b(Variants|Accepts anyOf):|\b(placeholder|exact format|format:|range:)|占位符|格式[:：为是]|取值范围/i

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

function isContractSchemaNode(node: Record<string, unknown>): boolean {
  const desc = typeof node.description === 'string' ? node.description : ''
  if (CONTRACT_HINT_RE.test(desc)) return true
  const types = Array.isArray(node.type) ? node.type : [node.type]
  if (!types.includes('object')) return false
  const props = asRecord(node.properties)
  return !props || Object.keys(props).length === 0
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

function trimDescription(text: string, maxBytes: number): string | undefined {
  if (!Number.isFinite(maxBytes)) return text
  if (utf8Bytes(text) <= maxBytes) return text
  if (maxBytes < MIN_TEXT_BYTES) return undefined
  return cutUtf8Text(text, maxBytes)
}

function walkSchemaWithWaterLevel(node: unknown, waterLevel: number): unknown {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((item) => walkSchemaWithWaterLevel(item, waterLevel))
  const rec = node as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rec)) {
    if (key === 'description' && typeof value === 'string') {
      const cap = waterLevel <= 0
        ? 0
        : isContractSchemaNode(rec)
          ? Math.floor(waterLevel * CONTRACT_DESC_WEIGHT)
          : Math.floor(waterLevel)
      const next = cap <= 0 ? undefined : trimDescription(value, cap)
      if (next !== undefined) out.description = next
      continue
    }
    if (
      (key === 'properties' || key === '$defs' || key === 'definitions' || key === 'patternProperties' || key === 'dependentSchemas')
      && value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
    ) {
      const childMap: Record<string, unknown> = {}
      for (const [childKey, childVal] of Object.entries(value as Record<string, unknown>)) {
        childMap[childKey] = walkSchemaWithWaterLevel(childVal, waterLevel)
      }
      out[key] = childMap
      continue
    }
    out[key] = walkSchemaWithWaterLevel(value, waterLevel)
  }
  return out
}

function applyWaterLevelToTool(tool: ToolSchema, waterLevel: number): ToolSchema {
  if (!Number.isFinite(waterLevel)) return tool
  const toolCap = waterLevel <= 0 ? 0 : Math.floor(waterLevel * TOOL_DESC_WEIGHT)
  const nextDesc = toolCap <= 0 ? '' : (trimDescription(tool.description, toolCap) ?? '')
  return {
    ...(tool.deferLoading ? { deferLoading: true as const } : {}),
    name: tool.name,
    description: nextDesc,
    parameters: walkSchemaWithWaterLevel(tool.parameters, waterLevel) as ToolSchema['parameters'],
  }
}

function maxDescriptionBytesInNode(node: unknown): number {
  if (node === null || typeof node !== 'object') return 0
  if (Array.isArray(node)) {
    let best = 0
    for (const item of node) best = Math.max(best, maxDescriptionBytesInNode(item))
    return best
  }
  let best = 0
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'description' && typeof value === 'string') {
      best = Math.max(best, utf8Bytes(value))
    } else if (value !== null && typeof value === 'object') {
      best = Math.max(best, maxDescriptionBytesInNode(value))
    }
  }
  return best
}

function maxDescriptionBytesForTools(tools: readonly ToolSchema[]): number {
  let best = 0
  for (const tool of tools) {
    best = Math.max(best, utf8Bytes(tool.description), maxDescriptionBytesInNode(tool.parameters))
  }
  return best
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

function applySingleToolHygiene(tools: readonly ToolSchema[]): { tools: readonly ToolSchema[]; changed: boolean } {
  if (tools.length < SINGLE_TOOL_HYGIENE_MIN_COUNT) return { tools, changed: false }
  let changed = false
  const next = tools.map((tool) => {
    if (serializedToolBytes(tool) <= SINGLE_TOOL_HYGIENE_MAX_BYTES) return tool
    const shrunk = applyWaterLevelToTool(tool, SINGLE_TOOL_HYGIENE_WATER_LEVEL)
    if (serializedToolBytes(shrunk) < serializedToolBytes(tool)) {
      changed = true
      return shrunk
    }
    return tool
  })
  return { tools: changed ? next : tools, changed }
}

function binarySearchWaterLevel(
  baseTools: readonly ToolSchema[],
  predicate: (tool: ToolSchema) => boolean,
  fits: (list: readonly ToolSchema[]) => boolean,
): { tools: readonly ToolSchema[]; fits: boolean } {
  const targeted = baseTools.filter(predicate)
  const applyAt = (level: number): readonly ToolSchema[] =>
    baseTools.map((tool) => (predicate(tool) ? applyWaterLevelToTool(tool, level) : tool))

  const atZero = applyAt(0)
  if (!fits(atZero)) {
    return { tools: atZero, fits: false }
  }

  let lo = 0
  let hi = Math.max(MIN_TEXT_BYTES, maxDescriptionBytesForTools(targeted))
  let best = atZero
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = applyAt(mid)
    if (fits(candidate)) {
      best = candidate
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return { tools: best, fits: true }
}

function compactToBudget(
  tools: readonly ToolSchema[],
  maxBytes: number,
  overhead: number,
): { tools: readonly ToolSchema[]; compacted: boolean } {
  if (tools.length === 0) return { tools, compacted: false }
  const maxTokens = Math.floor(maxBytes / 3)
  const schemaBudget = Math.max(MCP_TOOLS_MIN_BUDGET_BYTES, maxBytes - tools.length * overhead)
  const fits = (list: readonly ToolSchema[]): boolean =>
    estimatedAgyTokensFor(list, overhead) <= maxTokens
    && estimatedAgyBytesFor(list, overhead) <= maxBytes
    && serializedToolsBytes(list) <= schemaBudget

  if (fits(tools)) {
    const hygiene = applySingleToolHygiene(tools)
    return { tools: hygiene.tools, compacted: hygiene.changed }
  }

  let current: readonly ToolSchema[] = tools
  const hasDeferred = tools.some((tool) => tool.deferLoading === true)
  if (hasDeferred) {
    const deferredPass = binarySearchWaterLevel(tools, (tool) => tool.deferLoading === true, fits)
    current = deferredPass.tools
    if (deferredPass.fits) {
      return { tools: current, compacted: true }
    }
  }

  const remainingPass = binarySearchWaterLevel(
    current,
    (tool) => !hasDeferred || tool.deferLoading !== true,
    fits,
  )
  return { tools: remainingPass.tools, compacted: true }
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

export function buildSchemaInspectorToolSchema(): ToolSchema {
  return {
    name: BRIDGE_SCHEMA_TOOL_NAME,
    description: 'Return full uncompressed description and parameter schema for DSH tools whose descriptions were compacted. Local read-only lookup; does not execute the tools.',
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact DSH short tool names (1..10) from <dsh-tool-signatures>.',
        },
      },
      required: ['names'],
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

function hasEmptiedDescription(
  originals: readonly ToolSchema[],
  compacted: readonly ToolSchema[],
): boolean {
  const byName = new Map(compacted.map((tool) => [tool.name, tool]))
  for (const orig of originals) {
    if (orig.description.trim().length === 0) continue
    const next = byName.get(orig.name)
    if (next && next.description.trim().length === 0) return true
  }
  return false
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
 * - 常态走二分水位削峰（`1× / 2.5× / 11×` 契约保护），尽量让全部工具以一等工具直出；
 * - 仅当压到 `L = 0` 后估算 `agy` 总占用仍超出 `hardBudgetBytes` 时，将低优先级长尾工具收口到 `dsh_call_tool`。
 */
export function planExposedTools(
  tools: readonly ToolSchema[],
  options?: ToolBudgetOptions,
): ExposedToolsPlan {
  const overhead = options?.perToolOverheadBytes ?? MCP_TOOL_OVERHEAD_BYTES
  const safeBudget = options?.maxBytes ?? MCP_TOOLS_SAFE_BUDGET_BYTES
  const hardBudget = Math.max(safeBudget, options?.hardBudgetBytes ?? MCP_TOOLS_HARD_BUDGET_BYTES)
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

  // 无超长工具名且未超硬预算、不允许路由、工具过少或 DSH 自身已声明同名工具时，全部一等直出。
  if (
    !canUseRouter
    || (forcedRoutedIndices.size === 0 && (
      (firstEst <= hardBudget && firstTokens <= hardTokens)
      || sanitized.length <= 2
    ))
  ) {
    // 若未激活溢出路由、允许合成辅助工具，且二分水位削峰清空了至少一个工具的 description，
    // 附带极轻的 `dsh_tool_schema` 供模型按需本地查回完整约束，避免直出工具失明。
    if (
      allowRouter
      && hasEmptiedDescription(sanitized, firstPass.tools)
      && !sanitized.some((tool) => tool.name === BRIDGE_SCHEMA_TOOL_NAME)
    ) {
      const schemaTool = buildSchemaInspectorToolSchema()
      const schemaCost = serializedToolBytes(schemaTool) + overhead
      const adjustedBudget = Math.max(MCP_TOOLS_MIN_BUDGET_BYTES, safeBudget - schemaCost)
      const adjustedPass = compactToBudget(sanitized, adjustedBudget, overhead)
      const withInspector = [...adjustedPass.tools, schemaTool]
      const withInspectorBytes = serializedToolsBytes(withInspector)
      const withInspectorEst = withInspectorBytes + withInspector.length * overhead
      const withInspectorTokens = estimatedAgyTokensFor(withInspector, overhead)
      if (withInspectorEst <= hardBudget && withInspectorTokens <= hardTokens) {
        return {
          exposed: withInspector,
          routedNames: [],
          rawBytes,
          exposedBytes: withInspectorBytes,
          estimatedAgyBytes: withInspectorEst,
          estimatedAgyTokens: withInspectorTokens,
          compacted: true,
        }
      }
    }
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

  // 按优先级与体积排序决定收口顺序：先强制收口（超长/非法字符），再 deferLoading、mcp__*、非核心、核心。
  const sizeByIndex = firstPass.tools.map((tool) => serializedToolBytes(tool))
  const candidates = sanitized
    .map((tool, index) => ({ index, tier: overflowEvictionTier(tool), bytes: sizeByIndex[index]! }))
    .filter((candidate) => !forcedRoutedIndices.has(candidate.index))
    .sort((a, b) => a.tier - b.tier || b.bytes - a.bytes || a.index - b.index)

  const routedIndices = new Set<number>(forcedRoutedIndices)
  let runningEst = firstEst
  for (const idx of forcedRoutedIndices) {
    runningEst -= (sizeByIndex[idx] ?? 0) + overhead
  }
  // 预留路由工具自身的估算字节（含 agy 注入开销）
  const routerReserveBytes = 520 + overhead
  const minDirectKeep = Math.min(8, Math.max(0, sanitized.length - forcedRoutedIndices.size - 1))

  if (runningEst + routerReserveBytes > hardBudget || (forcedRoutedIndices.size === 0 && (firstEst > hardBudget || firstTokens > hardTokens))) {
    for (const candidate of candidates) {
      if (runningEst + routerReserveBytes <= safeBudget) break
      if (sanitized.length - routedIndices.size <= minDirectKeep) break
      routedIndices.add(candidate.index)
      runningEst -= candidate.bytes + overhead
    }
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

  const directRaw: ToolSchema[] = []
  const routedNames: string[] = []
  for (let i = 0; i < sanitized.length; i += 1) {
    if (routedIndices.has(i)) routedNames.push(sanitized[i]!.name)
    else directRaw.push(sanitized[i]!)
  }

  const routerTool = buildRouterToolSchema(routedNames)
  const routerCost = serializedToolBytes(routerTool) + overhead
  // 溢出工具移走后，为留下的直出核心工具在剩余预算内重新跑二分水位（尽量恢复可读描述与契约说明）
  const directBudget = Math.max(MCP_TOOLS_MIN_BUDGET_BYTES, safeBudget - routerCost)
  const directPass = compactToBudget(directRaw, directBudget, overhead)
  const exposed = [...directPass.tools, routerTool]
  const exposedBytes = serializedToolsBytes(exposed)
  return {
    exposed,
    routedNames,
    rawBytes,
    exposedBytes,
    estimatedAgyBytes: exposedBytes + exposed.length * overhead,
    estimatedAgyTokens: estimatedAgyTokensFor(exposed, overhead),
    compacted: true,
  }
}
