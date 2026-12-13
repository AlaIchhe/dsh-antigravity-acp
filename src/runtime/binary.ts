/**
 * 官方 `agy` CLI 定位、启动参数构造与临时运行目录管理。
 *
 * 解析顺序：`config.agyCliPath` → 环境变量 `AGY_CLI_BIN` → `PATH` → 平台默认安装目录。
 * 不执行自动下载，找不到直接报 `AGY_BINARY_MISSING`。
 */
import { access, mkdir, rm } from 'node:fs/promises'
import { homedir as osHomedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { agyCliCandidates } from './agy-cli.js'

export const CACHE_SUBPATH = ['cache', 'antigravity-acp'] as const

export const AGY_BINARY_ERROR = {
  BINARY_MISSING: 'AGY_BINARY_MISSING',
  LOW_INTEGRITY: 'AGY_BINARY_LOW_INTEGRITY',
} as const

export class AgyBinaryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'AgyBinaryError'
  }
}

const DEFAULT_ACP_FLAGS = [
  '--disable-telemetry',
  '--include-default-customizations=false',
] as const

function hasFlag(args: readonly string[], names: readonly string[]): boolean {
  return args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`)))
}

export interface ResolveAgentArgsOptions {
  /** 可选：挂载插件托管的最小 CustomAgent（用户未显式传 `--agent` 时自动附加 `--add-dir` 与 `--agent`）。 */
  managedAgent?: {
    readonly rootDir: string
    readonly agentName: string
  }
  /**
   * 可选：把 `agy acp` 的 CLI 设置目录重定向到插件托管的隔离子目录
   * （屏蔽用户 `settings.json` 的 `permissions` / `toolPermission` 权限旁路，见 docs/claims.md #64）。
   * 需配合 `ensureIsolatedCliSettings` 先落盘隔离副本；未提供时不下发该 flag。
   */
  isolatedCliDir?: {
    readonly dirName: string
  }
}

/**
 * 构造 `agy acp` 启动参数：
 * - 若 `extraArgs` 首位已是 `acp` 则不重复拼接；
 * - 默认追加 `--disable-telemetry` 与 `--include-default-customizations=false`
 *   （关闭后台遥测与 Antigravity 内置 skill/定制注入，释放 customization 预算并避免提示词冲突）；
 * - 当提供 `options.managedAgent` 且用户未显式传入 `--agent` 时，自动附加
 *   `--add-dir <rootDir> --agent <agentName>` 以启用 `excludeDefaultComponents: true` 裁剪；
 * - 当提供 `options.isolatedCliDir` 且用户未显式传入 `--cli_dir_name` 时，附加
 *   `--cli_dir_name <dirName>` 以隔离 CLI 设置（`agy 1.5.30+`）；
 * - 若用户在 `extraArgs` 中已显式指定同名 flag，则尊重用户配置不覆盖。
 */
export function resolveAgentArgs(
  extraArgs?: readonly string[],
  options?: ResolveAgentArgsOptions,
): string[] {
  const extra = extraArgs ?? []
  const base = extra[0] === 'acp' ? [...extra] : ['acp', ...extra]
  const out = [...base]
  if (!hasFlag(base, ['--disable-telemetry', '--disable_telemetry'])) {
    out.push(DEFAULT_ACP_FLAGS[0])
  }
  if (!hasFlag(base, ['--include-default-customizations'])) {
    out.push(DEFAULT_ACP_FLAGS[1])
  }
  if (options?.managedAgent && !hasFlag(base, ['--agent'])) {
    out.push('--add-dir', options.managedAgent.rootDir, '--agent', options.managedAgent.agentName)
  }
  if (options?.isolatedCliDir && !hasFlag(base, ['--cli_dir_name'])) {
    out.push('--cli_dir_name', options.isolatedCliDir.dirName)
  }
  return out
}

/** 数据缓存目录（模型目录缓存、会话映射等非可执行文件）。 */
export function resolveCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  return join(dshHome, ...CACHE_SUBPATH)
}

export interface RuntimeDirectory {
  root: string
  tmpDir: string
}

export async function createRuntimeDirectory(baseDir = tmpdir()): Promise<RuntimeDirectory> {
  const root = join(baseDir, `agy-acp-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const tmpDir = join(root, 'tmp')
  await mkdir(tmpDir, { recursive: true, mode: 0o700 })
  return { root, tmpDir }
}

export async function releaseRuntimeDirectory(directory: RuntimeDirectory): Promise<void> {
  await rm(directory.root, { recursive: true, force: true })
}

export interface AgentBinaryResolution {
  executablePath: string
  source: 'config' | 'cli'
}

export interface AgentBinaryOptions {
  cliPath?: string
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  platform?: NodeJS.Platform
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function ensureAgentBinary(options: AgentBinaryOptions = {}): Promise<AgentBinaryResolution> {
  const env = options.env ?? process.env
  const home = options.home ?? osHomedir()
  const platform = options.platform ?? process.platform

  if (options.cliPath && options.cliPath.trim().length > 0) {
    const candidate = options.cliPath.trim()
    if (!(await fileExists(candidate))) {
      throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `config.agyCliPath 不存在: ${candidate}`)
    }
    return { executablePath: resolve(candidate), source: 'config' }
  }

  for (const candidate of agyCliCandidates(env, home, undefined, platform)) {
    if (await fileExists(candidate)) {
      return { executablePath: resolve(candidate), source: 'cli' }
    }
  }

  throw new AgyBinaryError(
    AGY_BINARY_ERROR.BINARY_MISSING,
    '未找到官方 agy CLI（未配置 agyCliPath / AGY_CLI_BIN，且未在 PATH 或默认目录找到 agy；可在设置页点击「安装官方 CLI」）。',
  )
}
