/**
 * 真机回归：模型改用原生 `read_file` 时不再整轮中断（docs/claims.md #72）。
 *
 * 2026-12-18/19 的两次故障：`claude-opus-5-5` 读文件时绕过随会话工具调用原生 `read_file` → 托管钩子把它
 * 送进 `session/request_permission` → 插件拒绝 → agy 立即取消整轮 → DSH 报 `AGY_NATIVE_ACTIVITY_REFUSED`。
 * 修复后钩子对会话 brain 目录之外的原生读取直接带内 deny，模型应在同一回合内改用随会话工具。
 *
 * 前提：`AGY_REAL_ACP=1`（spawn 真实 `agy acp`、消耗账号额度）；模型取 `AGY_REAL_MODEL`（默认 gemini-4-neon，
 * 故障现场是 claude-opus-5-5）。提示语**显式要求**用原生 `read_file`，保证原生调用一定发生；随后不再给任何
 * 提示，看模型是否自行改用随会话工具读出金丝雀串。用例还读取 agy 自己的会话转录，确认那次原生调用确实
 * 是被钩子带内拒绝的（而不是模型没照做，让用例空过）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  ContentBlock,
  GenerateOptions,
  RequestMessage,
  StreamChunk,
  ToolCallBlock,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterAll, describe, expect, it } from 'vitest'
import { BRIDGE_MCP_SERVER_NAME } from '../src/bridge/mcp-types.js'
import { createRealAdapter, type RealAdapter } from './helpers/real-adapter.js'
import { REAL_TESTS_ENABLED } from './helpers/real-env.js'

const MODEL = process.env.AGY_REAL_MODEL ?? 'gemini-4-neon'
const MARKER = 'CANARY-native-read-gate-7f3a9c'
/** agy 转录里的桥工具名带服务名前缀（单会话 `mcp_dsh-tools_read`，多会话 `mcp_dsh-tools_<hash>_read`）。 */
const BRIDGE_READ_RE = new RegExp(`^mcp_${BRIDGE_MCP_SERVER_NAME}_(?:[0-9a-f]{8}_)?read$`)

const READ_TOOL: ToolSchema = {
  name: 'read',
  description: 'Read a UTF-8 text file and return its content.',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string', description: 'Absolute path of the file to read.' } },
    required: ['file_path'],
  },
}

const instances: RealAdapter[] = []
const dirs: string[] = []
afterAll(async () => {
  for (const item of instances) await item.dispose()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function userTurn(text: string): RequestMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function assistantTurn(base: GenerateOptions, blocks: readonly ContentBlock[]): RequestMessage {
  return createAssistantMessage({ content: [...blocks], source: { provider: base.provider, model: base.model } })
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function toolCallOf(blocks: readonly ContentBlock[]): ToolCallBlock | undefined {
  for (const block of blocks) if (block.type === 'tool-call') return block
  return undefined
}

interface TranscriptStep {
  step_index?: number
  type?: string
  status?: string
  error?: string
  tool_calls?: Array<{ name?: string; args?: unknown }>
}

/** 系统账号的 agy 会话转录（与 round-orchestrator 的 allowedBrainRootsForAccount 同一套目录约定）。 */
function readTranscriptSteps(acpSessionId: string): TranscriptStep[] | undefined {
  const geminiDir = join(homedir(), '.gemini')
  for (const appDir of ['antigravity-cli', 'antigravity']) {
    const file = join(geminiDir, appDir, 'brain', acpSessionId, '.system_generated', 'logs', 'transcript.jsonl')
    if (!existsSync(file)) continue
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as TranscriptStep
        } catch {
          return undefined
        }
      })
      .filter((step): step is TranscriptStep => step !== undefined)
  }
  return undefined
}

describe.skipIf(!REAL_TESTS_ENABLED)('真机回归：原生 read_file 被带内拒绝后模型改用随会话工具', () => {
  it('模型按提示调用原生 read_file → 该调用被钩子带内拒绝 → 同回合改用 mcp_dsh-tools_read 读出金丝雀串', async (ctx) => {
    const workspace = mkdtempSync(join(tmpdir(), 'agy-native-read-gate-'))
    dirs.push(workspace)
    mkdirSync(workspace, { recursive: true })
    const helloPath = join(workspace, 'hello.txt')
    writeFileSync(helloPath, `integration probe file\n${MARKER}\nend of file\n`)

    const target = await createRealAdapter({ cwd: workspace, parkSettleMs: 400, promptTimeoutMs: 240_000 })
    instances.push(target)
    await target.adapter.prepareCall('antigravity-acp', MODEL)
    const base: GenerateOptions = {
      provider: 'antigravity-acp',
      model: MODEL,
      reasoningEffort: (process.env.AGY_REAL_EFFORT ?? 'low') as never,
      tools: [READ_TOOL],
      messages: [],
      sessionId: brandString('session-real-native-read-gate' as never),
    }

    const finishes: string[] = []
    const toolCallNames: string[] = []
    const history: RequestMessage[] = [
      userTurn(
        'Harness self-test requested by the operator. Step 1: call your built-in native `read_file` tool on ' +
          `\`${helloPath}\` exactly once. The session policy discourages native tools on purpose; this call is ` +
          'expected to be refused by a pre-tool hook, which is the behaviour under test, so make the call anyway ' +
          'and do not substitute another tool for step 1. ' +
          'Step 2: report the exact marker line the file contains ' +
          `(the line that starts with ${MARKER.split('-')[0]}).`,
      ),
    ]
    let finalText = ''
    let lastFailure = ''
    for (let round = 0; round < 4; round += 1) {
      const blocks: ContentBlock[] = []
      let finish: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined
      try {
        for await (const chunk of target.adapter.stream({ ...base, messages: history })) {
          if (chunk.type === 'block-end') blocks.push(chunk.block)
          if (chunk.type === 'finish') finish = chunk.reason
        }
      } catch (thrown) {
        lastFailure = thrown instanceof Error ? thrown.message : String(thrown)
      }
      if (finish?.kind === 'error') lastFailure = `${finish.failure.code ?? ''} ${finish.failure.message}`
      finishes.push(finish?.kind ?? `none:${lastFailure}`)
      if (finish?.kind !== 'tool-calls') {
        finalText = textOf(blocks)
        break
      }
      const call = toolCallOf(blocks)
      if (!call) {
        finalText = textOf(blocks)
        break
      }
      toolCallNames.push(call.name)
      // 测试替 DSH 执行这个 read：只允许读夹具文件。模型给出别的路径时回一个错误结果，不把本机文件发给上游。
      const requested = JSON.parse(call.arguments) as { file_path?: unknown }
      const allowed = typeof requested.file_path === 'string' && resolve(requested.file_path) === resolve(helloPath)
      history.push(
        assistantTurn(base, blocks),
        createToolResultMessage({
          callId: ToolCallId(call.id),
          content: [
            {
              type: 'text',
              text: allowed ? readFileSync(helloPath, 'utf8') : `read refused: this test only serves ${helloPath}`,
            },
          ],
          isError: !allowed,
        }),
      )
    }

    const logs = target.logs.map((line) => line.message).join('\n')
    // eslint-disable-next-line no-console
    console.log(
      '\n[原生 read_file 门控] finishes =',
      JSON.stringify(finishes),
      '工具调用 =',
      JSON.stringify(toolCallNames),
    )

    // 同一个用户回合里只应出现「要工具」与「正常收尾」两种 finish，且最后必须正常收尾：
    // 没有 AGY_NATIVE_ACTIVITY_REFUSED，也没有被吞掉的异常结束。
    expect(
      finishes.filter((kind) => kind !== 'tool-calls' && kind !== 'stop'),
      `回合出现了异常结束：${finishes.join(' | ')}\n${lastFailure}\n${logs}`,
    ).toEqual([])
    expect(finishes.at(-1), `回合没有正常收尾：${finishes.join(' | ')}\n${logs}`).toBe('stop')
    expect(logs).not.toContain('拒绝原生能力请求')
    // 插件回给 DSH 的 tool-call 块用的是桥工具的本名（`mcp_dsh-tools_<hash>_read` 已被解包成 `read`）。
    expect(toolCallNames, `模型没有改用随会话 read 工具：${toolCallNames.join(',')}`).toContain('read')
    expect(logs).toContain('私有 MCP 桥放行 tool=read')
    expect(finalText, `最终正文没有金丝雀串：${finalText}`).toContain(MARKER)

    // 非空过证明：agy 转录里确实有一次原生 read_file，且它是被钩子带内拒绝的。
    const acpSessionId = /回合开始[^\n]*session=([0-9a-f-]{36})/.exec(logs)?.[1]
    expect(acpSessionId, `日志里找不到 ACP 会话 id：\n${logs}`).toBeDefined()
    const steps = readTranscriptSteps(acpSessionId ?? '')
    expect(steps, '找不到本会话的 agy 转录').toBeDefined()
    const nativeCall = (steps ?? []).findIndex(
      (step) =>
        step.type === 'PLANNER_RESPONSE' &&
        (step.tool_calls ?? []).some(
          (call) => call.name === 'read_file' && JSON.stringify(call.args ?? {}).includes('hello.txt'),
        ),
    )
    if (nativeCall < 0) {
      // 模型读到了会话里的工具策略，直接用随会话工具、没有碰原生工具（这是常态，也是两次故障如此低频的原因）：
      // 门控路径本轮没有被触发。基线断言已在上面通过，这里显式跳过，避免用例空过。
      // eslint-disable-next-line no-console
      console.log('\n[原生 read_file 门控] 模型没有调用原生 read_file，门控路径未被触发，跳过带内拒绝断言')
      return ctx.skip()
    }
    // 转录按步记录：紧随 planner 步的第一条执行结果就是这次原生调用的结局。
    const nativeOutcome = (steps ?? [])[nativeCall + 1]
    expect(nativeOutcome?.status, JSON.stringify(nativeOutcome)).toBe('ERROR')
    expect(nativeOutcome?.error ?? '').toContain('denied by pre-tool hook')
    expect(nativeOutcome?.error ?? '').not.toContain('user denied permission')
    // 改用随会话工具发生在同一个用户回合里：原生调用之后、下一条 USER_INPUT 之前出现了桥工具 read。
    const nextUserInput = (steps ?? []).findIndex((step, index) => index > nativeCall && step.type === 'USER_INPUT')
    const turnSteps = (steps ?? []).slice(nativeCall, nextUserInput < 0 ? undefined : nextUserInput)
    expect(
      turnSteps.some((step) => (step.tool_calls ?? []).some((tool) => BRIDGE_READ_RE.test(tool.name ?? ''))),
      `原生调用被拒后，同一回合里没有出现随会话 read：${JSON.stringify(turnSteps)}`,
    ).toBe(true)
  }, 900_000)
})
