/**
 * 超限系统提示词与超长用户消息的私有临时文件外置（spill）。
 *
 * 当单次 `session/prompt` 经结构压缩与历史裁剪后仍会突破 `agy acp` 的 `USER_INPUT` 截断上限时，
 * 将溢出正文以 `0o700` 目录 + `0o600` 独占原子写入落盘到 `os.tmpdir()` 私有目录，
 * 并在内联占位提示中引导模型使用 DSH 的 `read`（或 PTC 下的 `run_code` -> `tools.read`）分段读取。
 */
import { randomUUID } from 'node:crypto'
import { readdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { writeAtomicFile } from '../storage/atomic-fs.js'

export type PromptSpillKind = 'system' | 'user'
export type PromptReadToolHint = 'read' | 'run_code' | 'none'

export interface PromptSpillEntry {
  readonly path: string
  readonly bytes: number
  readonly lines: number
}

export interface PromptSpillWriter {
  readonly readToolHint: PromptReadToolHint
  write(input: { kind: PromptSpillKind; content: string }): Promise<PromptSpillEntry>
}

export interface TempPromptSpillWriterOptions {
  /** 覆盖外置根目录（默认 `join(tmpdir(), "dsh-antigravity-acp-spill")`）。 */
  readonly rootDir?: string
  /** 当前会话可用的只读文件工具形态，用于生成精准读取指引。 */
  readonly readToolHint: PromptReadToolHint
  /** 旧外置文件的保留时长（毫秒，默认 24 小时）。 */
  readonly maxAgeMs?: number
  /** 后台过期清理的最小触发间隔（毫秒，默认 1 小时）。 */
  readonly sweepIntervalMs?: number
}

const DEFAULT_SPILL_DIR_NAME = 'dsh-antigravity-acp-spill'
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000
const SPILL_FILE_NAME_RE = /^(?:system|user)-\d+-[0-9a-f]{8}\.txt$/

const lastSweepByRoot = new Map<string, number>()

/** 探测本轮 DSH 暴露的工具集中可用的文件读取入口。 */
export function detectPromptReadToolHint(tools: readonly ToolSchema[]): PromptReadToolHint {
  if (tools.some((tool) => tool.name === 'read')) return 'read'
  if (tools.some((tool) => tool.name === 'run_code')) return 'run_code'
  return 'none'
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

/** 尽力清理指定外置目录中超过 `maxAgeMs` 的过期临时文件（吞掉竞态错误，绝不阻塞主链路）。 */
export async function sweepExpiredPromptSpills(rootDir: string, maxAgeMs = DEFAULT_MAX_AGE_MS): Promise<number> {
  let entries: string[]
  try {
    entries = await readdir(rootDir)
  } catch {
    return 0
  }
  const cutoff = Date.now() - Math.max(0, maxAgeMs)
  let removed = 0
  for (const name of entries) {
    if (!SPILL_FILE_NAME_RE.test(name)) continue
    const fullPath = join(rootDir, name)
    try {
      const info = await stat(fullPath)
      if (info.isFile() && info.mtimeMs <= cutoff) {
        await unlink(fullPath)
        removed += 1
      }
    } catch {
      // 忽略并发清理或权限瞬态错误
    }
  }
  return removed
}

function maybeScheduleSweep(rootDir: string, maxAgeMs: number, sweepIntervalMs: number): void {
  const now = Date.now()
  const last = lastSweepByRoot.get(rootDir) ?? 0
  if (now - last < sweepIntervalMs) return
  lastSweepByRoot.set(rootDir, now)
  void sweepExpiredPromptSpills(rootDir, maxAgeMs).catch(() => undefined)
}

/** 创建基于 `os.tmpdir()` 私有目录的外置写入器（`0o700` 目录、`0o600` 独占原子写）。 */
export function createTempPromptSpillWriter(options: TempPromptSpillWriterOptions): PromptSpillWriter {
  const rootDir = options.rootDir ?? join(tmpdir(), DEFAULT_SPILL_DIR_NAME)
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
  return {
    readToolHint: options.readToolHint,
    async write(input): Promise<PromptSpillEntry> {
      maybeScheduleSweep(rootDir, maxAgeMs, sweepIntervalMs)
      const fileName = `${input.kind}-${Date.now()}-${randomUUID().slice(0, 8)}.txt`
      const filePath = join(rootDir, fileName)
      await writeAtomicFile(filePath, input.content, { mode: 0o600, dirMode: 0o700, fsync: false })
      return {
        path: filePath,
        bytes: Buffer.byteLength(input.content, 'utf8'),
        lines: countLines(input.content),
      }
    },
  }
}

export function formatPromptSpillInstruction(input: {
  readonly kind: PromptSpillKind
  readonly entry: PromptSpillEntry
  readonly readToolHint: PromptReadToolHint
  readonly hasInlinePrefix: boolean
}): string {
  const { kind, entry, readToolHint, hasInlinePrefix } = input
  const readAction =
    readToolHint === 'run_code'
      ? `通过 run_code 调用 tools.read({ file_path: ${JSON.stringify(entry.path)}, offset: 1, limit: 400 }) 分段读取该文件`
      : `使用 read 工具（可配合 offset / limit 分段）读取 ${entry.path}`
  if (kind === 'system') {
    const scope = hasInlinePrefix ? '本系统提示词段落剩余内容' : '本系统提示词段落完整内容'
    return `[DSH 字节预算：${scope}（约 ${entry.bytes} 字节，共 ${entry.lines} 行）已完整保存到临时文件 ${entry.path}。在执行相关任务前，请${readAction}以获取剩余系统指令。]`
  }
  const previewNote = hasInlinePrefix ? `（上方仅保留开头预览）` : ``
  return `[DSH 字节预算：本条用户消息正文过长（原约 ${entry.bytes} 字节，共 ${entry.lines} 行），完整正文已保存到临时文件 ${entry.path}${previewNote}。请先${readAction}获取完整用户需求，再作答。]`
}
