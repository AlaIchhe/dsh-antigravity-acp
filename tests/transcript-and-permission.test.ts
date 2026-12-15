/**
 * transcript / prompt-blocks / permission / media-path-guard 单元测试。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { isDirectUserRequest as isDirectFromShim } from '../src/session/message-source.js'
import {
  describePermissionRequest,
  extractAutoReviewMeta,
  hasUnsafePathSyntax,
  isBridgeMcpToolCallUpdate,
  matchOffloadedMediaRead,
  parsePermissionHandoff,
  stripFileScheme,
} from '../src/session/permission.js'
import {
  buildCompactionDeltaPrompt,
  buildFullPrompt,
  buildMidTurnHostContent,
  buildToolResultContent,
  COMPACTION_SCOPE_OPEN,
  CURRENT_REQUEST_OPEN,
  HISTORY_OPEN,
  isDirectUserRequest,
  MID_TURN_EVENTS_OPEN,
  OFFLOADED_MEDIA_HINT_TEXT,
} from '../src/session/transcript.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeAssistantMessage(text: string): RequestMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
  } as unknown as RequestMessage
}

function makePermRequest(overrides: Partial<RequestPermissionRequest> = {}): RequestPermissionRequest {
  return {
    sessionId: 'sess-1',
    toolCall: {
      toolCallId: 'tc-1',
      name: 'mcp_dsh-tools_bash',
      kind: 'execute',
      rawInput: { command: 'ls', description: 'list files' },
    },
    options: [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
    ],
    ...overrides,
  } as RequestPermissionRequest
}

describe('transcript & prompt-blocks', () => {
  it('distinguishes direct user requests (user/goal/schedule/im/webhook) from host notifications and non-user roles', () => {
    expect(isDirectFromShim).toBe(isDirectUserRequest)

    const directKinds = [undefined, 'user', 'goal', 'schedule', 'im', 'webhook'] as const
    for (const kind of directKinds) {
      const msg = {
        role: 'user',
        content: [{ type: 'text', text: 'hi' }],
        ...(kind ? { source: { kind } } : {}),
      } as unknown as RequestMessage
      expect(isDirectUserRequest(msg)).toBe(true)
    }

    const nonDirectHost = {
      role: 'user',
      content: [{ type: 'text', text: 'subagent done' }],
      source: { kind: 'subagent-report' },
    } as unknown as RequestMessage
    expect(isDirectUserRequest(nonDirectHost)).toBe(false)

    expect(isDirectUserRequest(makeAssistantMessage('ok'))).toBe(false)
  })

  it('builds full prompt with tool policy, tool signatures, history notice, current request, and inline images', async () => {
    const tools: ToolSchema[] = [
      {
        name: 'read',
        description: 'Read a file.',
        parameters: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ]
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const messages: RequestMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'old turn' }] },
      makeAssistantMessage('old reply'),
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect image' },
          {
            type: 'image',
            attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.byteLength },
          },
        ],
      } as unknown as RequestMessage,
    ]

    const blocks = await buildFullPrompt('You are helpful.', messages, tools, {
      supported: true,
      readImage: async (ref) => ({ ref, data: pngBytes }),
    })

    const texts = blocks.filter((b) => b.type === 'text').map((b) => b.text)
    expect(texts[0]).toContain('<dsh-system>You are helpful.</dsh-system>')
    expect(texts.some((t) => t.includes('<dsh-tool-signatures>'))).toBe(true)
    expect(texts.some((t) => t.includes(HISTORY_OPEN))).toBe(true)
    expect(texts.at(-1)).toContain(CURRENT_REQUEST_OPEN)
    expect(texts.at(-1)).toContain('inspect image')

    const imgBlock = blocks.find((b) => b.type === 'image')
    expect(imgBlock).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from(pngBytes).toString('base64'),
    })
  })

  it('builds compaction delta prompt with scope anchor when prefix is truncated, and tool/mid-turn image hints', async () => {
    const compactionBlocks = await buildCompactionDeltaPrompt(
      [
        { role: 'user', content: [{ type: 'text', text: 'first question' }] },
        makeAssistantMessage('cutoff answer'),
        { role: 'user', content: [{ type: 'text', text: 'summarize now' }] },
      ],
      { supported: false, sourceSentCount: 5 },
    )
    expect(compactionBlocks[0]).toMatchObject({ type: 'text' })
    expect((compactionBlocks[0] as { type: 'text'; text: string }).text).toContain(COMPACTION_SCOPE_OPEN)
    expect((compactionBlocks[0] as { type: 'text'; text: string }).text).toContain('cutoff answer')

    const bytes = new Uint8Array([1, 2, 3])
    const toolContent = await buildToolResultContent(
      [
        { type: 'text', text: 'screenshot ready' },
        {
          type: 'image',
          attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 3 },
        } as unknown as RequestMessage['content'][number],
      ],
      { supported: true, readImage: async (ref) => ({ ref, data: bytes }) },
    )
    expect(toolContent.some((b) => b.type === 'image')).toBe(true)
    expect(toolContent.at(-1)).toEqual({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })

    const midTurn = await buildMidTurnHostContent(
      [{ role: 'user', content: [{ type: 'text', text: 'worker finished' }] }],
      { supported: false },
    )
    expect(midTurn).toHaveLength(1)
    expect((midTurn[0] as { type: 'text'; text: string }).text).toContain(MID_TURN_EVENTS_OPEN)
    expect((midTurn[0] as { type: 'text'; text: string }).text).toContain('worker finished')
  })
})

describe('permission handoff & diagnostics', () => {
  const tools: ToolSchema[] = [
    {
      name: 'bash',
      description: 'Run shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  ]

  it('matches direct, hashed-scope, and title fallback bridge tool names while rejecting mismatched sessions', () => {
    const direct = parsePermissionHandoff(makePermRequest(), {
      sessionId: 'sess-1',
      serverName: 'dsh-tools',
      tools,
    })
    expect(direct).toEqual({ name: 'bash', arguments: JSON.stringify({ command: 'ls', description: 'list files' }) })

    const hashed = parsePermissionHandoff(
      makePermRequest({
        toolCall: { toolCallId: 'tc-2', name: 'mcp_dsh-tools_a1b2c3d4_bash', rawInput: { command: 'pwd' } },
      }),
      { sessionId: 'sess-1', serverName: 'dsh-tools', tools },
    )
    expect(hashed).toEqual({ name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) })

    const titleFallback = parsePermissionHandoff(
      makePermRequest({
        toolCall: { toolCallId: 'tc-3', title: 'Run mcp_dsh-tools_deadbeef_bash', rawInput: { command: 'id' } },
      }),
      { sessionId: 'sess-1', serverName: 'dsh-tools', tools },
    )
    expect(titleFallback).toEqual({ name: 'bash', arguments: JSON.stringify({ command: 'id' }) })

    const wrongSession = parsePermissionHandoff(makePermRequest({ sessionId: 'sess-other' }), {
      sessionId: 'sess-1',
      serverName: 'dsh-tools',
      tools,
    })
    expect(wrongSession).toBeUndefined()
  })

  it('recognizes bridge MCP updates and produces fixed-vocabulary redacted diagnostics with autoReview metadata', () => {
    expect(isBridgeMcpToolCallUpdate({ name: 'mcp_dsh-tools_read' }, 'dsh-tools')).toBe(true)
    expect(isBridgeMcpToolCallUpdate({ title: 'Run mcp_dsh-tools_read' }, 'dsh-tools')).toBe(true)
    expect(isBridgeMcpToolCallUpdate({ name: 'read_file' }, 'dsh-tools')).toBe(false)

    const diag = describePermissionRequest(
      makePermRequest({
        toolCall: {
          toolCallId: 'tc-4',
          name: 'mcp_dsh-tools_bash',
          kind: 'execute',
          title: 'Run secret command',
          rawInput: { command: 'echo top-secret' },
          _meta: {
            antigravity: {
              autoReview: {
                decision: 'escalated',
                mode: 'auto',
                trigger: { type: 'shell', detail: 'destructive command' },
              },
            },
          },
        },
      }),
      { sessionId: 'sess-1', serverName: 'dsh-tools', toolNames: ['bash'] },
    )
    expect(diag).toEqual({
      sessionMatches: true,
      programmaticName: 'bridge-mcp',
      kind: 'execute',
      titlePresent: true,
      metaPresent: true,
      autoReview: {
        decision: 'escalated',
        mode: 'auto',
        trigger: { type: 'shell', detail: 'destructive command' },
      },
      inputShape: 'object',
      options: ['allow_once', 'reject_once'],
    })
    expect(JSON.stringify(diag)).not.toContain('top-secret')
    expect(extractAutoReviewMeta({ antigravity: { autoReview: {} } })).toBeUndefined()
  })
})

describe('media-path-guard (Issue #13 offloaded image whitelist)', () => {
  it('validates file:// URIs and rejects unsafe Windows/traversal/ADS path syntax', () => {
    expect(stripFileScheme('file:///tmp/brain/s1/.system_generated/steps/1/media_0.png')).toBe(
      '/tmp/brain/s1/.system_generated/steps/1/media_0.png',
    )
    expect(stripFileScheme('file://C:/Users/me/brain/s1/.system_generated/steps/1/media_0.png')).toBeUndefined()
    expect(stripFileScheme('file://evil.example/share/media_0.png')).toBeUndefined()
    expect(stripFileScheme('/tmp/bad\x00path.png')).toBeUndefined()

    expect(hasUnsafePathSyntax('/tmp/brain/../escape/media_0.png')).toBe(true)
    expect(hasUnsafePathSyntax('/tmp/media_0.png:stream')).toBe(true)
    expect(hasUnsafePathSyntax('\\\\?\\C:\\media_0.png')).toBe(true)
    expect(hasUnsafePathSyntax('/tmp/brain/s1/.system_generated/steps/1/media_0.png')).toBe(false)
  })

  it('allows valid offloaded media reads inside allowedBrainRoots and blocks symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-media-guard-'))
    const outside = mkdtempSync(join(tmpdir(), 'agy-media-out-'))
    tempDirs.push(root, outside)

    const brainRoot = join(root, 'brain')
    const stepsDir = join(brainRoot, 'sess-1', '.system_generated', 'steps', '3')
    mkdirSync(stepsDir, { recursive: true })
    const validFile = join(stepsDir, 'media_0.png')
    writeFileSync(validFile, 'png')

    const outsideFile = join(outside, 'secret.png')
    writeFileSync(outsideFile, 'secret')
    const escapeLink = join(stepsDir, 'media_1.png')
    symlinkSync(outsideFile, escapeLink)

    const okReq = makePermRequest({
      toolCall: {
        toolCallId: 'tc-img-ok',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: `file://${validFile}` },
      },
    })
    expect(
      matchOffloadedMediaRead(okReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBe(validFile)

    // Without delivered image -> denied
    expect(
      matchOffloadedMediaRead(okReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: false,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()

    // Symlink escaping brainRoot -> denied
    const linkReq = makePermRequest({
      toolCall: {
        toolCallId: 'tc-img-link',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: escapeLink },
      },
    })
    expect(
      matchOffloadedMediaRead(linkReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()
  })
})
