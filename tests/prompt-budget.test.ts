import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import { createMessage, createSystemMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import {
  assertPromptBudget,
  buildCompactionDeltaPrompt,
  buildDeltaPrompt,
  buildFullPrompt,
  FULL_PROMPT_BYTE_BUDGET,
} from '../src/session/transcript.js'

const text = (text: string) => ({ type: 'text' as const, text })
const user = (body: string): RequestMessage => ({ role: 'user', content: [text(body)] })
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
