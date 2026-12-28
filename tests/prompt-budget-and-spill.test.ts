import { mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildDeltaPrompt,
  buildFullPrompt,
  createTempPromptSpillWriter,
  type DeltaPromptBudgetReport,
  detectPromptReadToolHint,
  type FullPromptBudgetReport,
  sweepExpiredPromptSpills,
} from '../src/session/transcript.js'

const createdDirs: string[] = []

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempSpillDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agy-prompt-spill-test-'))
  createdDirs.push(dir)
  return dir
}

function textBytes(blocks: Awaited<ReturnType<typeof buildFullPrompt>>): number {
  return blocks.reduce((sum, block) => sum + (block.type === 'text' ? Buffer.byteLength(block.text, 'utf8') : 0), 0)
}

function joinedText(blocks: Awaited<ReturnType<typeof buildFullPrompt>>): string {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function makeTool(name: string): ToolSchema {
  return { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } }
}

describe('prompt budget: MCP on-demand compaction, TS minify, and overflow temp-file spill', () => {
  it('detects read tool hint with priority read > run_code > none', () => {
    expect(detectPromptReadToolHint([makeTool('bash'), makeTool('read'), makeTool('run_code')])).toBe('read')
    expect(detectPromptReadToolHint([makeTool('run_code')])).toBe('run_code')
    expect(detectPromptReadToolHint([makeTool('web_search')])).toBe('none')
  })

  it('progressively compacts MCP on-demand tool catalogs (summary -> strip) while preserving exact tool names and loader guidance', async () => {
    const catalogLines = Array.from({ length: 80 }, (_, idx) => {
      const name = `doc.action_${idx}`
      const desc = `这是腾讯文档第 ${idx} 号中文工具的非常详细说明文本，用来验证按字节和字符截断不会破坏多字节字符与代理对🚀，以及冗余英文提示 if both tencent-docs and tencent-saas-docs are connected`
      return `- ${name}: ${desc}`
    }).join('\n')

    const sysMsg = {
      role: 'system',
      content: [
        {
          type: 'text',
          text: [
            '### On-demand tools from MCP server tencent-docs',
            'These tools are not in your tool list. Before calling one, load it with mcp__tencent-docs__load_tools.',
            catalogLines,
          ].join('\n\n'),
        },
      ],
    } as unknown as RequestMessage
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: '帮我查一份腾讯文档' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    const raw = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: Number.POSITIVE_INFINITY,
    })
    const rawBytes = textBytes(raw)

    // 1. summary 档：收紧每条中文描述并保持工具名完整
    let summaryReport: FullPromptBudgetReport | undefined
    const summarized = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: Math.floor(rawBytes * 0.6),
      onBudget: (r) => {
        summaryReport = r
      },
    })
    const summaryBytes = textBytes(summarized)
    const summaryText = joinedText(summarized)
    expect(summaryReport?.compactedSystemMode).toBe('summary')
    expect(summaryBytes).toBeLessThan(rawBytes)
    expect(summaryText).toContain('mcp__tencent-docs__load_tools')
    expect(summaryText).toContain('- doc.action_0:')
    expect(summaryText).toContain('- doc.action_79:')
    expect(summaryText).not.toContain('tencent-saas-docs')
    expect(summaryText).toContain('帮我查一份腾讯文档')

    // 2. strip 档：折叠为紧凑工具名清单，大幅缩减字节且全部工具名精确保留
    let stripReport: FullPromptBudgetReport | undefined
    const stripped = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: summaryBytes - 1,
      onBudget: (r) => {
        stripReport = r
      },
    })
    const stripText = joinedText(stripped)
    expect(stripReport?.compactedSystemMode).toBe('strip')
    expect(textBytes(stripped)).toBeLessThan(summaryBytes)
    expect(stripText).toContain('mcp__tencent-docs__load_tools')
    expect(stripText).toContain('doc.action_0')
    expect(stripText).toContain('doc.action_79')
    expect(stripText).not.toContain('非常详细说明文本')
    expect(stripText).toContain('帮我查一份腾讯文档')
  })

  it('escalates PTC SDK compaction to minify when strip still exceeds budget without altering string literals', async () => {
    const ptcTools = Array.from({ length: 12 }, (_, idx) =>
      [
        `Available \`run_code\` tool \`demo_tool_${idx}\`:`,
        '',
        `Verbose description for tool ${idx}.`,
        '```ts',
        `tools.demo_tool_${idx}: (args: {`,
        '  /** JSDoc comment that should be removed */',
        `  label: "keep: spaced; literal, value { inside }";`,
        '  nested: {',
        '    alpha: string;',
        '    beta: number;',
        '    gamma: boolean;',
        '  };',
        '}) => Promise<{',
        '  status: "ok: done";',
        '  items: {',
        '    id: string;',
        '    value: string;',
        '  }[];',
        '}>',
        '```',
      ].join('\n'),
    ).join('\n\n')
    const sysMsg = {
      role: 'system',
      content: [{ type: 'text', text: ptcTools }],
    } as unknown as RequestMessage
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: 'run demo tool' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    // 先测 strip 档字节数
    let stripReport: FullPromptBudgetReport | undefined
    const raw = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: Number.POSITIVE_INFINITY,
    })
    const stripped = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: textBytes(raw) - 800,
      onBudget: (r) => {
        stripReport = r
      },
    })
    // 进一步收紧预算至 stripBytes - 1，触发 minify 档
    let minifyReport: FullPromptBudgetReport | undefined
    const minified = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: textBytes(stripped) - 1,
      onBudget: (r) => {
        minifyReport = r
      },
    })
    const minText = joinedText(minified)
    expect(stripReport?.compactedSystemMode).toBe('strip')
    expect(minifyReport?.compactedSystemMode).toBe('minify')
    expect(textBytes(minified)).toBeLessThan(textBytes(stripped))
    // 字符串字面量内部的空格与标点必须一字不差保留
    expect(minText).toContain('"keep: spaced; literal, value { inside }"')
    expect(minText).toContain('"ok: done"')
    expect(minText).toContain('run demo tool')
  })

  it('spills overflowing system instructions to a private temp file and instructs agent to read remaining instructions while keeping normal user message inline', async () => {
    const dir = await makeTempSpillDir()
    const spillWriter = createTempPromptSpillWriter({ rootDir: dir, readToolHint: 'run_code' })
    const headLine = 'CORE-SYSTEM-RULE-HEAD: Always prioritize user safety and correctness.'
    const tailLines = Array.from({ length: 400 }, (_, i) => `RULE-LINE-${i}: ${'X'.repeat(80)}`).join('\n')
    const sysMsg = {
      role: 'system',
      content: [{ type: 'text', text: `${headLine}\n${tailLines}` }],
    } as unknown as RequestMessage
    const userText = `IMPORTANT-USER-REQUEST: ${'U'.repeat(3000)}`
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: userText }],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    let report: FullPromptBudgetReport | undefined
    const budget = 16_000
    const blocks = await buildFullPrompt(undefined, [sysMsg, userMsg], [makeTool('run_code')], {
      supported: false,
      byteBudget: budget,
      promptSpill: spillWriter,
      onBudget: (r) => {
        report = r
      },
    })
    const text = joinedText(blocks)
    expect(textBytes(blocks)).toBeLessThanOrEqual(budget)
    expect(report?.spilledSystemBlocks).toBe(1)
    expect(report?.spilledUserMessages).toBeUndefined()
    expect(report?.spilledSystemPaths?.length).toBe(1)
    // 普通用户消息必须 100% 完整内联保留，优先级高于系统提示词尾部
    expect(text).toContain(userText)
    expect(text).toContain(headLine)
    const spillPath = report!.spilledSystemPaths![0]!
    expect(text).toContain(spillPath)
    expect(text).toContain('tools.read')
    // 验证落盘文件内容完整且权限为 0o600
    const spilledContent = await readFile(spillPath, 'utf8')
    expect(spilledContent).toContain('RULE-LINE-399')
    if (process.platform !== 'win32') {
      const info = await stat(spillPath)
      expect(info.mode & 0o777).toBe(0o600)
    }
  })

  it('falls back to explicit system truncation without broken read instructions when no read tool is exposed', async () => {
    const dir = await makeTempSpillDir()
    const spillWriter = createTempPromptSpillWriter({ rootDir: dir, readToolHint: 'none' })
    const sysMsg = {
      role: 'system',
      content: [{ type: 'text', text: Array.from({ length: 300 }, (_, i) => `SYS-${i}-${'Z'.repeat(60)}`).join('\n') }],
    } as unknown as RequestMessage
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: 'simple chat question' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    let report: FullPromptBudgetReport | undefined
    const budget = 10_000
    const blocks = await buildFullPrompt(undefined, [sysMsg, userMsg], [makeTool('web_search')], {
      supported: false,
      byteBudget: budget,
      promptSpill: spillWriter,
      onBudget: (r) => {
        report = r
      },
    })
    const text = joinedText(blocks)
    expect(textBytes(blocks)).toBeLessThanOrEqual(budget)
    expect(report?.spilledSystemBlocks).toBeUndefined()
    expect(report?.truncatedSystemBlocks).toBe(1)
    expect(text).toContain('simple chat question')
    expect(text).toContain('已截断本系统提示词段落末尾')
    expect(text).not.toContain('tools.read')
  })

  it('spills an oversized user message in buildFullPrompt while preserving inline preview, images, and budget ceiling', async () => {
    const dir = await makeTempSpillDir()
    const spillWriter = createTempPromptSpillWriter({ rootDir: dir, readToolHint: 'read' })
    const hugeUserText = [
      'USER-START-HEADER: please analyze this huge log dump',
      ...Array.from({ length: 1200 }, (_, i) => `LOG-LINE-${i}: ${'L'.repeat(80)}`),
      'USER-END-MARKER',
    ].join('\n')
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const userMsg = {
      role: 'user',
      content: [
        { type: 'text', text: hugeUserText },
        {
          type: 'image',
          attachment: { attachmentId: 'att-big-user', mediaType: 'image/png', bytes: pngBytes.byteLength },
        },
      ],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    let report: FullPromptBudgetReport | undefined
    const budget = 30_000
    const blocks = await buildFullPrompt('SHORT-SYS', [userMsg], [makeTool('read')], {
      supported: true,
      readImage: async (ref) => ({ ref, data: pngBytes }),
      byteBudget: budget,
      promptSpill: spillWriter,
      onBudget: (r) => {
        report = r
      },
    })
    const text = joinedText(blocks)
    expect(textBytes(blocks)).toBeLessThanOrEqual(budget)
    expect(report?.spilledUserMessages).toBe(1)
    expect(report?.spilledUserPaths?.length).toBe(1)
    expect(blocks.some((b) => b.type === 'image')).toBe(true)
    expect(text).toContain('USER-START-HEADER')
    expect(text).toContain('使用 read 工具')
    expect(text).not.toContain('USER-END-MARKER')
    const saved = await readFile(report!.spilledUserPaths![0]!, 'utf8')
    expect(saved).toBe(hugeUserText)
  })

  it('spills oversized incremental user messages in buildDeltaPrompt so later turns never hit silent tail truncation', async () => {
    const dir = await makeTempSpillDir()
    const spillWriter = createTempPromptSpillWriter({ rootDir: dir, readToolHint: 'run_code' })
    const hugeDeltaText = [
      'DELTA-HEADER: huge paste on turn 2',
      ...Array.from({ length: 1500 }, (_, i) => `DELTA-LINE-${i}: ${'D'.repeat(80)}`),
      'DELTA-TAIL-MARKER',
    ].join('\n')
    const deltaMsg = {
      role: 'user',
      content: [{ type: 'text', text: hugeDeltaText }],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    let report: DeltaPromptBudgetReport | undefined
    const budget = 20_000
    const blocks = await buildDeltaPrompt([deltaMsg], {
      supported: false,
      byteBudget: budget,
      promptSpill: spillWriter,
      onBudget: (r) => {
        report = r
      },
    })
    const text = joinedText(blocks)
    expect(textBytes(blocks)).toBeLessThanOrEqual(budget)
    expect(report?.spilledMessages).toBe(1)
    expect(report?.spilledPaths.length).toBe(1)
    expect(text).toContain('DELTA-HEADER')
    expect(text).toContain('tools.read')
    expect(text).not.toContain('DELTA-TAIL-MARKER')
    const saved = await readFile(report!.spilledPaths[0]!, 'utf8')
    expect(saved).toBe(hugeDeltaText)
  })

  it('falls back to explicit user message truncation when no read tool is available and user input alone exceeds budget', async () => {
    const dir = await makeTempSpillDir()
    const spillWriter = createTempPromptSpillWriter({ rootDir: dir, readToolHint: 'none' })
    const hugeUserMsg = {
      role: 'user',
      content: [{ type: 'text', text: `CHAT-START\n${'C'.repeat(40_000)}\nCHAT-END` }],
      source: { kind: 'user' },
    } as unknown as RequestMessage
    let report: FullPromptBudgetReport | undefined
    const budget = 12_000
    const blocks = await buildFullPrompt('SHORT-SYS', [hugeUserMsg], [makeTool('web_search')], {
      supported: false,
      byteBudget: budget,
      promptSpill: spillWriter,
      onBudget: (r) => {
        report = r
      },
    })
    const text = joinedText(blocks)
    expect(textBytes(blocks)).toBeLessThanOrEqual(budget)
    expect(report?.spilledUserMessages).toBeUndefined()
    expect(report?.truncatedUserSavedBytes).toBeGreaterThan(20_000)
    expect(text).toContain('CHAT-START')
    expect(text).toContain('已截断末尾约')
  })

  it('sweeps only expired spill files matching spill filename pattern', async () => {
    const dir = await makeTempSpillDir()
    const writer = createTempPromptSpillWriter({
      rootDir: dir,
      readToolHint: 'read',
      sweepIntervalMs: Number.POSITIVE_INFINITY,
    })
    const oldEntry = await writer.write({ kind: 'system', content: 'old-spill' })
    const freshEntry = await writer.write({ kind: 'user', content: 'fresh-spill' })
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000)
    await utimes(oldEntry.path, oldTime, oldTime)

    const removed = await sweepExpiredPromptSpills(dir, 24 * 60 * 60 * 1000)
    expect(removed).toBe(1)
    await expect(readFile(oldEntry.path, 'utf8')).rejects.toThrow()
    await expect(readFile(freshEntry.path, 'utf8')).resolves.toBe('fresh-spill')
  })
})
