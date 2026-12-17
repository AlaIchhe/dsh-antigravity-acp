/**
 * ACP 子进程 stdio 帧流封装与进程启动桥接。
 *
 * 进程启动不在此文件内触碰 child_process：所有子进程均经宿主注入的
 * `ctx.subprocess`（`SubprocessRuntime`）启动，stdout 经有界帧检查后交由
 * `@agentclientprotocol/sdk` 的 `ndJsonStream` 编解码。
 */
import { dirname } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { buildSubprocessEnv, DEFAULT_ACP_AUTO_COMPACT_OVERRIDE } from '../runtime/process-env.js'
import type { LaunchAcpAgentOptions, OfficialAgentEnvOptions, Stream } from './acp-types.js'
import { AGY_LINK_ERROR, AgentLinkError, readPackageVersion } from './acp-types.js'

export { readPackageVersion }

/**
 * ACP 单帧上限（字节）。
 *
 * 对端若吐出一条永远不换行的超长行（畸形输出、二进制垃圾、被劫持的 stdout），
 * SDK 的行缓冲没有上限，内存会一路涨到宿主被杀。这里设一个远大于任何合法
 * 消息的上限（对齐社区 magpie / agy bridge 的 64 MiB 口径），超限即按协议
 * 违规让链路失败——有界 + 可诊断，而不是静默无界增长。
 */
export const ACP_MAX_FRAME_BYTES = 64 * 1024 * 1024

/** 构造单帧超限的协议违规错误，供流边界与测试复用。 */
export function createFrameLimitError(limitBytes: number): AgentLinkError {
  return new AgentLinkError(
    AGY_LINK_ERROR.PROTOCOL_VIOLATION,
    `ACP 单帧超过上限（>${String(limitBytes)} 字节），判定协议违规并关闭链路`,
  )
}

/**
 * 按 `\n` 统计当前未完成帧的累计长度，超限时让流报错（调用方据此关闭链路）。
 * `limitBytes` 可注入：生产用 {@link ACP_MAX_FRAME_BYTES}，测试用小上限验证边界。
 */
export function boundedFrameStream(
  source: ReadableStream<Uint8Array>,
  limitBytes: number = ACP_MAX_FRAME_BYTES,
): ReadableStream<Uint8Array> {
  let pending = 0
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        let frameStart = 0
        for (let index = 0; index < chunk.byteLength; index += 1) {
          if (chunk[index] !== 0x0a) continue
          if (pending + (index - frameStart) > limitBytes) {
            controller.error(createFrameLimitError(limitBytes))
            return
          }
          frameStart = index + 1
          pending = 0
        }
        pending += chunk.byteLength - frameStart
        if (pending > limitBytes) {
          controller.error(createFrameLimitError(limitBytes))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
}

/** 把由 ctx.subprocess 启动的子进程 stdio 包装成 ACP JSON-RPC 双向流。 */
export function agentStreamFromSubprocess(handle: SubprocessHandle): Stream {
  if (!handle.stdin || !handle.stdout) {
    throw new AgentLinkError(
      AGY_LINK_ERROR.LAUNCH_FAILED,
      '子进程 stdio 不完整（需要 stdin/stdout 均为 pipe），无法建立 ACP 链路',
    )
  }
  const stdinWeb = Writable.toWeb(handle.stdin) as WritableStream<Uint8Array>
  const stdoutWeb = boundedFrameStream(Readable.toWeb(handle.stdout) as ReadableStream<Uint8Array>)
  return ndJsonStream(stdinWeb, stdoutWeb)
}

/** 委托统一子进程环境构造（供 ACP server 使用）。 */
export function officialAgentEnv(options: OfficialAgentEnvOptions): NodeJS.ProcessEnv {
  return buildSubprocessEnv(options)
}

/** 经 ctx.subprocess 启动官方 ACP server（本文件不触碰 child_process）。 */
export function launchAcpAgent(subprocess: SubprocessRuntime, options: LaunchAcpAgentOptions): SubprocessHandle {
  const executable = options.executable
  const binaryDir = dirname(executable)
  // 官方 zip 带 sibling（如 localharness_external.exe）。cwd 必须是二进制目录，
  // 否则 Windows 上进程立刻退出，stdout EOF，上层只会看到「ACP 链路已关闭」。
  const cwd = options.cwd ?? binaryDir
  // `homeDir` 路径由 `buildSubprocessEnv` 的 `isolatedHomeEnv` 自动开启文件凭据隔离，
  // 仅在未指定 `homeDir` 且显式请求时才单独透传 `forceFileTokenStorage`。
  const isolationEnv = options.homeDir
    ? { homeDir: options.homeDir }
    : options.forceFileTokenStorage
      ? { forceFileTokenStorage: true }
      : {}
  return subprocess.spawn({
    argv: [executable, ...(options.extraArgs ?? [])],
    cwd,
    env: officialAgentEnv({
      binaryDir,
      tmpDir: options.tmpDir,
      proxy: options.proxy,
      ...(options.otel ? { otel: options.otel } : {}),
      disableAutoUpdate: true,
      autoCompactOverride: options.autoCompactOverride ?? DEFAULT_ACP_AUTO_COMPACT_OVERRIDE,
      ...isolationEnv,
    }),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
    graceMs: 5_000,
    signal: options.signal,
  })
}
