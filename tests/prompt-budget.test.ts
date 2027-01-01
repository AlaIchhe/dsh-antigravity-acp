import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import {
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  type RequestMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import {
  assertPromptBudget,
  buildCompactionDeltaPrompt,
  buildDeltaPrompt,
  buildFullPrompt,
  CURRENT_REQUEST_CLOSE,
  CURRENT_REQUEST_OPEN,
  FULL_PROMPT_BYTE_BUDGET,
  ONE_SHOT_REQUEST_NOTICE_TEXT,
  ONE_SHOT_TOOL_POLICY_TEXT,
} from '../src/session/transcript.js'

const text = (text: string) => ({ type: 'text' as const, text })
const user = (body: string): RequestMessage => ({ role: 'user', content: [text(body)] })
const assistant = (body: string): RequestMessage =>
  ({
    role: 'assistant',
    id: 'asst_test',
    source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon' },
    content: [text(body)],
  }) as unknown as RequestMessage
const options = { supported: false }
const quote = `\n\n<recent-messages>\n${'记录🙂'.repeat(18000)}\n</recent-messages>`
const current = user('唯一的新任务')
function checkpoint(before: boolean, recent = quote): RequestMessage {
  return createMessage({
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'test' as CompactionId },
    content: [
      text(`checkpoint${before ? recent : ''}\n\n<compacted-summary>`),
      text('第一段摘要'),
      text('第二段 <recent-messages>字面量</recent-messages>'),
      text(`</compacted-summary>${before ? '' : recent}`),
    ],
  })
}
const join = (blocks: Awaited<ReturnType<typeof buildFullPrompt>>) =>
  blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')

it.each([true, false])('omits only native checkpoint quotes before dropping history (before=%s)', async (before) => {
  const cp = checkpoint(before)
  const original = structuredClone(cp)
  let bytes = 0
  const blocks = await buildFullPrompt(undefined, [cp, user('正常历史'), current], [], {
    ...options,
    onBudget: (r) => {
      bytes = r.finalBytes
      expect(r.omittedCheckpointQuotes).toBe(1)
      expect(r.droppedMessages).toBe(0)
    },
  })
  const body = join(blocks)
  expect(bytes).toBe(Buffer.byteLength(body))
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  for (const part of [
    '第一段摘要',
    '第二段 <recent-messages>字面量</recent-messages>',
    '正常历史',
    '唯一的新任务',
    '近期历史引用已省略',
  ])
    expect(body).toContain(part)
  expect(body).not.toContain('记录🙂')
  expect(cp).toEqual(original)
})

it('keeps system tool descriptions intact when omitting checkpoint quotes already fits budget', async () => {
  const catalog = [
    '### On-demand tools from MCP server docs',
    '',
    'These tools are not in your tool list. Before calling one, load it with docs_load.',
    '',
    `- docs/read: ${'重要工具说明'.repeat(20)}`,
  ].join('\n')
  let compactedMode: string | undefined = 'unset'
  const blocks = await buildFullPrompt(undefined, [createSystemMessage(catalog), checkpoint(false), current], [], {
    ...options,
    onBudget: (r) => {
      compactedMode = r.compactedSystemMode
      expect(r.omittedCheckpointQuotes).toBe(1)
    },
  })
  expect(compactedMode).toBeUndefined()
  const body = join(blocks)
  expect(body).toContain('重要工具说明')
  expect(body).not.toContain('记录🙂')
  expect(() => assertPromptBudget(blocks)).not.toThrow()
})

it('leaves short quotes and untrusted literal markup intact', async () => {
  const short = checkpoint(false, '\n\n<recent-messages>\n短\n</recent-messages>')
  const normal = await buildFullPrompt(undefined, [short, current], [], options)
  expect(normal).toEqual(await buildFullPrompt(undefined, [short, current], [], { ...options, byteBudget: Infinity }))
  const cp = checkpoint(false)
  const literal: RequestMessage = { role: 'user', content: cp.content }
  const blocks = await buildFullPrompt(undefined, [literal], [], options)
  expect(join(blocks)).toContain('记录🙂')
  expect(() => assertPromptBudget(blocks)).toThrow(/未发送/)
})

it('strips only MCP catalog descriptions, preserving loader, names and adjacent policy', async () => {
  const header =
    '### On-demand tools from MCP server docs\n\nThese tools are not in your tool list. Before calling one, load it with docs_load.\n\n'
  const catalog =
    header +
    `- docs/special@v1: ${'特'.repeat(80)}\n` +
    Array.from({ length: 900 }, (_, i) => `- docs_${i}: ${'中'.repeat(80)}`).join('\n') +
    '\n\n- policy: keep me'
  const system = createSystemMessage(catalog)
  const blocks = await buildFullPrompt(undefined, [system, current], [], options)
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  const body = join(blocks)
  for (const part of ['docs_load', '- docs/special@v1', '- docs_0', '- docs_899', '- policy: keep me', '唯一的新任务'])
    expect(body).toContain(part)
  expect(body).not.toContain('中中')
  expect(body).not.toContain('特特')
})

it('checks the exact UTF-8 boundary across blocks', () => {
  const blocks = [text('🙂'), text('a'.repeat(FULL_PROMPT_BYTE_BUDGET - 4))]
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(() => assertPromptBudget([...blocks, text('a')])).toThrow(/140001/)
})

it('refuses irreducible full, incremental and fork prompts without slicing user data', async () => {
  const huge = user(`${'大'.repeat(60000)}不可丢失`)
  for (const blocks of [
    await buildFullPrompt(undefined, [huge], [], options),
    await buildDeltaPrompt([huge], options),
    await buildCompactionDeltaPrompt([current], {
      ...options,
      truncatedPrefix: false,
      extraUndeliveredMessages: [huge],
    }),
  ]) {
    expect(join(blocks)).toContain('不可丢失')
    expect(() => assertPromptBudget(blocks)).toThrow(/未发送/)
  }
})

it('folds superseded system-prompt sections on step-2 dynamic discovery without losing latest catalogs or tool results (Issue #56)', async () => {
  const skills = `## Skills\n${'技能目录说明条目\n'.repeat(1000)}` // ~25 KB
  const opsV1 = `## OPS v1\n${'旧版运维目录说明\n'.repeat(1000)}` // ~25 KB
  const sdkV1 = `Available \`run_code\` tool \`old_tool\`:\n\n${'旧版SDK描述'.repeat(3000)}\n\`\`\`ts\ntools.old_tool: (args: {}) => Promise<void>\n\`\`\`` // ~45 KB
  const opsV2 = `## OPS v2\n${'新版运维目录说明\n'.repeat(1000)}` // ~25 KB
  const sdkV2 = `Available \`run_code\` tool \`new_tool\`:\n\n${'新版SDK描述'.repeat(2000)}\n\`\`\`ts\ntools.new_tool: (args: { target: string }) => Promise<string>\n\`\`\`` // ~30 KB

  const sys0 = createMessage({
    role: 'system',
    content: [text(skills), text(opsV1), text(sdkV1)],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'skills:catalog', order: 10, state: 'active', contentIndex: 0 },
        { name: 'ops:catalog', order: 20, state: 'active', contentIndex: 1 },
        { name: 'tools:sdk', order: 30, state: 'active', contentIndex: 2 },
      ],
    },
  })
  const sys1 = createMessage({
    role: 'system',
    content: [
      text('The following replaces the earlier instructions from ops:catalog.'),
      text(opsV2),
      text('The following replaces the earlier instructions from tools:sdk.'),
      text(sdkV2),
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'ops:catalog', order: 20, state: 'active', noticeIndex: [0], contentIndex: 1 },
        { name: 'tools:sdk', order: 30, state: 'active', noticeIndex: [2], contentIndex: 3 },
      ],
    },
  })
  const toolRes = createToolResultMessage({
    callId: ToolCallId('call_1'),
    isError: false,
    content: [text(`Loaded 2 skills and discovered 4 tools.\n${'tool_result_line\n'.repeat(900)}`)],
  })
  const originalSys0 = structuredClone(sys0)
  let report: { foldedSystemSections?: number; compactedSystemMode?: string } | undefined
  const blocks = await buildFullPrompt(
    undefined,
    [sys0, current, toolRes, sys1],
    [{ name: 'run_code', description: 'Run TS', parameters: { type: 'object' } }],
    {
      ...options,
      onBudget: (r) => {
        report = r
      },
    },
  )
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(report?.foldedSystemSections).toBe(2)
  expect(report?.compactedSystemMode).toBeUndefined()
  const body = join(blocks)
  expect(body).not.toContain('旧版运维目录说明')
  expect(body).not.toContain('旧版SDK描述')
  for (const keep of [
    '技能目录说明条目',
    '新版运维目录说明',
    '新版SDK描述',
    'Loaded 2 skills',
    '唯一的新任务',
    'run_code',
  ]) {
    expect(body).toContain(keep)
  }
  expect(sys0).toEqual(originalSys0)
})

it('handles system-prompt reset and retired sections while preserving non-system-prompt system messages', async () => {
  const customSys = { role: 'system', content: [text('手写外部系统约束不可删除')] } as unknown as RequestMessage
  const sys0 = createMessage({
    role: 'system',
    content: [text('A'.repeat(80_000)), text('B'.repeat(80_000))],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'sec:a', order: 1, state: 'active', contentIndex: 0 },
        { name: 'sec:b', order: 2, state: 'active', contentIndex: 1 },
      ],
    },
  })
  const sysRetire = createMessage({
    role: 'system',
    content: [text('Retired sec:a')],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'sec:a', state: 'retired', noticeIndex: [0] }],
    },
  })
  const sysReset = createMessage({
    role: 'system',
    content: [text('Fresh system prompt after reset')],
    source: {
      kind: 'system-prompt',
      reset: true,
      sections: [{ name: 'sec:fresh', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  const blocks = await buildFullPrompt(undefined, [customSys, sys0, sysRetire, sysReset, current], [], options)
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  const body = join(blocks)
  expect(body).toContain('手写外部系统约束不可删除')
  expect(body).toContain('Fresh system prompt after reset')
  expect(body).not.toContain('AAAA')
  expect(body).not.toContain('BBBB')
  expect(body).not.toContain('Retired sec:a')
})

it('folds superseded system replacements in buildDeltaPrompt without dropping tool results', async () => {
  const sdkOld = createMessage({
    role: 'system',
    content: [text(`OLD_SDK:${'旧'.repeat(35_000)}`)],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tools:sdk', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  const sdkNew = createMessage({
    role: 'system',
    content: [text('replace'), text(`NEW_SDK:${'新'.repeat(20_000)}`)],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tools:sdk', order: 1, state: 'active', noticeIndex: [0], contentIndex: 1 }],
    },
  })
  const toolRes = createToolResultMessage({
    callId: ToolCallId('call_delta'),
    isError: false,
    content: [text('CRITICAL_TOOL_RESULT_KEEP')],
  })
  let foldedCount = 0
  const blocks = await buildDeltaPrompt([sdkOld, toolRes, sdkNew], {
    ...options,
    onBudget: (r) => {
      foldedCount = r.foldedSystemSections ?? 0
    },
  })
  expect(foldedCount).toBe(1)
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  const body = join(blocks)
  expect(body).not.toContain('OLD_SDK:')
  expect(body).toContain('NEW_SDK:')
  expect(body).toContain('CRITICAL_TOOL_RESULT_KEEP')
})

it('emits sanitized oversize diagnostics with path and byte breakdown without leaking body text', async () => {
  const secret = 'TOP_SECRET_USER_PAYLOAD_DO_NOT_LOG'
  const huge = user(`${secret}${'x'.repeat(150_000)}`)
  const blocks = await buildDeltaPrompt([huge], options)
  let diagnostic = ''
  expect(() =>
    assertPromptBudget(blocks, {
      path: 'delta',
      messages: [huge],
      onOversize: (summary) => {
        diagnostic = summary
      },
    }),
  ).toThrow(/path=delta/)
  expect(diagnostic).toContain('path=delta')
  expect(diagnostic).toContain('budget=140000B')
  expect(diagnostic).toContain('roles={user:')
  expect(diagnostic).not.toContain(secret)
})

it('evicts oldest strata compact-checkpoint cards before touching fresh subagent-settled notices (Issue #58 Turn 24)', async () => {
  const sys = createMessage({
    role: 'system',
    content: [text(`SYSTEM_BASE\n${'系统指令'.repeat(5500)}`)], // ~66 KB
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'core:instructions', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  const cards = Array.from({ length: 21 }, (_, idx) =>
    createMessage({
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: `strata_${idx + 1}` as CompactionId },
      content: [text(`[strata:card id=strata_${idx + 1}]\n${`卡片${idx + 1}内容`.repeat(300)}`)], // ~3.1 KB each -> ~65 KB
    }),
  )
  const settled = {
    role: 'user',
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      senderSessionId: 'sub_turn24',
      stopReason: 'end_turn',
      summary: '子代理完成了模块重构并输出验证报告',
    },
    content: [text(`SUBAGENT_HEAD_24\n${'子代理报告正文行\n'.repeat(850)}\nSUBAGENT_TAIL_24`)], // ~20.7 KB
  } as unknown as RequestMessage

  let report:
    | { droppedCheckpoints?: number; droppedNotices: number; truncatedSubagentNotices?: number; finalBytes: number }
    | undefined
  const blocks = await buildFullPrompt(
    undefined,
    [sys, ...cards, user('继续'), assistant('等待子代理返回。'), settled],
    [],
    {
      ...options,
      onBudget: (r) => {
        report = r
      },
    },
  )
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(report?.droppedCheckpoints).toBeGreaterThan(0)
  expect(report?.droppedNotices).toBe(0)
  expect(report?.truncatedSubagentNotices).toBeUndefined()
  const body = join(blocks)
  // 新到 subagent-settled 完整保留，未被 160 B 压空
  expect(body).toContain('SUBAGENT_HEAD_24')
  expect(body).toContain('SUBAGENT_TAIL_24')
  // 最新卡片保留，旧卡片合并省略并附 compactionId 提示
  expect(body).toContain('strata:card id=strata_21')
  expect(body).toContain('已省略')
  expect(body).toContain('strata_1')
})

it('prevents path=full deadlock on 23 strata cards + 77KB system + 92KB/77KB subagent-settled reports (Issue #58 Turn 26-27)', async () => {
  const sys = createMessage({
    role: 'system',
    content: [
      text(`CORE_SYS\n${'基础规则'.repeat(4800)}`), // ~58 KB
      text(`CUA_SYS\n${'桌面操作说明'.repeat(1000)}`), // ~18 KB -> total ~76 KB
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'core:rules', order: 1, state: 'active', contentIndex: 0 },
        { name: 'computer-use:dsh-cua', order: 2, state: 'active', contentIndex: 1 },
      ],
    },
  })
  const cards = Array.from({ length: 23 }, (_, idx) =>
    createMessage({
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: `card_${idx + 1}` as CompactionId },
      content: [text(`[strata:card id=card_${idx + 1}]\n${'历史摘要片段'.repeat(180)}`)], // ~74.6 KB total
    }),
  )
  const turn25Assistant = assistant(`TURN25_REPLY_START\n${'上一轮可见回复'.repeat(900)}`) // ~16.2 KB
  const settled26 = {
    role: 'user',
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      senderSessionId: 'sub_turn26',
      stopReason: 'end_turn',
      summary: '子代理 26 完成端到端审计并产出了完整清单',
    },
    content: [text(`SETTLED26_HEAD_MARKER\n${'审计条目内容\n'.repeat(4800)}\nSETTLED26_TAIL_MARKER`)], // ~92 KB
  } as unknown as RequestMessage
  const settled27 = {
    role: 'user',
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      senderSessionId: 'sub_turn27',
      stopReason: 'end_turn',
      summary: '子代理 27 完成性能基线对比',
    },
    content: [text(`SETTLED27_HEAD_MARKER\n${'性能测试数据\n'.repeat(4000)}\nSETTLED27_TAIL_MARKER`)], // ~77 KB
  } as unknown as RequestMessage

  let report:
    | { droppedCheckpoints?: number; truncatedSubagentNotices?: number; droppedNotices: number; finalBytes: number }
    | undefined
  const blocks = await buildFullPrompt(
    undefined,
    [sys, ...cards, user('继续'), turn25Assistant, settled26, settled27],
    [],
    {
      ...options,
      onBudget: (r) => {
        report = r
      },
    },
  )
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(report?.finalBytes).toBeLessThanOrEqual(FULL_PROMPT_BYTE_BUDGET)
  expect(report?.droppedCheckpoints).toBe(22)
  expect(report?.truncatedSubagentNotices).toBeGreaterThanOrEqual(1)
  expect(report?.droppedNotices).toBe(0)

  const body = join(blocks)
  // 保留最新一张 Strata 卡片锚点，淘汰更早的 22 张
  expect(body).toContain('strata:card id=card_23')
  // 必须保留结构化摘要与子会话回查 ID，而不是 160 B 空壳
  expect(body).toContain('sub_turn26')
  expect(body).toContain('子代理 26 完成端到端审计并产出了完整清单')
  expect(body).toContain('sub_turn27')
  expect(body).toContain('子代理 27 完成性能基线对比')
  expect(body).toContain('SETTLED26_HEAD_MARKER')
  expect(body).toContain('SETTLED26_TAIL_MARKER')
  expect(body).not.toContain('已省略本条宿主上下文通知')
})

it('folds superseded ContextForm snapshot/catalog messages and preserves spine-fold + notice summaries', async () => {
  const snapOld = {
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'env', text: 'old' }] },
    content: [text(`OLD_SNAPSHOT:${'旧快照'.repeat(4000)}`)],
  } as unknown as RequestMessage
  const snapNew = {
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'env', text: 'new' }] },
    content: [text('NEW_SNAPSHOT_KEEP')],
  } as unknown as RequestMessage
  const catOld = {
    role: 'user',
    source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
    content: [text(`OLD_CATALOG:${'旧目录'.repeat(4000)}`)],
  } as unknown as RequestMessage
  const catNew = {
    role: 'user',
    source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
    content: [text('NEW_CATALOG_KEEP')],
  } as unknown as RequestMessage
  const spineFold = {
    role: 'user',
    source: { kind: 'spine-fold', compactionId: 'fold_1' },
    content: [text('SPINE_FOLD_ANCHOR')],
  } as unknown as RequestMessage
  const oldCard = createMessage({
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'old_cp' as CompactionId },
    content: [text(`OLD_CARD:${'旧卡片'.repeat(5000)}`)],
  })
  const oldNotice = {
    role: 'user',
    source: { kind: 'timeline-priority', form: 'notice', summary: '时间线优先级调整为 P0' },
    content: [text(`NOTICE_BODY:${'冗长通知'.repeat(3000)}`)],
  } as unknown as RequestMessage

  let foldedContext = 0
  const blocks = await buildFullPrompt(
    undefined,
    [oldCard, spineFold, snapOld, catOld, current, oldNotice, assistant('收到。'), snapNew, catNew],
    [],
    {
      ...options,
      byteBudget: 8000,
      onBudget: (r) => {
        foldedContext = r.foldedContextMessages ?? 0
      },
    },
  )
  expect(foldedContext).toBe(2)
  const body = join(blocks)
  expect(body).not.toContain('OLD_SNAPSHOT:')
  expect(body).not.toContain('OLD_CATALOG:')
  expect(body).toContain('NEW_SNAPSHOT_KEEP')
  expect(body).toContain('NEW_CATALOG_KEEP')
  expect(body).toContain('SPINE_FOLD_ANCHOR')
  expect(body).toContain('时间线优先级调整为 P0')
})

it('strips retired system-prompt transition notices under budget pressure and reports sysSections in oversize diagnostics', async () => {
  const sys = createMessage({
    role: 'system',
    content: [text(`ACTIVE_KEEP:${'有效规则'.repeat(100)}`), text(`RETIRED_DROP:${'退役通知'.repeat(6000)}`)],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'core:active', order: 1, state: 'active', contentIndex: 0 },
        { name: 'legacy:retired', state: 'retired', noticeIndex: [1] },
      ],
    },
  })
  const blocks = await buildFullPrompt(undefined, [sys, current], [], {
    ...options,
    byteBudget: 8000,
  })
  const body = join(blocks)
  expect(body).toContain('ACTIVE_KEEP:')
  expect(body).not.toContain('RETIRED_DROP:')

  const hugeSys = createMessage({
    role: 'system',
    content: [text(`SECRET_CUA_TEXT_${'x'.repeat(150_000)}`)],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'computer-use:dsh-cua', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  const overBlocks = await buildFullPrompt(undefined, [hugeSys, current], [], options)
  let diagnostic = ''
  expect(() =>
    assertPromptBudget(overBlocks, {
      path: 'full',
      messages: [hugeSys, current],
      onOversize: (summary) => {
        diagnostic = summary
      },
    }),
  ).toThrow(/AGY_PROMPT_TOO_LARGE|未发送/)
  expect(diagnostic).toContain('sysSections={computer-use:dsh-cua:')
  expect(diagnostic).not.toContain('SECRET_CUA_TEXT_')
})

it('evicts intra-turn Strata compact-checkpoint cards inserted after latestIndex', async () => {
  const sys = createMessage({
    role: 'system',
    content: [text(`SYS\n${'系统规则'.repeat(5500)}`)], // ~66 KB
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'core:rules', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  // 单轮长任务中，Strata 在 latestIndex 之后、lastAssistant 之前插入 22 张剪枝卡片
  const intraTurnCards = Array.from({ length: 22 }, (_, idx) =>
    createMessage({
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: `intra_${idx + 1}` as CompactionId },
      content: [text(`[strata:card id=intra_${idx + 1}]\n${'轮内步骤摘要'.repeat(220)}`)], // ~87 KB total
    }),
  )
  let droppedCheckpoints = 0
  const blocks = await buildFullPrompt(
    undefined,
    [sys, current, ...intraTurnCards, assistant('继续下一步工具调用。')],
    [],
    {
      ...options,
      onBudget: (r) => {
        droppedCheckpoints = r.droppedCheckpoints ?? 0
      },
    },
  )
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(droppedCheckpoints).toBeGreaterThan(0)
  const body = join(blocks)
  expect(body).toContain('strata:card id=intra_22')
  expect(body).toContain('intra_1')
  expect(body).toContain('继续下一步工具调用。')
})

it('truncates oversized subagent-settled notices on buildDeltaPrompt while preserving summary and head/tail', async () => {
  const hugeSettled = {
    role: 'user',
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      senderSessionId: 'sub_delta_huge',
      stopReason: 'end_turn',
      summary: '热复用增量路径收到超大子代理报告',
    },
    content: [text(`DELTA_HEAD\n${'增量汇报正文行\n'.repeat(8500)}\nDELTA_TAIL`)], // ~187 KB
  } as unknown as RequestMessage
  let truncatedCount = 0
  const blocks = await buildDeltaPrompt([hugeSettled], {
    ...options,
    onBudget: (r) => {
      truncatedCount = r.truncatedSubagentNotices ?? 0
    },
  })
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(truncatedCount).toBe(1)
  const body = join(blocks)
  expect(body).toContain('sub_delta_huge')
  expect(body).toContain('热复用增量路径收到超大子代理报告')
  expect(body).toContain('DELTA_HEAD')
  expect(body).toContain('DELTA_TAIL')
})

it('issue #59: oneShot buildFullPrompt omits tool signatures, anchors custom trailing compaction instruction, preserves it under budget pressure, and avoids tool-reinvocation hints', async () => {
  const oldUser = {
    role: 'user',
    source: { kind: 'user' },
    content: [text('数小时前的旧用户消息：帮我查一下仓库状态')],
  } as unknown as RequestMessage
  const hugeTool = createToolResultMessage({
    callId: ToolCallId('tc_old_huge'),
    isError: false,
    content: [text(`HUGE_TOOL_OUTPUT\n${'历史命令输出行\n'.repeat(12000)}`)],
  })
  const customCompactionCmd = {
    role: 'user',
    source: { kind: 'dsh-world-summary-input' },
    content: [text('CUSTOM_COMPACTION_DIRECTIVE: 请把上面历史压缩为结构化摘要，不要调用工具。')],
  } as unknown as RequestMessage
  const tools = [
    {
      name: 'bash',
      description: 'Run shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  ]

  let elidedTools = 0
  let droppedNotices = 0
  const blocks = await buildFullPrompt(
    undefined,
    [oldUser, assistant('好的'), hugeTool, assistant('已完成'), customCompactionCmd],
    tools,
    {
      ...options,
      oneShot: true,
      onBudget: (r) => {
        elidedTools = r.elidedToolResults
        droppedNotices = r.droppedNotices
      },
    },
  )
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(elidedTools).toBe(1)
  expect(droppedNotices).toBe(0)

  const body = join(blocks)
  expect(body).toContain(ONE_SHOT_TOOL_POLICY_TEXT)
  expect(body).not.toContain('<dsh-tool-signatures>')
  expect(body).not.toContain('如仍需要，请重新调用工具获取')

  const reqStart = body.lastIndexOf(CURRENT_REQUEST_OPEN)
  const reqEnd = body.lastIndexOf(CURRENT_REQUEST_CLOSE)
  expect(reqStart).toBeGreaterThan(-1)
  expect(reqEnd).toBeGreaterThan(reqStart)
  const currentReqSection = body.slice(reqStart, reqEnd)
  expect(currentReqSection).toContain(ONE_SHOT_REQUEST_NOTICE_TEXT)
  expect(currentReqSection).toContain('CUSTOM_COMPACTION_DIRECTIVE')
  expect(currentReqSection).not.toContain('数小时前的旧用户消息')
})

it('issue #59: oneShot buildFullPrompt never drags an earlier user turn into <dsh-current-request> when the trailing message is not a user instruction', async () => {
  const oldUser = {
    role: 'user',
    source: { kind: 'user' },
    content: [text('很早之前的旧任务')],
  } as unknown as RequestMessage
  const blocks = await buildFullPrompt(undefined, [oldUser, assistant('已回答完毕')], [], {
    ...options,
    oneShot: true,
  })
  const body = join(blocks)
  expect(body).toContain(ONE_SHOT_TOOL_POLICY_TEXT)
  expect(body).not.toContain(CURRENT_REQUEST_OPEN)
})
