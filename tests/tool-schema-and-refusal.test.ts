/**
 * Schema 兼容性清洗（RE2 / 数组 items / $ref / allOf / oneOf / const / 装饰键）、
 * 二分水位契约保护与账号拒绝分类的单元测试。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { sanitizeRe2Pattern, sanitizeToolParameters, sanitizeToolSchema } from '../src/session/tool-schema.js'
import {
  BRIDGE_ROUTER_TOOL_NAME,
  MCP_TOOL_MAX_SHORT_NAME_LEN,
  MIN_TEXT_BYTES,
  agyTokens,
  cutUtf8Text,
  planExposedTools,
  requiresRouterForNameSafety,
} from '../src/session/tool-args.js'
import {
  classifyAgyAccountRefusal,
  cleanAgyConversationIds,
  extractVerificationUrl,
  fetchAgyCredits,
  fetchAgyUsage,
  maintainAgyConversations,
  parseAgyConversationsList,
} from '../src/runtime/agy-cli.js'
import { extractAutoReviewMeta, matchOffloadedMediaRead } from '../src/session/permission.js'
import { OFFLOADED_MEDIA_HINT_TEXT, buildToolResultContent } from '../src/session/transcript.js'
import { PromptTurn, describeUpstreamErrorNotice, isModelNotFoundErrorText } from '../src/session/turn-runner.js'

describe('tool-schema compatibility sanitizer', () => {
  it('rewrites JS Unicode escapes and named groups to RE2, and drops non-RE2 lookarounds/backrefs', () => {
    expect(sanitizeRe2Pattern('^[\\u4e00-\\u9fa5_a-z]+$')).toBe('^[\\x{4E00}-\\x{9FA5}_a-z]+$')
    expect(sanitizeRe2Pattern('^\\u{1F600}+$')).toBe('^\\x{1F600}+$')
    expect(sanitizeRe2Pattern('^\\uD83D\\uDE00$')).toBe('^\\x{1F600}$')
    expect(sanitizeRe2Pattern('^(?<year>\\d{4})-(?<month>\\d{2})$')).toBe('^(?P<year>\\d{4})-(?P<month>\\d{2})$')

    // Go RE2 不支持 lookahead / lookbehind / 反向引用 / \A / \z
    expect(sanitizeRe2Pattern('^(?=.*[A-Z])(?=.*\\d).{8,}$')).toBeUndefined()
    expect(sanitizeRe2Pattern('(?<=foo)bar')).toBeUndefined()
    expect(sanitizeRe2Pattern('^([a-z]+)-\\1$')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\Afoo\\z')).toBeUndefined()
  })

  it('strips decorative keywords without deleting parameters literally named title or examples', () => {
    const cleaned = sanitizeToolParameters({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'CreateNoteInput',
      type: 'object',
      examples: [{ title: 'hi' }],
      properties: {
        title: {
          type: 'string',
          title: 'Note Title Field',
          description: 'The title of the note.',
          examples: ['Meeting notes'],
        },
        examples: {
          type: 'array',
          description: 'Untyped array parameter literally named examples.',
        },
      },
      required: ['title'],
    } as ToolSchema['parameters']) as Record<string, unknown>

    expect(cleaned.$schema).toBeUndefined()
    expect(cleaned.title).toBeUndefined()
    expect(cleaned.examples).toBeUndefined()

    const props = cleaned.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(props)).toEqual(['title', 'examples'])
    expect(props.title?.type).toBe('string')
    expect(props.title?.title).toBeUndefined()
    expect(props.title?.examples).toBeUndefined()
    // 缺 items 的数组应自动补齐兼容 items
    expect(props.examples?.type).toBe('array')
    expect(props.examples?.items).toEqual({
      anyOf: [
        { type: 'string' },
        { type: 'number' },
        { type: 'boolean' },
        { type: 'object' },
        { type: 'null' },
      ],
    })
  })

  it('expands local $ref, allOf, const, nullable anyOf, oneOf variants, prefixItems, and RE2 patterns', () => {
    const raw: ToolSchema = {
      name: 'complex_mcp_tool',
      description: 'Tool with complex JSON Schema 2020-12 constructs.',
      parameters: {
        type: 'object',
        $defs: {
          BaseItem: {
            type: 'object',
            properties: {
              id: { type: 'string', pattern: '^[\\u0041-\\u005A]+$' },
              secret: { type: 'string', pattern: '^(?=.*\\d)[a-z\\d]{6,}$' },
            },
            required: ['id'],
          },
          RecursiveNode: {
            type: 'object',
            properties: {
              next: { $ref: '#/$defs/RecursiveNode' },
            },
          },
        },
        properties: {
          item: {
            allOf: [
              { $ref: '#/$defs/BaseItem' },
              {
                type: 'object',
                properties: {
                  kind: { const: 'task' },
                },
                required: ['kind'],
              },
            ],
          },
          nullableTag: {
            anyOf: [{ type: 'string' }, { type: 'null' }],
          },
          action: {
            oneOf: [
              { type: 'object', properties: { op: { const: 'open' }, url: { type: 'string' } }, required: ['op', 'url'] },
              { type: 'object', properties: { op: { const: 'close' } }, required: ['op'] },
            ],
          },
          coords: {
            type: 'array',
            prefixItems: [{ type: 'number' }, { type: 'number' }],
          },
          tree: { $ref: '#/$defs/RecursiveNode' },
        },
        required: ['item'],
      },
    }

    const sanitized = sanitizeToolSchema(raw)
    const params = sanitized.parameters as Record<string, unknown>
    expect(params.$defs).toBeUndefined()

    const props = params.properties as Record<string, Record<string, unknown>>
    const itemProps = props.item?.properties as Record<string, Record<string, unknown>>
    expect(itemProps.id?.pattern).toBe('^[\\x{41}-\\x{5A}]+$')
    // Lookahead pattern 被移除并降级到 description
    expect(itemProps.secret?.pattern).toBeUndefined()
    expect(String(itemProps.secret?.description)).toContain('pattern: ^(?=.*\\d)[a-z\\d]{6,}$')
    // const -> enum
    expect(itemProps.kind?.const).toBeUndefined()
    expect(itemProps.kind?.enum).toEqual(['task'])
    expect(props.item?.required).toEqual(['id', 'kind'])

    // nullable anyOf -> type: ['string', 'null']
    expect(props.nullableTag?.type).toEqual(['string', 'null'])
    expect(props.nullableTag?.anyOf).toBeUndefined()

    // oneOf -> anyOf + Variants: 契约提示
    expect(props.action?.oneOf).toBeUndefined()
    expect(Array.isArray(props.action?.anyOf)).toBe(true)
    expect(String(props.action?.description)).toContain('Variants:')

    // prefixItems -> items
    expect(props.coords?.prefixItems).toBeUndefined()
    expect(props.coords?.items).toEqual({ type: 'number' })

    // 递归 $ref 安全截断不死循环
    expect(props.tree?.type).toBe('object')
  })
})

describe('water-filling budget planner & contract protection', () => {
  it('computes agyTokens as ceil(utf8Bytes / 3) and drops sub-MIN_TEXT fragments', () => {
    expect(agyTokens('abc')).toBe(1)
    expect(agyTokens('abcd')).toBe(2)
    expect(agyTokens('中')).toBe(1) // 3 UTF-8 bytes = 1 token
    expect(agyTokens('中文')).toBe(2) // 6 UTF-8 bytes = 2 tokens

    // 末尾 Examples 块先剥离，不产生冗余省略号
    expect(cutUtf8Text('Run a shell command. Examples: bash("ls"), bash("pwd")', 30)).toBe('Run a shell command.')
    // 截断后低于 MIN_TEXT_BYTES 直接丢弃碎片
    expect(cutUtf8Text('A very long description that cannot fit in 16 bytes', MIN_TEXT_BYTES - 8)).toBeUndefined()
    // 原文本身短于上限时完整保留
    expect(cutUtf8Text('Task id.', 12)).toBe('Task id.')
  })

  it('protects bare-object contract descriptions with 11x weight under tight water-filling budgets', () => {
    const contractText = 'JSON spec object with keys: { mode: "fast"|"deep", filters: string[], limit: number }. Must include mode.'
    const tools: ToolSchema[] = [
      {
        name: 'workflow',
        description: 'Run a multi-stage workflow with structured metadata and custom arguments.',
        parameters: {
          type: 'object',
          properties: {
            contract: {
              type: 'object',
              description: contractText,
            },
            verboseNote: {
              type: 'string',
              description: 'Optional human-readable note. '.repeat(20),
            },
          },
          required: ['contract'],
        },
      },
      ...Array.from({ length: 30 }, (_, i) => ({
        name: `helper_${i}`,
        description: `Helper tool ${i} description. `.repeat(10),
        parameters: {
          type: 'object',
          properties: {
            input: { type: 'string', description: `Detailed input parameter explanation ${i}. `.repeat(12) },
          },
          required: ['input'],
        },
      })),
    ]

    const plan = planExposedTools(tools, { maxBytes: 18_000, hardBudgetBytes: 22_000, allowOverflowRouter: false })
    expect(plan.estimatedAgyBytes).toBeLessThanOrEqual(18_000)
    expect(plan.estimatedAgyTokens).toBeLessThanOrEqual(Math.floor(18_000 / 3))

    const workflow = plan.exposed.find((t) => t.name === 'workflow')!
    const wfProps = (workflow.parameters as { properties: Record<string, { description?: string }> }).properties
    // 契约型裸 object 参数 description 应被完整保住，而普通冗长属性被削峰或裁剪
    expect(wfProps.contract?.description).toBe(contractText)
    expect((wfProps.verboseNote?.description ?? '').length).toBeLessThan(contractText.length)
  })
})

describe('agy verification URL unescaping & refusal classification', () => {
  const validUrl = 'https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini&flowName=GlifWebSignIn'

  it('unescapes \\u0026 and &amp; before whitelist validation and rejects non-whitelisted URLs', () => {
    const jsonEscaped = `VALIDATION_REQUIRED: please verify your account: https://accounts.google.com/v3/signin/continue?hl=en\\u0026continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini\\u0026flow=1`
    const extracted = extractVerificationUrl(jsonEscaped)
    expect(extracted).toContain('continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini')
    expect(extracted).toContain('hl=en&continue=')

    const htmlEscaped = `Please verify your account in your browser to continue: https://accounts.google.com/v3/signin/continue?hl=en&amp;continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini`
    expect(extractVerificationUrl(htmlEscaped)).toContain('hl=en&continue=')

    const evilUrl = `VALIDATION_REQUIRED: https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fevil.example.com%2Fphish`
    expect(extractVerificationUrl(evilUrl)).toBeUndefined()
  })

  it('classifies verification-required (with/without link), license 403 #3501, and disabled accounts', async () => {
    expect(classifyAgyAccountRefusal(`Please verify your account in your browser to continue:\n${validUrl}`)).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
      verificationUrl: validUrl,
    })

    expect(classifyAgyAccountRefusal('Verification required. Please complete verification in your browser to continue.')).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
    })

    expect(classifyAgyAccountRefusal('⚠ Verification Required')).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
    })

    expect(classifyAgyAccountRefusal('Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product (#3501).')).toMatchObject({
      kind: 'license-refused',
      code: 'request-failed',
    })

    expect(classifyAgyAccountRefusal('Your account has been disabled for a violation of Terms of Service.')).toMatchObject({
      kind: 'account-disabled',
      code: 'request-failed',
    })

    const usageRes = await fetchAgyUsage(async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product (#3501).',
    }), '/usr/bin/agy')
    expect(usageRes.status).toBe('error')
    expect(usageRes.error?.message).toContain('403 #3501')
  })

  it('detects bare Verification Required and agent executor error banners in turn-runner when no tool call happened in the current step', () => {
    expect(describeUpstreamErrorNotice('⚠ Verification Required', false)).toContain('Verification Required')
    expect(describeUpstreamErrorNotice('⚠ Verification Required', true)).toBeUndefined()

    const modelErr = '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n'
    expect(describeUpstreamErrorNotice(modelErr, false)).toContain('MODEL_PLACEHOLDER_M532')
    expect(describeUpstreamErrorNotice(modelErr, false)).toContain('模型目录缓存')
    expect(describeUpstreamErrorNotice(modelErr, true)).toBeUndefined()
    expect(isModelNotFoundErrorText(modelErr)).toBe(true)
    expect(isModelNotFoundErrorText('ACP 请求被拒绝 (session/set_config_option): Unknown model ID: gemini-4-neon')).toBe(true)

    expect(describeUpstreamErrorNotice('⚠ agent executor error: context deadline exceeded', false)).toContain('context deadline exceeded')
    // 含多行正常回复时不得误杀
    expect(describeUpstreamErrorNotice('⚠ agent executor error: foo\n这是正文解释', false)).toBeUndefined()
  })

  it('Issue #13: enforces four-layer whitelist for native read_file on offloaded media and appends read hint for image tool results', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-offload-perm-'))
    try {
      const sid = 'sess-img-1234'
      const brainRoot = join(tmp, '.gemini', 'antigravity-cli', 'brain')
      const stepDir = join(brainRoot, sid, '.system_generated', 'steps', '7')
      mkdirSync(stepDir, { recursive: true })
      const validImg = join(stepDir, 'media_0.png')
      writeFileSync(validImg, Buffer.from([137, 80, 78, 71]))
      const secretFile = join(tmp, 'secret.png')
      writeFileSync(secretFile, Buffer.from('top-secret'))
      const symlinkImg = join(stepDir, 'media_1.png')
      symlinkSync(secretFile, symlinkImg)

      const makeReq = (name: string, path: string, kind: 'read' | 'edit' = 'read') => ({
        sessionId: sid,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
        ],
        toolCall: {
          toolCallId: `tc-${Math.random()}`,
          name,
          kind,
          title: `File ${path}`,
          locations: [{ path }],
          rawInput: { Path: path },
        },
      })

      // 1. 未回传过图片前一律拒绝
      expect(matchOffloadedMediaRead(makeReq('read_file', validImg), {
        sessionId: sid,
        hasDeliveredImage: false,
        allowedBrainRoots: [brainRoot],
      })).toBeUndefined()

      // 2. 回传过图片后，本会话 steps/*/media_*.png 放行（含 file:// 前缀与 Windows 路径）
      expect(matchOffloadedMediaRead(makeReq('read_file', validImg), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBe(validImg)
      expect(matchOffloadedMediaRead(makeReq('read_file', `file://${validImg}`), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBe(validImg)
      expect(matchOffloadedMediaRead(
        makeReq('view_file', `file:///C:/Users/Alice/.gemini/antigravity-cli/brain/${sid}/.system_generated/steps/3/media_0.jpg`),
        {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: ['C:\\Users\\Alice\\.gemini\\antigravity-cli\\brain'],
        },
      )).toBeDefined()

      // 3. 安全边界：软链逃逸 / 路径穿越 / 跨会话 / 非图片 / 写工具全部拒绝
      expect(matchOffloadedMediaRead(makeReq('read_file', symlinkImg), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBeUndefined()
      expect(matchOffloadedMediaRead(makeReq('read_file', join(stepDir, '..', '..', '..', '..', '..', 'secret.png')), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBeUndefined()
      expect(matchOffloadedMediaRead(makeReq('read_file', join(brainRoot, 'other-sess', '.system_generated', 'steps', '1', 'media_0.png')), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBeUndefined()
      expect(matchOffloadedMediaRead(makeReq('read_file', join(stepDir, 'output.txt')), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBeUndefined()
      expect(matchOffloadedMediaRead(makeReq('write_file', validImg, 'edit'), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      })).toBeUndefined()

      // 4. PromptTurn 门控联动：未 deliver 图片时拒，deliver 图片后放行，其它路径仍拒
      const pending = new Set<string>(['call-img'])
      const approvedMedia: string[] = []
      const turn = new PromptTurn(sid, {
        link: { prompt: () => new Promise(() => undefined), cancel: async () => undefined } as never,
        bridge: {
          hasPending: (id: string) => pending.has(id),
          deliverResults: async () => { pending.clear() },
          exposedToolSchemas: () => [],
          exposedToolNames: () => [],
        } as never,
        bridgeOwner: 'owner-img',
        promptTimeoutMs: 60_000,
        parkSettleMs: 5,
        allowedBrainRoots: [brainRoot],
        onOffloadedMediaPermission: (p) => approvedMedia.push(p),
        onTerminate: () => undefined,
      })

      expect(turn.handleRequestPermission(makeReq('read_file', validImg))).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      await turn.deliverToolResults([{
        callId: 'call-img',
        text: 'image returned',
        content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
        isError: false,
      }])
      expect(turn.handleRequestPermission(makeReq('read_file', validImg))).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(approvedMedia).toEqual([validImg])
      expect(turn.handleRequestPermission(makeReq('read_file', secretFile))).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      turn.dispose()

      // 5. buildToolResultContent 仅在包含图像块时附带读图提示
      const pngBytes = new Uint8Array([137, 80, 78, 71])
      const ref = { attachmentId: 'att-1', mediaType: 'image/png' as const, bytes: pngBytes.byteLength, width: 1, height: 1 }
      const withImg = await buildToolResultContent(
        [{ type: 'image', attachment: ref } as never],
        {
          supported: true,
          readImage: async () => ({ ref, data: pngBytes }) as never,
        },
      )
      expect(withImg.some((b) => b.type === 'image')).toBe(true)
      expect(withImg.some((b) => b.type === 'text' && b.text === OFFLOADED_MEDIA_HINT_TEXT)).toBe(true)

      const textOnly = await buildToolResultContent([{ type: 'text', text: 'hello' }], { supported: true })
      expect(textOnly).toEqual([{ type: 'text', text: 'hello' }])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('fetchAgyUsage invokes `agy usage --json` directly without legacy fallback and classifies stdout sign-in errors', async () => {
    const calls: string[][] = []
    const okPayload = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ name: 'Weekly Limit', remaining_fraction: 0.5 }],
            },
          ],
        },
      },
    })

    // 1. 直接走 `agy usage --json`
    const ok = await fetchAgyUsage(async ({ argv }) => {
      calls.push([...argv])
      return { exitCode: 0, stdout: okPayload, stderr: '' }
    }, '/usr/local/bin/agy')
    expect(ok.status).toBe('ok')
    expect(calls).toEqual([['/usr/local/bin/agy', 'usage', '--json']])

    // 2. 不再静默回退旧版 `--print /usage`：命令失败时直接透出错误
    const errCalls: string[][] = []
    const failed = await fetchAgyUsage(async ({ argv }) => {
      errCalls.push([...argv])
      return { exitCode: 2, stdout: '', stderr: 'unknown command "usage" for "agy"' }
    }, '/usr/local/bin/agy')
    expect(failed.status).toBe('error')
    expect(failed.error?.code).toBe('request-failed')
    expect(errCalls).toEqual([['/usr/local/bin/agy', 'usage', '--json']])

    // 3. `agy usage --json` 未登录在 stdout 打印 `Please sign in to view account usage.` 时准确判为 token-missing
    const unauthCalls: string[][] = []
    const unauth = await fetchAgyUsage(async ({ argv }) => {
      unauthCalls.push([...argv])
      return {
        exitCode: 1,
        stdout: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
        stderr: '',
      }
    }, '/usr/local/bin/agy')
    expect(unauth.status).toBe('error')
    expect(unauth.error?.code).toBe('token-missing')
    expect(unauthCalls).toHaveLength(1)
  })

  it('force-routes MCP tools exceeding 64-char full name limit or invalid chars to dsh_call_tool even under tiny budgets', () => {
    const longName = 'mcp__jadx__get_main_application_classes_names' // 45 chars > 41
    const illegalName = 'bad tool/name'
    expect(longName.length).toBeGreaterThan(MCP_TOOL_MAX_SHORT_NAME_LEN)
    expect(requiresRouterForNameSafety(longName)).toBe(true)
    expect(requiresRouterForNameSafety(illegalName)).toBe(true)
    expect(requiresRouterForNameSafety('bash')).toBe(false)

    const tools: ToolSchema[] = [
      { name: 'bash', description: 'run bash', parameters: { type: 'object', properties: {} } },
      { name: longName, description: 'jadx long tool', parameters: { type: 'object', properties: {} } },
      { name: illegalName, description: 'weird tool', parameters: { type: 'object', properties: {} } },
    ]
    const plan = planExposedTools(tools)
    expect(plan.routedNames).toEqual([longName, illegalName])
    expect(plan.exposed.map((t) => t.name)).toEqual(['bash', BRIDGE_ROUTER_TOOL_NAME])
  })

  it('parses agy conversations list, validates clean IDs, runs compact/clean-old, and auto-cleans /credits ephemeral conversation', async () => {
    expect(parseAgyConversationsList('No saved conversations found.\n')).toEqual({ count: 0, totalSize: '0 B' })
    expect(parseAgyConversationsList('Saved conversations: 1107 (total 1.06 GB)\nBackups: 12.5 MB\n')).toEqual({
      count: 1107,
      totalSize: '1.06 GB',
      backupsSize: '12.5 MB',
    })

    // 拒绝非法/选项注入 ID，仅执行白名单 ID
    const cleanCalls: string[][] = []
    expect(await cleanAgyConversationIds(async ({ argv }) => {
      cleanCalls.push([...argv])
      return { exitCode: 0, stdout: '', stderr: '' }
    }, '/usr/local/bin/agy', ['--all', 'bad id', 'da8701b1-d2ab-44e4-b26b-847f6d31a411'])).toBe(true)
    expect(cleanCalls).toEqual([['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'da8701b1-d2ab-44e4-b26b-847f6d31a411']])

    // maintainAgyConversations compact 会压缩并清理预压缩备份后刷新统计
    const maintCalls: string[][] = []
    const maint = await maintainAgyConversations(async ({ argv }) => {
      maintCalls.push([...argv])
      if (argv[2] === 'list') return { exitCode: 0, stdout: 'Saved conversations: 10 (total 20.0 MB)\n', stderr: '' }
      return { exitCode: 0, stdout: 'Compacted 3 conversation(s)\n', stderr: '' }
    }, '/usr/local/bin/agy', 'compact')
    expect(maint.summary).toEqual({ count: 10, totalSize: '20.0 MB' })
    expect(maintCalls).toEqual([
      ['/usr/local/bin/agy', 'conversations', 'compact', '--yes'],
      ['/usr/local/bin/agy', 'conversations', 'compact', '--delete-backups', '--yes'],
      ['/usr/local/bin/agy', 'conversations', 'list', '--limit', '1'],
    ])

    // fetchAgyCredits 成功后自动异步清理 conversation_id，且能识别 finished_reason
    const creditCalls: string[][] = []
    const okCredits = await fetchAgyCredits(async ({ argv }) => {
      creditCalls.push([...argv])
      if (argv[1] === 'conversations') return { exitCode: 0, stdout: '', stderr: '' }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: 'cred-ephemeral-001',
          status: 'SUCCESS',
          command: { name: 'credits', data: { remaining_credits: 250, plan_name: 'Pro' } },
        }),
        stderr: '',
      }
    }, '/usr/local/bin/agy')
    expect(okCredits.status).toBe('ok')
    expect(okCredits.remainingCredits).toBe(250)
    await new Promise((r) => setTimeout(r, 10))
    expect(creditCalls).toContainEqual(['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'cred-ephemeral-001'])

    const timeoutCredits = await fetchAgyCredits(async () => ({
      exitCode: 3,
      stdout: JSON.stringify({ status: 'ERROR', finished_reason: 'print_timeout', error: 'timed out' }),
      stderr: '',
    }), '/usr/local/bin/agy')
    expect(timeoutCredits.status).toBe('error')
    expect(timeoutCredits.error?.message).toContain('print_timeout')
  })

  it('extracts autoReview metadata and recognizes Vertex 404 & HTTP 403 account/billing notices', () => {
    expect(extractAutoReviewMeta({
      antigravity: { autoReview: { decision: 'auto_approved', trigger: 'workspace_read', escalated: false } },
    })).toEqual({ decision: 'auto_approved', trigger: 'workspace_read', escalated: false })

    expect(
      describeUpstreamErrorNotice('The requested model was not found, or your project does not have access to it.', false),
    ).toContain('模型不可用')
    expect(
      describeUpstreamErrorNotice('⚠ Your account has been suspended due to billing action. Appeal at https://example.com', false),
    ).toContain('HTTP 403')
  })
})
