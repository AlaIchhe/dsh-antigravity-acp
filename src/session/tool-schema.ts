/**
 * MCP 工具 JSON Schema 兼容性清洗（纯函数，无 IO）：
 * 1. 剥离纯装饰关键字（`$schema` / `title` / `examples`，绝不误删同名参数）；
 * 2. 轻量展开本地 `$ref`、`allOf`、`const`，将可空联合降维为 `type: [T, "null"]`，
 *    并为复杂 `oneOf` / `anyOf` 变体生成 `Variants:` / `Accepts anyOf:` 契约提示；
 * 3. 转写/降级 Go RE2 不兼容的 `pattern` / `patternProperties`（避免 `agy` 在 building toolbox 阶段整轮失败）；
 * 4. 为缺少 `items` 的 `type: "array"` 与 `prefixItems` 补齐兼容 `items`（避免 Gemini / CloudCode 400）。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

const DECORATIVE_KEYWORDS = new Set(['$schema', 'title', 'examples'])
const POINTER_MAP_KEYWORDS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'])
const NUMBER_BOUNDS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
] as const

const MAX_DEPTH = 32
const MAX_INLINED_NODES = 2048
const MAX_VARIANT_SUMMARY_CHARS = 180
const MAX_VARIANT_HINT_CHARS = 900

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function appendHint(node: JsonRecord, hint: string): void {
  if (!hint) return
  if (typeof node.description === 'string' && node.description.trim().length > 0) {
    if (!node.description.includes(hint)) {
      node.description = `${node.description.trimEnd()} (${hint})`
    }
  } else {
    node.description = hint
  }
}

function clipText(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/* ── 1. Go RE2 正则清洗 ─────────────────────────────────────────────── */

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function joinSurrogates(high: number, low: number): number {
  return 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)
}

function emitRe2Hex(cp: number): string {
  if (cp < 0 || cp > 0x10ffff) return ''
  return `\\x{${cp.toString(16).toUpperCase()}}`
}

function parseJsUnicodeEscape(source: string, index: number): { cp: number; end: number } | undefined {
  if (source[index] !== '\\' || source[index + 1] !== 'u') return undefined
  if (source[index + 2] === '{') {
    const close = source.indexOf('}', index + 3)
    if (close === -1 || close === index + 3) return undefined
    const hex = source.slice(index + 3, close)
    if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return undefined
    const cp = Number.parseInt(hex, 16)
    if (!Number.isFinite(cp) || cp > 0x10ffff) return undefined
    return { cp, end: close }
  }
  const hex = source.slice(index + 2, index + 6)
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined
  return { cp: Number.parseInt(hex, 16), end: index + 5 }
}

/**
 * 将 ECMA-262 正则改写为 Go RE2 兼容正则；无法安全表达时返回 `undefined`。
 */
const RE2_OUTSIDE_CLASS_LETTER_ESCAPES = new Set([
  'f', 'n', 'r', 't', 'v',
  'd', 'D', 's', 'S', 'w', 'W',
  'b', 'B',
])

const RE2_INSIDE_CLASS_LETTER_ESCAPES = new Set([
  'f', 'n', 'r', 't', 'v',
  'd', 'D', 's', 'S', 'w', 'W',
])

const RE2_CLASS_SHORTHAND_ESCAPES = new Set(['d', 'D', 's', 'S', 'w', 'W'])

const RE2_UNICODE_PROPERTIES = new Set([
  // Unicode General Categories
  'L', 'Lu', 'Ll', 'Lt', 'Lm', 'Lo',
  'M', 'Mn', 'Mc', 'Me',
  'N', 'Nd', 'Nl', 'No',
  'P', 'Pc', 'Pd', 'Ps', 'Pe', 'Pi', 'Pf', 'Po',
  'S', 'Sm', 'Sc', 'Sk', 'So',
  'Z', 'Zs', 'Zl', 'Zp',
  'C', 'Cc', 'Cf', 'Cs', 'Co', 'Cn',
  // Common Unicode Scripts supported by Go RE2 (unicode.Scripts)
  'Latin', 'Han', 'Hiragana', 'Katakana', 'Hangul',
  'Cyrillic', 'Greek', 'Arabic', 'Hebrew', 'Devanagari', 'Thai',
  'Common', 'Inherited',
  'Armenian', 'Bengali', 'Bopomofo', 'Braille', 'Canadian_Aboriginal',
  'Cherokee', 'Coptic', 'Ethiopic', 'Georgian', 'Gujarati', 'Gurmukhi',
  'Kannada', 'Khmer', 'Lao', 'Malayalam', 'Mongolian', 'Myanmar',
  'Ogham', 'Oriya', 'Runic', 'Sinhala', 'Syriac', 'Tamil', 'Telugu',
  'Thaana', 'Tibetan', 'Yi',
])

const RE2_POSIX_CLASSES = new Set([
  'alnum', 'alpha', 'ascii', 'blank', 'cntrl', 'digit', 'graph',
  'lower', 'print', 'punct', 'space', 'upper', 'word', 'xdigit',
])

const RE2_MAX_REPEAT = 1000

export function sanitizeRe2Pattern(source: string): string | undefined {
  if (typeof source !== 'string') return undefined
  // 先确认是合法 JS 正则（至少不破坏基本结构）
  try {
    new RegExp(source)
  } catch {
    return undefined
  }

  let out = ''
  const charClass: {
    active: boolean
    first: boolean
    lastToken: 'none' | 'char' | 'shorthand' | 'range'
    pendingDash: boolean
    dashLeftShorthand: boolean
  } = {
    active: false,
    first: false,
    lastToken: 'none',
    pendingDash: false,
    dashLeftShorthand: false,
  }
  let parenDepth = 0

  const pushCharClassToken = (kind: 'char' | 'shorthand'): boolean => {
    charClass.first = false
    if (charClass.pendingDash) {
      if (charClass.dashLeftShorthand || kind === 'shorthand') return false
      charClass.pendingDash = false
      charClass.dashLeftShorthand = false
      charClass.lastToken = 'range'
      return true
    }
    charClass.lastToken = kind
    return true
  }

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!

    // 处理原始 UTF-16 代理对
    const code = source.charCodeAt(i)
    if (isHighSurrogate(code) && i + 1 < source.length) {
      const nextEsc = parseJsUnicodeEscape(source, i + 1)
      if (nextEsc && isLowSurrogate(nextEsc.cp)) {
        if (charClass.active && !pushCharClassToken('char')) return undefined
        out += emitRe2Hex(joinSurrogates(code, nextEsc.cp))
        i = nextEsc.end
        continue
      }
      const nextCode = source.charCodeAt(i + 1)
      if (isLowSurrogate(nextCode)) {
        if (charClass.active && !pushCharClassToken('char')) return undefined
        out += emitRe2Hex(joinSurrogates(code, nextCode))
        i += 1
        continue
      }
      return undefined
    }
    if (isLowSurrogate(code)) return undefined

    if (ch === '\\') {
      if (i + 1 >= source.length) return undefined
      const next = source[i + 1]!

      // JS \uXXXX / \u{XXXXX} -> RE2 \x{XXXX}
      if (next === 'u') {
        const parsed = parseJsUnicodeEscape(source, i)
        if (!parsed) return undefined
        if (isHighSurrogate(parsed.cp)) {
          const after = parsed.end + 1
          const nextEsc = parseJsUnicodeEscape(source, after)
          if (nextEsc && isLowSurrogate(nextEsc.cp)) {
            if (charClass.active && !pushCharClassToken('char')) return undefined
            out += emitRe2Hex(joinSurrogates(parsed.cp, nextEsc.cp))
            i = nextEsc.end
            continue
          }
          if (after < source.length && isLowSurrogate(source.charCodeAt(after))) {
            if (charClass.active && !pushCharClassToken('char')) return undefined
            out += emitRe2Hex(joinSurrogates(parsed.cp, source.charCodeAt(after)))
            i = after
            continue
          }
          return undefined
        }
        if (isLowSurrogate(parsed.cp)) return undefined
        if (charClass.active && !pushCharClassToken('char')) return undefined
        out += emitRe2Hex(parsed.cp)
        i = parsed.end
        continue
      }

      // 反向引用 \1-\9、命名反向引用 \k<...> 在 RE2 中均非法
      if (/^[1-9]$/.test(next)) return undefined

      // \0 后若跟数字（八进制），RE2 语义有差异
      if (next === '0') {
        if (i + 2 < source.length && /[0-7]/.test(source[i + 2]!)) return undefined
        if (charClass.active && !pushCharClassToken('char')) return undefined
        out += '\\x00'
        i += 1
        continue
      }

      // 十六进制转义 \xHH 或 \x{H+}（值 <= 0x10FFFF）
      if (next === 'x') {
        if (source[i + 2] === '{') {
          const close = source.indexOf('}', i + 3)
          if (close === -1 || close === i + 3) return undefined
          const hex = source.slice(i + 3, close)
          if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined
          const trimmedHex = hex.replace(/^0+/, '') || '0'
          if (trimmedHex.length > 6) return undefined
          const cp = Number.parseInt(trimmedHex, 16)
          if (!Number.isFinite(cp) || cp > 0x10ffff) return undefined
          if (charClass.active && !pushCharClassToken('char')) return undefined
          out += source.slice(i, close + 1)
          i = close
          continue
        }
        const hex = source.slice(i + 2, i + 4)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined
        if (charClass.active && !pushCharClassToken('char')) return undefined
        out += source.slice(i, i + 4)
        i += 3
        continue
      }

      // Unicode 属性转义 \p{...} / \P{...}：仅放行 Go RE2 支持的 General Category 与常见 Script
      if (next === 'p' || next === 'P') {
        if (source[i + 2] !== '{') return undefined
        const close = source.indexOf('}', i + 3)
        if (close === -1) return undefined
        const prop = source.slice(i + 3, close)
        if (!RE2_UNICODE_PROPERTIES.has(prop)) return undefined
        if (charClass.active && !pushCharClassToken('shorthand')) return undefined
        out += source.slice(i, close + 1)
        i = close
        continue
      }

      // 其余 \letter 走 Go RE2 ∩ ECMA-262 严格白名单（拒绝 [\b]、\h/\e/\R/\K/\X 以及语义迥异的 \a/\A/\z/\Q/\E）
      if (/^[A-Za-z]$/.test(next)) {
        const allowed = charClass.active
          ? RE2_INSIDE_CLASS_LETTER_ESCAPES.has(next)
          : RE2_OUTSIDE_CLASS_LETTER_ESCAPES.has(next)
        if (!allowed) return undefined
        if (charClass.active) {
          const kind = RE2_CLASS_SHORTHAND_ESCAPES.has(next) ? 'shorthand' : 'char'
          if (!pushCharClassToken(kind)) return undefined
        }
        out += ch + next
        i += 1
        continue
      }

      // 非字母数字转义：Go RE2 仅接受 ASCII 可打印非字母数字字符
      const nextCode = next.charCodeAt(0)
      if (nextCode < 0x20 || nextCode > 0x7e) return undefined
      if (charClass.active && !pushCharClassToken('char')) return undefined
      out += ch + next
      i += 1
      continue
    }

    if (charClass.active) {
      if (ch === ']') {
        if (charClass.first) {
          // POSIX/RE2 中字符类开头首个 `]` 视作字面量，不闭合字符类；因此 `[]` / `[^]` 最终保持未闭合而被拒绝
          if (!pushCharClassToken('char')) return undefined
          out += ch
          continue
        }
        charClass.active = false
        charClass.pendingDash = false
        charClass.dashLeftShorthand = false
        charClass.lastToken = 'none'
        out += ch
        continue
      }
      if (ch === '[' && source[i + 1] === ':') {
        const close = source.indexOf(':]', i + 2)
        if (close !== -1) {
          const rawName = source.slice(i + 2, close)
          const name = rawName.startsWith('^') ? rawName.slice(1) : rawName
          if (!RE2_POSIX_CLASSES.has(name)) return undefined
          if (!pushCharClassToken('shorthand')) return undefined
          out += source.slice(i, close + 2)
          i = close + 1
          continue
        }
      }
      if (ch === '-' && !charClass.pendingDash && (charClass.lastToken === 'char' || charClass.lastToken === 'shorthand')) {
        charClass.pendingDash = true
        charClass.dashLeftShorthand = charClass.lastToken === 'shorthand'
        charClass.first = false
        out += ch
        continue
      }
      if (!pushCharClassToken('char')) return undefined
      out += ch
      continue
    }

    if (ch === '[') {
      charClass.active = true
      charClass.first = true
      charClass.lastToken = 'none'
      charClass.pendingDash = false
      charClass.dashLeftShorthand = false
      if (source[i + 1] === '^') {
        out += '[^'
        i += 1
        continue
      }
      out += ch
      continue
    }

    if (ch === '(') {
      parenDepth += 1
      if (source[i + 1] === '?') {
        const third = source[i + 2]
        // Lookahead / Lookbehind -> RE2 不支持
        if (third === '=' || third === '!') return undefined
        if (third === '<') {
          const fourth = source[i + 3]
          if (fourth === '=' || fourth === '!') return undefined
          // JS 命名捕获组 (?<name>...) -> RE2 (?P<name>...)
          const endName = source.indexOf('>', i + 3)
          if (endName === -1) return undefined
          const groupName = source.slice(i + 3, endName)
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(groupName)) return undefined
          out += `(?P<${groupName}>`
          i = endName
          continue
        }
      }
      out += ch
      continue
    }

    if (ch === ')') {
      parenDepth -= 1
      if (parenDepth < 0) return undefined
      out += ch
      continue
    }

    // Go RE2 量词重复上限为 1000（超出时 regexp.Compile 直接报错）
    if (ch === '{') {
      const quant = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i))
      if (quant) {
        const min = Number(quant[1])
        if (!Number.isSafeInteger(min) || min > RE2_MAX_REPEAT) return undefined
        if (quant[2] !== undefined && quant[2].length > 0) {
          const max = Number(quant[2])
          if (!Number.isSafeInteger(max) || max > RE2_MAX_REPEAT || max < min) return undefined
        }
        out += quant[0]
        i += quant[0].length - 1
        continue
      }
    }

    out += ch
  }

  if (charClass.active || parenDepth !== 0) return undefined
  return out
}

/* ── 2. 本地 $ref / allOf / oneOf / anyOf / const 展开 ────────────── */

interface ExpandContext {
  readonly root: JsonRecord
  inlinedNodes: number
}

function resolveLocalPointer(root: JsonRecord, ref: string): unknown {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return undefined
  const rawSegments = ref.slice(2).split('/')
  const segments: string[] = []
  for (const part of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(part)
    } catch {
      return undefined
    }
    segments.push(decoded.replace(/~1/g, '/').replace(/~0/g, '~'))
  }
  let current: unknown = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (Array.isArray(current) && /^(?:0|[1-9]\d*)$/.test(seg)) {
      const idx = Number(seg)
      if (idx >= current.length) return undefined
      current = current[idx]
      continue
    }
    if (!isRecord(current)) return undefined
    if (!Object.hasOwn(current, seg)) return undefined
    current = current[seg]
    if (POINTER_MAP_KEYWORDS.has(seg) && i === segments.length - 1) return undefined
  }
  return current
}

function isNullSchema(node: unknown): boolean {
  if (!isRecord(node)) return false
  if (node.type === 'null') return true
  if (node.const === null) return true
  if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null) return true
  return false
}

function summarizeVariant(node: unknown): string {
  if (!isRecord(node)) return 'any'
  if (node.const !== undefined) return JSON.stringify(node.const)
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const vals = node.enum.slice(0, 4).map((v) => JSON.stringify(v)).join('|')
    return node.enum.length > 4 ? `${vals}|…` : vals
  }
  if (node.type === 'object' || isRecord(node.properties)) {
    const props = isRecord(node.properties) ? Object.entries(node.properties) : []
    if (props.length === 0) return 'object'
    const req = new Set(Array.isArray(node.required) ? node.required.filter((r): r is string => typeof r === 'string') : [])
    const fields = props.slice(0, 6).map(([k, v]) => {
      const rec = isRecord(v) ? v : undefined
      const tag = rec?.const !== undefined
        ? JSON.stringify(rec.const)
        : Array.isArray(rec?.enum) && rec.enum.length === 1
          ? JSON.stringify(rec.enum[0])
          : typeof rec?.type === 'string'
            ? rec.type
            : 'any'
      return `${k}${req.has(k) ? '' : '?'}: ${tag}`
    })
    return `{ ${fields.join(', ')}${props.length > 6 ? ', …' : ''} }`
  }
  if (node.type === 'array') {
    return `${summarizeVariant(node.items)}[]`
  }
  if (typeof node.type === 'string') return node.type
  if (Array.isArray(node.type)) return node.type.filter((t): t is string => typeof t === 'string').join('|') || 'any'
  return 'any'
}

const ALLOF_HANDLED_KEYS = new Set<string>([
  'description',
  'type',
  'properties',
  'required',
  'patternProperties',
  'dependentSchemas',
  'items',
  'additionalProperties',
  'allOf',
  ...NUMBER_BOUNDS,
])

function mergeAllOfBranches(branches: readonly JsonRecord[], depth = 0): JsonRecord {
  const merged: JsonRecord = {}
  const descriptions: string[] = []
  const mergedProps: JsonRecord = {}
  const mergedPatternProps: JsonRecord = {}
  const mergedDepSchemas: JsonRecord = {}
  const mergedRequired = new Set<string>()
  let hasProps = false
  let hasPatternProps = false
  let hasDepSchemas = false

  for (const branch of branches) {
    if (typeof branch.description === 'string' && branch.description.trim()) {
      const desc = branch.description.trim()
      if (!descriptions.includes(desc)) descriptions.push(desc)
    }
    if (branch.type !== undefined && merged.type === undefined) {
      merged.type = branch.type
    }
    if (isRecord(branch.properties)) {
      hasProps = true
      for (const [k, v] of Object.entries(branch.properties)) {
        const prev = mergedProps[k]
        if (isRecord(prev) && isRecord(v) && depth < MAX_DEPTH) {
          mergedProps[k] = mergeAllOfBranches([prev, v], depth + 1)
        } else if (prev === undefined) {
          mergedProps[k] = v
        }
      }
    }
    if (isRecord(branch.patternProperties)) {
      hasPatternProps = true
      for (const [k, v] of Object.entries(branch.patternProperties)) {
        const prev = mergedPatternProps[k]
        if (isRecord(prev) && isRecord(v) && depth < MAX_DEPTH) {
          mergedPatternProps[k] = mergeAllOfBranches([prev, v], depth + 1)
        } else if (prev === undefined) {
          mergedPatternProps[k] = v
        }
      }
    }
    if (isRecord(branch.dependentSchemas)) {
      hasDepSchemas = true
      for (const [k, v] of Object.entries(branch.dependentSchemas)) {
        const prev = mergedDepSchemas[k]
        if (isRecord(prev) && isRecord(v) && depth < MAX_DEPTH) {
          mergedDepSchemas[k] = mergeAllOfBranches([prev, v], depth + 1)
        } else if (prev === undefined) {
          mergedDepSchemas[k] = v
        }
      }
    }
    if (Array.isArray(branch.required)) {
      for (const r of branch.required) {
        if (typeof r === 'string') mergedRequired.add(r)
      }
    }
    if (branch.items !== undefined) {
      if (merged.items === undefined) {
        merged.items = branch.items
      } else if (isRecord(merged.items) && isRecord(branch.items) && depth < MAX_DEPTH) {
        merged.items = mergeAllOfBranches([merged.items, branch.items], depth + 1)
      }
    }
    if (branch.additionalProperties !== undefined) {
      if (merged.additionalProperties === undefined) {
        merged.additionalProperties = branch.additionalProperties
      } else if (isRecord(merged.additionalProperties) && isRecord(branch.additionalProperties) && depth < MAX_DEPTH) {
        merged.additionalProperties = mergeAllOfBranches([merged.additionalProperties, branch.additionalProperties], depth + 1)
      }
    }
    for (const bound of NUMBER_BOUNDS) {
      const val = branch[bound]
      if (typeof val !== 'number') continue
      const prev = merged[bound]
      if (typeof prev !== 'number') {
        merged[bound] = val
      } else if (bound.startsWith('min') || bound === 'exclusiveMinimum') {
        merged[bound] = Math.max(prev, val)
      } else {
        merged[bound] = Math.min(prev, val)
      }
    }
    // 保留其余所有合法关键字（format、default、multipleOf、uniqueItems、anyOf、oneOf、prefixItems、enum、pattern 等）
    for (const [key, val] of Object.entries(branch)) {
      if (val === undefined || ALLOF_HANDLED_KEYS.has(key) || DECORATIVE_KEYWORDS.has(key)) continue
      if (key === '$defs' || key === 'definitions' || key === '$ref') continue
      if (!Object.hasOwn(merged, key)) {
        merged[key] = val
      }
    }
  }

  if (hasProps) {
    merged.type = merged.type ?? 'object'
    merged.properties = mergedProps
  }
  if (hasPatternProps) {
    merged.patternProperties = mergedPatternProps
  }
  if (hasDepSchemas) {
    merged.dependentSchemas = mergedDepSchemas
  }
  if (mergedRequired.size > 0) {
    merged.required = [...mergedRequired]
  }
  if (descriptions.length > 0) {
    merged.description = descriptions.join(' ')
  }
  return merged
}

function expandNode(
  raw: unknown,
  ctx: ExpandContext,
  depth: number,
  visiting: ReadonlySet<string>,
): unknown {
  if (raw === true) return { description: 'Accepts any JSON value.' }
  if (raw === false) return { description: 'No value is allowed.' }
  if (!isRecord(raw)) return raw
  if (depth >= MAX_DEPTH) {
    return { ...(typeof raw.type === 'string' ? { type: raw.type } : {}), description: 'Schema depth limit reached.' }
  }

  // 解析本地 $ref（含根自引用 "#"；无法解析时绝不在输出中残留悬空 $ref）
  if (typeof raw.$ref === 'string') {
    const ref = raw.$ref
    if (ref === '#' || ref.startsWith('#/')) {
      if (visiting.has(ref) || ctx.inlinedNodes >= MAX_INLINED_NODES) {
        const fallback: JsonRecord = {}
        if (typeof raw.description === 'string' && raw.description.trim()) {
          fallback.description = raw.description.trim()
        } else if (ref !== '#') {
          fallback.description = 'Recursive schema; follow the tool argument contract.'
        }
        return fallback
      }
      const target = resolveLocalPointer(ctx.root, ref)
      if (typeof target === 'boolean') {
        const boolExpanded = expandNode(target, ctx, depth + 1, visiting) as JsonRecord
        const sibling: JsonRecord = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k === '$ref') continue
          sibling[k] = v
        }
        if (Object.keys(sibling).length === 0) return boolExpanded
        const expandedSibling = expandNode(sibling, ctx, depth + 1, visiting)
        return isRecord(expandedSibling) ? { ...boolExpanded, ...expandedSibling } : boolExpanded
      }
      if (isRecord(target)) {
        ctx.inlinedNodes += 1
        const nextVisiting = new Set(visiting)
        nextVisiting.add(ref)
        const sibling: JsonRecord = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k === '$ref') continue
          sibling[k] = v
        }
        const combined = Object.keys(sibling).length > 0 ? { ...target, ...sibling } : target
        return expandNode(combined, ctx, depth + 1, nextVisiting)
      }
    }
  }

  const out: JsonRecord = {}
  for (const [key, value] of Object.entries(raw)) {
    if (DECORATIVE_KEYWORDS.has(key)) continue
    if (key === '$defs' || key === 'definitions' || key === '$ref') continue
    if (key === 'properties' && isRecord(value)) {
      const props: JsonRecord = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = expandNode(propSchema, ctx, depth + 1, visiting)
      }
      out.properties = props
      continue
    }
    if (key === 'patternProperties' && isRecord(value)) {
      const cleanedMap: JsonRecord = {}
      const droppedHints: string[] = []
      for (const [pat, sub] of Object.entries(value)) {
        const expandedSub = expandNode(sub, ctx, depth + 1, visiting)
        const re2 = sanitizeRe2Pattern(pat)
        if (re2 !== undefined) {
          cleanedMap[re2] = expandedSub
        } else {
          droppedHints.push(`/${pat}/: ${summarizeVariant(expandedSub)}`)
        }
      }
      if (Object.keys(cleanedMap).length > 0) {
        out.patternProperties = cleanedMap
      }
      if (droppedHints.length > 0) {
        appendHint(out, `patternProperties: ${clipText(droppedHints.join('; '), 240)}`)
      }
      continue
    }
    if (key === 'dependentSchemas' && isRecord(value)) {
      const map: JsonRecord = {}
      for (const [depKey, sub] of Object.entries(value)) {
        map[depKey] = expandNode(sub, ctx, depth + 1, visiting)
      }
      out.dependentSchemas = map
      continue
    }
    if (key === 'items') {
      if (Array.isArray(value)) {
        out.items = value.map((item) => expandNode(item, ctx, depth + 1, visiting))
      } else if (typeof value === 'boolean') {
        out.items = value
      } else {
        out.items = expandNode(value, ctx, depth + 1, visiting)
      }
      continue
    }
    if (key === 'additionalProperties' || key === 'unevaluatedProperties' || key === 'unevaluatedItems') {
      out[key] = typeof value === 'boolean' ? value : expandNode(value, ctx, depth + 1, visiting)
      continue
    }
    if (key === 'allOf' || key === 'anyOf' || key === 'oneOf' || key === 'prefixItems') {
      if (Array.isArray(value)) {
        out[key] = value.map((item) => expandNode(item, ctx, depth + 1, visiting))
      }
      continue
    }
    if (key === 'pattern' && typeof value === 'string') {
      const re2 = sanitizeRe2Pattern(value)
      if (re2 !== undefined) {
        out.pattern = re2
      } else {
        appendHint(out, `pattern: ${clipText(value, 160)}`)
      }
      continue
    }
    out[key] = value
  }

  // const -> enum（CloudCode 支持 enum 但会忽略 const）
  if (Object.hasOwn(out, 'const')) {
    const constVal = out.const
    delete out.const
    if (constVal === null) {
      out.type = 'null'
      appendHint(out, 'Must be null.')
    } else if (typeof constVal === 'string') {
      out.type = out.type ?? 'string'
      out.enum = [constVal]
    } else if (typeof constVal === 'number' || typeof constVal === 'boolean') {
      out.type = out.type ?? typeof constVal
      out.enum = [constVal]
    } else {
      appendHint(out, `Must be ${clipText(JSON.stringify(constVal), 120)}`)
    }
  }

  // allOf 展平合并
  if (Array.isArray(out.allOf)) {
    const branches = out.allOf.filter(isRecord)
    delete out.allOf
    if (branches.length > 0) {
      const baseWithoutAllOf: JsonRecord = { ...out }
      const merged = mergeAllOfBranches([baseWithoutAllOf, ...branches])
      for (const k of Object.keys(out)) delete out[k]
      Object.assign(out, merged)
    }
  }

  // anyOf / oneOf 归一化
  for (const comboKey of ['oneOf', 'anyOf'] as const) {
    const branches = out[comboKey]
    if (!Array.isArray(branches) || branches.length === 0) continue
    const recordBranches = branches.filter(isRecord)
    const nullCount = recordBranches.filter(isNullSchema).length
    const nonNull = recordBranches.filter((b) => !isNullSchema(b))

    // 可空单分支：[T, null] -> type: [T, "null"]
    if (nullCount > 0 && nonNull.length === 1) {
      const sole = nonNull[0]!
      const ownDesc = typeof out.description === 'string' ? out.description : undefined
      delete out[comboKey]
      const merged: JsonRecord = { ...sole, ...out }
      if (typeof sole.type === 'string') {
        merged.type = sole.type === 'null' ? 'null' : [sole.type, 'null']
      } else if (Array.isArray(sole.type)) {
        const list = sole.type.filter((t): t is string => typeof t === 'string')
        merged.type = list.includes('null') ? list : [...list, 'null']
      }
      if (Array.isArray(merged.enum) && !merged.enum.includes(null)) {
        merged.enum = [...merged.enum, null]
      }
      if (ownDesc) merged.description = ownDesc
      for (const k of Object.keys(out)) delete out[k]
      Object.assign(out, merged)
      continue
    }

    // 多变体联合：生成契约摘要提示（供预算水位 11x 权重保护），并将 oneOf 转为 CloudCode 更易接受的 anyOf
    if (recordBranches.length > 1) {
      const summaries = recordBranches
        .slice(0, 6)
        .map((b) => clipText(summarizeVariant(b), MAX_VARIANT_SUMMARY_CHARS))
      const suffix = recordBranches.length > 6 ? ` (+${recordBranches.length - 6} more)` : ''
      const label = comboKey === 'oneOf' ? 'Variants' : 'Accepts anyOf'
      appendHint(out, clipText(`${label}: ${summaries.join(' | ')}${suffix}`, MAX_VARIANT_HINT_CHARS))
      if (comboKey === 'oneOf') {
        delete out.oneOf
        if (!out.anyOf) out.anyOf = recordBranches
      }
    }
  }

  return out
}

/* ── 3. 数组 items 补齐 ────────────────────────────────────────────── */

const PERMISSIVE_LEAF_TYPES = ['string', 'number', 'boolean', 'object', 'null'] as const

function permissiveItemsSchema(): JsonRecord {
  return {
    anyOf: PERMISSIVE_LEAF_TYPES.map((type) => ({ type })),
  }
}

function nodeDeclaresArray(node: JsonRecord): boolean {
  if (node.type === 'array') return true
  if (Array.isArray(node.type)) return node.type.includes('array')
  return false
}

function isTypelessItems(items: unknown): boolean {
  if (items === undefined || items === null || items === true) return true
  if (items === false || Array.isArray(items) || !isRecord(items)) return false
  if (typeof items.$ref === 'string' && items.$ref.length > 0) return false
  if (typeof items.type === 'string' && items.type.length > 0) return false
  if (Array.isArray(items.type) && items.type.length > 0) return false
  return !items.anyOf && !items.oneOf && !items.allOf
}

function ensureArrayItemsWalk(node: unknown): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) ensureArrayItemsWalk(item)
    return
  }
  const rec = node as JsonRecord
  for (const key of ['additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'items'] as const) {
    ensureArrayItemsWalk(rec[key])
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const) {
    if (Array.isArray(rec[key])) {
      for (const item of rec[key]) ensureArrayItemsWalk(item)
    }
  }
  for (const key of ['properties', 'patternProperties', 'dependentSchemas'] as const) {
    if (isRecord(rec[key])) {
      for (const child of Object.values(rec[key])) ensureArrayItemsWalk(child)
    }
  }

  if (!nodeDeclaresArray(rec)) return

  // JSON Schema 2020-12 元组 prefixItems -> 折叠为 items 联合，避免 CloudCode 报 items missing
  if (Array.isArray(rec.prefixItems) && isTypelessItems(rec.items)) {
    const tupleParts = rec.prefixItems.filter(isRecord)
    delete rec.prefixItems
    if (tupleParts.length > 0) {
      const unique: JsonRecord[] = []
      const seen = new Set<string>()
      for (const part of tupleParts) {
        const sig = JSON.stringify(part)
        if (!seen.has(sig)) {
          seen.add(sig)
          unique.push(part)
        }
      }
      rec.items = unique.length === 1 ? unique[0] : { anyOf: unique }
      appendHint(rec, 'tuple items converted to list')
      return
    }
  }

  // 旧式 tuple items: [...] -> 折叠为 items 联合
  if (Array.isArray(rec.items)) {
    const tupleParts = rec.items.filter(isRecord)
    if (tupleParts.length > 0) {
      const unique: JsonRecord[] = []
      const seen = new Set<string>()
      for (const part of tupleParts) {
        const sig = JSON.stringify(part)
        if (!seen.has(sig)) {
          seen.add(sig)
          unique.push(part)
        }
      }
      rec.items = unique.length === 1 ? unique[0] : { anyOf: unique }
      appendHint(rec, 'tuple items converted to list')
    } else {
      rec.items = permissiveItemsSchema()
    }
    return
  }

  if (!isTypelessItems(rec.items)) return

  const existing = isRecord(rec.items) ? { ...rec.items } : {}
  if (isRecord(existing.properties) || existing.additionalProperties !== undefined) {
    rec.items = { ...existing, type: 'object' }
    return
  }
  if (Array.isArray(existing.enum) && existing.enum.length > 0) {
    const types = [...new Set(existing.enum.map((v) => (v === null ? 'null' : typeof v)))]
    if (types.length === 1 && (types[0] === 'string' || types[0] === 'number' || types[0] === 'boolean')) {
      rec.items = { ...existing, type: types[0] }
      return
    }
  }
  rec.items = { ...existing, ...permissiveItemsSchema() }
}

export function sanitizeToolParameters(parameters: ToolSchema['parameters']): ToolSchema['parameters'] {
  if (!isRecord(parameters)) return parameters
  const ctx: ExpandContext = { root: parameters, inlinedNodes: 0 }
  const expanded = expandNode(parameters, ctx, 0, new Set(['#']))
  if (!isRecord(expanded)) return parameters
  ensureArrayItemsWalk(expanded)
  return expanded as ToolSchema['parameters']
}

export function sanitizeToolSchema(tool: ToolSchema): ToolSchema {
  return {
    ...(tool.deferLoading ? { deferLoading: true as const } : {}),
    name: tool.name,
    description: tool.description,
    parameters: sanitizeToolParameters(tool.parameters),
  }
}
