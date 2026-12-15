/**
 * 插件托管的最小官方 CustomAgent 配置（agy 1.2.1+ / ACP 1.5+）。
 *
 * 背景（见 docs/claims.md #12、#43、#51、#54）：
 * - 官方 `agy acp` 默认 agent 暂不支持 `_meta.disableBuiltInTools`，会向每轮请求注入约 9,000 tokens
 *   的默认系统提示与 14+ 个内置原生工具（write_file/edit_file/run_command/search_web/swarm 等）；
 * - 通过在插件私有缓存目录下落盘声明 `excludeDefaultComponents: true` 的最小 `agent.md`，
 *   并以官方 `--add-dir <dir> --agent dsh-bridge` 启动 `agy acp`，可零侵入用户工作区地剔除
 *   全部默认提示段与写/执行/搜索/子智能体内置工具，仅保留 `read_file` 用于 Issue #13 场景回读
 *   `agy` 无条件落盘的 MCP 工具图片（`brain/<sessionId>/.system_generated/steps/<N>/media_*`）；
 * - 同时通过同目录 `hooks.json` 挂载官方 `PreToolUse` hook（`matcher: "read_file|view_file"`，
 *   输出 `{"decision":"force_ask"}`），强制所有原生 `read_file`/`view_file`（含工作区内文件与
 *   `brain` 目录）一律进入 ACP `session/request_permission`，统一由插件侧四重锁死的
 *   `matchOffloadedMediaRead` 审决，彻底消除免审旁路读取风险。
 * - 结合 `agy 1.5.27+` 对“无静态权限资源工具”生效的 `PreToolUse` 修复，额外为 `dsh-bridge`
 *   残余的 3 个内置工具（`manage_task` / `list_resources` / `read_resource`）挂载显式
 *   `{"decision":"deny"}` hook（上游 `CompileToolMatcher` 自动加 `\A(?:...)\z` 全串锚定，
 *   不会误伤 `mcp_dsh-tools_*` 桥工具）。
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomicIfChanged } from '../storage/atomic-fs.js'
import { resolveCacheDir } from './binary.js'

export const MANAGED_CUSTOM_AGENT_NAME = 'dsh-bridge'
export const MANAGED_CUSTOM_AGENT_DIRNAME = 'managed-agent'
/**
 * 托管 `PreToolUse` hook 超时上限（秒）。
 * `agy 1.5.25+` 起用户/工作区 `PreToolUse` hook 超时或异常将 fail-open 放行，
 * 放宽至 15 秒可在高负载/冷启动/杀软扫描抖动下避免误放行，正常执行仍为几十毫秒即返回。
 */
export const MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC = 15

export interface ManagedCustomAgentOptions {
  /** 是否在 `dsh-bridge` 中按需暴露原生 `generate_image`（Nano Banana）工具；默认 `false`。 */
  readonly enableNativeImageGeneration?: boolean
}

export function buildManagedCustomAgentMarkdown(options: ManagedCustomAgentOptions = {}): string {
  const tools = options.enableNativeImageGeneration === true ? ['read_file', 'generate_image'] : ['read_file']
  return [
    '---',
    `name: ${MANAGED_CUSTOM_AGENT_NAME}`,
    'description: Minimal DeepSeek Harness bridge agent with default prompt sections excluded and native tools strictly gated by PreToolUse hook',
    'mainAgent: true',
    'subagent: false',
    'excludeDefaultComponents: true',
    'inheritCustomizations: false',
    'inheritMcp: false',
    'tools:',
    ...tools.map((tool) => `  - ${tool}`),
    'hooks:',
    '  - ../../hooks.json',
    '---',
    'You are a helpful AI assistant operating inside DeepSeek Harness (DSH). Follow the session instructions and use only the tools declared in this session.',
    '',
  ].join('\n')
}

export const MANAGED_CUSTOM_AGENT_MARKDOWN = buildManagedCustomAgentMarkdown()

export const MANAGED_FORCE_ASK_HOOK_SCRIPT = 'process.stdout.write(\'{"decision":"force_ask"}\\n\')\n'

export const MANAGED_DENY_NATIVE_HOOK_SCRIPT =
  'process.stdout.write(\'{"decision":"deny","reason":"Native agy tool is disabled in DSH; use DSH session tools instead."}\\n\')\n'

/**
 * 按目标平台安全引用可执行文件路径用于 hooks.json 的 Shell 命令：
 * - POSIX（非 win32）：单引号包裹并把内部 `'` 转义为 `'\''`，彻底阻断 `$`/反引号/`\`/空格展开；
 * - Windows（win32）：双引号包裹且不把普通路径分隔符 `\` 或 UNC `\\server\share\node.exe` 翻倍，
 *   仅去除控制字符并按 Windows 规则转义引号前及尾部的反斜杠。
 */
export function quoteShellExecutable(execPath: string, platform: NodeJS.Platform = process.platform): string {
  const sanitized = execPath.replace(/[\0\r\n]/g, '')
  if (platform === 'win32') {
    const escaped = sanitized.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
    return `"${escaped}"`
  }
  return `'${sanitized.replace(/'/g, "'\\''")}'`
}

export function buildManagedHooksJson(
  nodeExecutable: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const quotedNode = quoteShellExecutable(nodeExecutable, platform)
  const payload = {
    'dsh-read-gate': {
      PreToolUse: [
        {
          matcher: 'read_file|view_file|generate_image',
          hooks: [
            {
              type: 'command',
              command: `${quotedNode} ./hooks/force-ask.mjs`,
              timeout: MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
            },
          ],
        },
        {
          matcher: 'manage_task|list_resources|read_resource',
          hooks: [
            {
              type: 'command',
              command: `${quotedNode} ./hooks/deny-native.mjs`,
              timeout: MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
            },
          ],
        },
      ],
    },
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

export interface ManagedCustomAgentProfile {
  /** 传给 `agy acp --add-dir` 的插件托管根目录（绝不落盘到用户项目目录）。 */
  readonly rootDir: string
  /** 传给 `agy acp --agent` 的自定义 Agent 名称。 */
  readonly agentName: string
  /** 实际落盘的 `agent.md` 绝对路径。 */
  readonly agentFile: string
  /** 实际落盘的 `hooks.json` 绝对路径。 */
  readonly hooksFile: string
  /** 实际落盘的 `force-ask.mjs` 绝对路径。 */
  readonly hookScriptFile: string
  /** 实际落盘的 `deny-native.mjs` 绝对路径。 */
  readonly denyHookScriptFile: string
}

/**
 * 幂等准备插件托管的最小 `agent.md` 与 `PreToolUse` `force_ask` hook：
 * - 位于 `<cacheDir>/managed-agent/.agents/` 下（目录权限 0700）；
 * - 若内容已一致则跳过写入，避免多余磁盘 I/O 与 mtime 抖动。
 */
export async function ensureManagedCustomAgent(
  cacheDir: string = resolveCacheDir(),
  nodeExecutable: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  options: ManagedCustomAgentOptions = {},
): Promise<ManagedCustomAgentProfile> {
  const rootDir = join(cacheDir, MANAGED_CUSTOM_AGENT_DIRNAME)
  const dotAgentsDir = join(rootDir, '.agents')
  const agentDir = join(dotAgentsDir, 'agents', MANAGED_CUSTOM_AGENT_NAME)
  const hooksDir = join(dotAgentsDir, 'hooks')
  const agentFile = join(agentDir, 'agent.md')
  const hooksFile = join(dotAgentsDir, 'hooks.json')
  const hookScriptFile = join(hooksDir, 'force-ask.mjs')
  const denyHookScriptFile = join(hooksDir, 'deny-native.mjs')

  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  await mkdir(hooksDir, { recursive: true, mode: 0o700 })
  await writeAtomicIfChanged(hookScriptFile, MANAGED_FORCE_ASK_HOOK_SCRIPT, 0o600)
  await writeAtomicIfChanged(denyHookScriptFile, MANAGED_DENY_NATIVE_HOOK_SCRIPT, 0o600)
  await writeAtomicIfChanged(hooksFile, buildManagedHooksJson(nodeExecutable, platform), 0o600)
  await writeAtomicIfChanged(agentFile, buildManagedCustomAgentMarkdown(options), 0o600)

  return {
    rootDir,
    agentName: MANAGED_CUSTOM_AGENT_NAME,
    agentFile,
    hooksFile,
    hookScriptFile,
    denyHookScriptFile,
  }
}
