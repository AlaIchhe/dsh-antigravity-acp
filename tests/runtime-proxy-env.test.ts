/**
 * runtime/proxy、process-env、binary、agy-cli 测试：零 mock fetch / 零 mock undici。
 * 代理路由用真实本地 HTTP 服务器 + 真实 undici ProxyAgent 验证；
 * `agy models` 解析除离线断言外，实机环境也直跑真实 `agy models`。
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import {
  ProxyConfigError,
  ambientProxyEnv,
  buildProxyEnv,
  createLiveProxiedFetch,
  createProxiedFetch,
  matchesBypass,
  normalizeProxyUrl,
  resolveHttpsProxy,
} from '../src/runtime/proxy.js'
import { buildSubprocessEnv, isolatedHomeEnv } from '../src/runtime/process-env.js'
import {
  AGY_BINARY_ERROR,
  ensureAgentBinary,
  resolveAgentArgs,
} from '../src/runtime/binary.js'
import {
  MANAGED_CUSTOM_AGENT_MARKDOWN,
  MANAGED_CUSTOM_AGENT_NAME,
  buildManagedHooksJson,
  ensureManagedCustomAgent,
  quoteShellExecutable,
} from '../src/runtime/custom-agent.js'
import {
  agyCliCandidates,
  createEphemeralConversationCleaner,
  createSubprocessCliRun,
  fetchAgyModels,
  foldCliModelFamilies,
  parseAgyModels,
  parseAgyUsage,
} from '../src/runtime/agy-cli.js'
import { createRealSubprocessRuntime, REAL_AGY_BIN, REAL_TESTS_ENABLED } from './helpers/real-env.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('runtime/proxy, process-env, binary, agy-cli', () => {
  it('normalizes proxy URLs, preserves loopback bypass, and routes via real undici ProxyAgent', async () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(() => normalizeProxyUrl('ftp://127.0.0.1:21')).toThrow(ProxyConfigError)
    expect(matchesBypass('127.0.0.1', 'localhost,127.0.0.1,::1')).toBe(true)
    expect(matchesBypass('api.internal', '*.internal,localhost')).toBe(true)
    expect(matchesBypass('google.com', '*.internal,localhost')).toBe(false)

    const env = buildProxyEnv({ url: 'http://127.0.0.1:7890' })
    expect(env?.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env?.NO_PROXY).toContain('127.0.0.1')
    expect(ambientProxyEnv({ HTTPS_PROXY: 'http://proxy.local:8080' })?.https_proxy).toBe('http://proxy.local:8080')
    expect(resolveHttpsProxy(undefined, { HTTPS_PROXY: 'http://proxy.local:8080' })?.url).toBe('http://proxy.local:8080')

    // 真实本地目标 HTTP 服务器 + 真实本地 HTTP 代理服务器 + 真实 undici ProxyAgent
    const targetHits: string[] = []
    const proxyHits: string[] = []
    const targetServer = createServer((req, res) => {
      targetHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('direct-target')
    })
    const proxyServer = createServer((req, res) => {
      proxyHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('via-real-proxy')
    })

    await Promise.all([
      new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', () => r())),
      new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r())),
    ])

    const targetPort = (targetServer.address() as AddressInfo).port
    const proxyPort = (proxyServer.address() as AddressInfo).port
    const proxyUrl = `http://127.0.0.1:${proxyPort}`

    const pf = createProxiedFetch({ url: proxyUrl, bypass: 'localhost,127.0.0.1,::1' })
    const live = createLiveProxiedFetch(() => ({ url: proxyUrl, bypass: 'localhost,127.0.0.1,::1' }))
    try {
      // loopback 必须绕过代理直连目标
      const directResp = await pf(`http://127.0.0.1:${targetPort}/mcp`)
      expect(await directResp.text()).toBe('direct-target')
      expect(targetHits).toEqual(['/mcp'])
      expect(proxyHits).toHaveLength(0)

      // 非 loopback 必须走真实 undici ProxyAgent 到达本地代理服务器
      const proxiedResp = await live('http://example.invalid/check')
      expect(await proxiedResp.text()).toBe('via-real-proxy')
      expect(proxyHits).toEqual(['http://example.invalid/check'])
    } finally {
      await pf.close()
      await live.close()
      await Promise.all([
        new Promise<void>((r) => targetServer.close(() => r())),
        new Promise<void>((r) => proxyServer.close(() => r())),
      ])
    }
  })

  it('builds minimal scrubbed subprocess env with isolated home and proxy precedence', () => {
    const winHome = isolatedHomeEnv('C:\\Users\\alice', 'win32')
    expect(winHome.USERPROFILE).toBe('C:\\Users\\alice')
    expect(winHome.HOMEDRIVE).toBe('C:')
    expect(winHome.HOMEPATH).toBe('\\Users\\alice')
    expect(winHome.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()

    const env = buildSubprocessEnv({
      binaryDir: '/opt/agy',
      tmpDir: '/tmp/run1',
      homeDir: '/accounts/acc1',
      disableAutoUpdate: true,
      proxy: { url: 'http://127.0.0.1:7890' },
      parent: { PATH: '/usr/bin', DSH_SECRET: 'must-not-leak', HTTPS_PROXY: 'http://old:8080' },
      platform: 'linux',
    })
    expect(env.DSH_SECRET).toBeUndefined()
    expect(env.GEMINI_CLI_HOME).toBeUndefined()
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(env.ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP).toBe('true')
    expect(env.HOME).toBe('/accounts/acc1')
    expect(env.TMPDIR).toBe('/tmp/run1')
    expect(env.PATH?.startsWith('/opt/agy:')).toBe(true)
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')

    // P2 #12: Windows 下对 parent 做大小写无关查找（含 Path），规范到标准键名且不出现重复大小写键
    const winEnv = buildSubprocessEnv({
      binaryDir: 'C:\\agy\\bin',
      parent: {
        Path: 'C:\\Windows\\System32;C:\\Windows',
        SYSTEMROOT: 'D:\\Windows',
        COMSPEC: 'D:\\Windows\\System32\\cmd.exe',
        WINDIR: 'D:\\Windows',
        DSH_INTERNAL: 'drop-me',
      },
      platform: 'win32',
    })
    expect(winEnv.PATH).toBe('C:\\agy\\bin;C:\\Windows\\System32;C:\\Windows')
    expect(winEnv.Path).toBeUndefined()
    expect(winEnv.SystemRoot).toBe('D:\\Windows')
    expect(winEnv.SYSTEMROOT).toBeUndefined()
    expect(winEnv.ComSpec).toBe('D:\\Windows\\System32\\cmd.exe')
    expect(winEnv.COMSPEC).toBeUndefined()
    expect(winEnv.windir).toBe('D:\\Windows')
    expect(winEnv.WINDIR).toBeUndefined()
    expect(winEnv.DSH_INTERNAL).toBeUndefined()
    const lowerKeys = Object.keys(winEnv).map((k) => k.toLowerCase())
    expect(new Set(lowerKeys).size).toBe(lowerKeys.length)

    // P2 #12: 显式传入空白 proxy.url 时正确回退宿主环境代理
    const blankProxyFallback = buildSubprocessEnv({
      proxy: { url: '   ' },
      parent: { HTTPS_PROXY: 'http://host-proxy.local:8080' },
      platform: 'linux',
    })
    expect(blankProxyFallback.HTTPS_PROXY).toBe('http://host-proxy.local:8080')
    expect(blankProxyFallback.https_proxy).toBe('http://host-proxy.local:8080')
  })

  it('P2 #8: quoteShellExecutable and buildManagedHooksJson quote POSIX special chars and Windows UNC paths safely', () => {
    // POSIX：单引号包裹并转义内部单引号，彻底阻断 $ / 反引号 / 反斜杠 / 空格展开
    const posixExec = "/opt/my $HOME/a'b `id`\\c/node"
    expect(quoteShellExecutable(posixExec, 'linux')).toBe("'/opt/my $HOME/a'\\''b `id`\\c/node'")
    expect(quoteShellExecutable(posixExec, 'darwin')).toBe("'/opt/my $HOME/a'\\''b `id`\\c/node'")
    const posixHooks = JSON.parse(buildManagedHooksJson(posixExec, 'linux')) as {
      'dsh-read-gate': { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    expect(posixHooks['dsh-read-gate'].PreToolUse[0]!.hooks[0]!.command)
      .toBe("'/opt/my $HOME/a'\\''b `id`\\c/node' ./hooks/force-ask.mjs")
    expect(posixHooks['dsh-read-gate'].PreToolUse[1]!.hooks[0]!.command)
      .toBe("'/opt/my $HOME/a'\\''b `id`\\c/node' ./hooks/deny-native.mjs")

    // Windows：双引号包裹，不把普通 \ 或 UNC \\server\share\node.exe 翻倍，仅转义引号前/尾部反斜杠并去除控制字符
    expect(quoteShellExecutable('C:\\Program Files\\nodejs\\node.exe', 'win32'))
      .toBe('"C:\\Program Files\\nodejs\\node.exe"')
    expect(quoteShellExecutable('\\\\server\\share\\nodejs\\node.exe', 'win32'))
      .toBe('"\\\\server\\share\\nodejs\\node.exe"')
    expect(quoteShellExecutable('C:\\dir\\a"b\\node.exe\r\n', 'win32'))
      .toBe('"C:\\dir\\a\\"b\\node.exe"')
    expect(quoteShellExecutable('C:\\dir\\trailing\\', 'win32'))
      .toBe('"C:\\dir\\trailing\\\\"')
    const winHooks = JSON.parse(buildManagedHooksJson('\\\\server\\share\\node.exe', 'win32')) as {
      'dsh-read-gate': { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    expect(winHooks['dsh-read-gate'].PreToolUse[0]!.hooks[0]!.command)
      .toBe('"\\\\server\\share\\node.exe" ./hooks/force-ask.mjs')
  })

  it('locates official agy CLI from config.agyCliPath, AGY_CLI_BIN, PATH, and default install dirs without downloading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-bin-'))
    tempDirs.push(dir)

    // PATH / 默认目录均无 agy 时明确报错
    await expect(
      ensureAgentBinary({ platform: 'linux', env: {}, home: dir }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BINARY_MISSING })

    // 默认安装目录（~/.local/bin/agy）存在时自动发现
    const localBinDir = join(dir, '.local', 'bin')
    mkdirSync(localBinDir, { recursive: true })
    const localAgy = join(localBinDir, 'agy')
    writeFileSync(localAgy, '#!/bin/sh\n')
    const fromDefaultCli = await ensureAgentBinary({
      platform: 'linux',
      env: {},
      home: dir,
    })
    expect(fromDefaultCli).toEqual({ executablePath: localAgy, source: 'cli' })

    // PATH 中的 agy 优先于默认安装目录
    const pathBinDir = join(dir, 'path-bin')
    mkdirSync(pathBinDir, { recursive: true })
    const pathAgy = join(pathBinDir, 'agy')
    writeFileSync(pathAgy, '#!/bin/sh\n')
    const fromPathCli = await ensureAgentBinary({
      platform: 'linux',
      env: { PATH: pathBinDir },
      home: dir,
    })
    expect(fromPathCli).toEqual({ executablePath: pathAgy, source: 'cli' })

    // AGY_CLI_BIN 优先于 PATH
    const envAgy = join(dir, 'env-dir', 'agy')
    mkdirSync(join(dir, 'env-dir'), { recursive: true })
    writeFileSync(envAgy, '#!/bin/sh\n')
    const fromEnvCli = await ensureAgentBinary({
      platform: 'darwin',
      env: { AGY_CLI_BIN: envAgy, PATH: pathBinDir },
      home: dir,
    })
    expect(fromEnvCli).toEqual({ executablePath: envAgy, source: 'cli' })

    // 显式 cliPath（对应 config.agyCliPath）优先于 AGY_CLI_BIN / PATH
    const customAgy = join(dir, 'custom-dir', 'agy')
    mkdirSync(join(dir, 'custom-dir'), { recursive: true })
    writeFileSync(customAgy, '#!/bin/sh\n')
    const fromCliPath = await ensureAgentBinary({
      cliPath: customAgy,
      platform: 'linux',
      env: { AGY_CLI_BIN: envAgy, PATH: pathBinDir },
      home: dir,
    })
    expect(fromCliPath).toEqual({ executablePath: customAgy, source: 'config' })

    // 显式 cliPath 不存在时报错而非静默回退
    await expect(
      ensureAgentBinary({ cliPath: join(dir, 'missing-agy'), env: { PATH: pathBinDir }, home: dir }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BINARY_MISSING })

    // 统一 agy CLI 启动参数自动补 acp、关闭遥测与默认定制，且尊重用户显式覆盖
    expect(resolveAgentArgs()).toEqual(['acp', '--disable-telemetry', '--include-default-customizations=false'])
    expect(resolveAgentArgs(['--disable-telemetry'])).toEqual(['acp', '--disable-telemetry', '--include-default-customizations=false'])
    expect(resolveAgentArgs(['acp', '--disable-telemetry'])).toEqual(['acp', '--disable-telemetry', '--include-default-customizations=false'])
    expect(resolveAgentArgs(['--include-default-customizations=true'])).toEqual([
      'acp',
      '--include-default-customizations=true',
      '--disable-telemetry',
    ])

    // 托管 CustomAgent：幂等写入缓存目录（含 read_file force_ask 与残余内置工具 deny hook），未显式传 --agent 时自动注入 --add-dir / --agent，显式传入时完全尊重用户覆盖
    const managed = await ensureManagedCustomAgent(dir)
    expect(managed.agentName).toBe(MANAGED_CUSTOM_AGENT_NAME)
    expect(readFileSync(managed.agentFile, 'utf8')).toBe(MANAGED_CUSTOM_AGENT_MARKDOWN)
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('excludeDefaultComponents: true')
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('- read_file')
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('- ../../hooks.json')
    expect(JSON.parse(readFileSync(managed.hooksFile, 'utf8'))).toMatchObject({
      'dsh-read-gate': {
        PreToolUse: [
          { matcher: 'read_file|view_file' },
          { matcher: 'manage_task|list_resources|read_resource' },
        ],
      },
    })
    expect(readFileSync(managed.hookScriptFile, 'utf8')).toContain('force_ask')
    expect(readFileSync(managed.denyHookScriptFile, 'utf8')).toContain('"decision":"deny"')
    const managedAgain = await ensureManagedCustomAgent(dir)
    expect(managedAgain).toEqual(managed)

    expect(resolveAgentArgs([], { managedAgent: managed })).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--add-dir',
      managed.rootDir,
      '--agent',
      MANAGED_CUSTOM_AGENT_NAME,
    ])
    expect(resolveAgentArgs(['--agent', 'custom-user'], { managedAgent: managed })).toEqual([
      'acp',
      '--agent',
      'custom-user',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])
    expect(resolveAgentArgs(['--agent=default'], { managedAgent: managed })).toEqual([
      'acp',
      '--agent=default',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])
  })

  it('parses agy CLI models with per-family tiers and usage cleanly', () => {
    expect(agyCliCandidates({ PATH: '/usr/local/bin' }, '/home/u', undefined, 'linux')[0]).toBe('/usr/local/bin/agy')

    const rawModels = parseAgyModels([
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
      'claude-opus-5-5-max\tClaude Opus 5.5 (Max)',
      'gpt-oss-120b\tGPT OSS',
      'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    ].join('\n'))
    expect(foldCliModelFamilies(rawModels)).toEqual([
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'high', 'max'] },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['high', 'xhigh'] },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', tiers: [] },
    ])

    const usage = parseAgyUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          plan_name: 'Google AI Pro',
          groups: [{
            group_id: 'grp_gemini',
            display_name: 'Gemini Models',
            models: ['gemini-4-neon'],
            buckets: [
              { window: '5h', remaining_fraction: 0.75, disabled: false },
              { window: 'weekly', name: 'Counted Bucket', remaining_amount: 12, disabled: false },
              { window: 'daily', name: 'Zero Counted', remaining_amount: 0, disabled: false },
              { window: 'missing', name: 'Missing Bucket', remaining_amount: -5, disabled: false },
            ],
          }],
        },
      },
    })
    expect(usage.plan).toBe('Google AI Pro')
    expect(usage.groups[0]?.id).toBe('grp_gemini')
    expect(usage.groups[0]?.models).toEqual(['gemini-4-neon'])
    expect(usage.groups[0]?.buckets[0]?.remainingPct).toBe(75)
    expect(usage.groups[0]?.buckets[0]?.remainingAmount).toBeUndefined()
    expect(usage.groups[0]?.buckets[1]?.remainingFraction).toBeUndefined()
    expect(usage.groups[0]?.buckets[1]?.remainingPct).toBeUndefined()
    expect(usage.groups[0]?.buckets[1]?.remainingAmount).toBe(12)
    expect(usage.groups[0]?.buckets[2]?.remainingAmount).toBe(0)
    expect(usage.groups[0]?.buckets[3]?.remainingFraction).toBeUndefined()
    expect(usage.groups[0]?.buckets[3]?.remainingAmount).toBeUndefined()
  })

  it('createEphemeralConversationCleaner batches per-homeDir ids, serializes runs, and cancels timers on dispose', async () => {
    const calls: Array<{ argv: readonly string[]; homeDir?: string }> = []
    let activeRuns = 0
    let maxConcurrent = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })
    let firstEntered!: () => void
    const firstEnteredPromise = new Promise<void>((r) => { firstEntered = r })

    const cleaner = createEphemeralConversationCleaner({
      resolveCliPath: () => '/usr/local/bin/agy',
      debounceMs: 15,
      run: async ({ argv, homeDir }) => {
        calls.push({ argv, homeDir })
        activeRuns += 1
        maxConcurrent = Math.max(maxConcurrent, activeRuns)
        try {
          if (calls.length === 1) {
            firstEntered()
            await firstGate
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        } finally {
          activeRuns -= 1
        }
      },
    })

    // 1. 同 homeDir 的多条一次性会话应合并为一次 clean --yes id1 id2 id3
    cleaner.enqueue('ephem-0001', '/tmp/acc-a')
    cleaner.enqueue('ephem-0002', '/tmp/acc-a')
    cleaner.enqueue('ephem-0001', '/tmp/acc-a') // 去重
    cleaner.enqueue('ephem-0003', '/tmp/acc-a')

    await firstEnteredPromise
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      argv: ['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'ephem-0001', 'ephem-0002', 'ephem-0003'],
      homeDir: '/tmp/acc-a',
    })

    // 2. 第一批在途时又入队新会话：必须等第一批结束再串行执行第二批，绝不并发拉起第二个进程
    cleaner.enqueue('ephem-0004', '/tmp/acc-a')
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(1)
    releaseFirst()
    await cleaner.flush()
    expect(maxConcurrent).toBe(1)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.argv).toEqual(['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'ephem-0004'])

    // 3. dispose() 后取消尚未触发的定时器，不再启动新进程
    cleaner.enqueue('ephem-0005', '/tmp/acc-b')
    cleaner.dispose()
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(2)
  })

  it('ensureManagedCustomAgent writes atomically without leftover .tmp files and AcpRuntimeManager fails closed when cacheDir is unwritable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-managed-atomic-'))
    tempDirs.push(dir)

    // 1. 并发冷启 ensureManagedCustomAgent：所有落盘文件完整、权限 0600 且无任何残留 .tmp 文件
    const profiles = await Promise.all([
      ensureManagedCustomAgent(dir),
      ensureManagedCustomAgent(dir),
      ensureManagedCustomAgent(dir),
    ])
    const profile = profiles[0]!
    expect(readFileSync(profile.agentFile, 'utf8')).toBe(MANAGED_CUSTOM_AGENT_MARKDOWN)
    expect(() => JSON.parse(readFileSync(profile.hooksFile, 'utf8'))).not.toThrow()
    if (process.platform !== 'win32') {
      for (const file of [profile.agentFile, profile.hooksFile, profile.hookScriptFile, profile.denyHookScriptFile]) {
        expect(statSync(file).mode & 0o777).toBe(0o600)
      }
    }
    const checkNoTmp = (targetDir: string): void => {
      for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
        expect(entry.name.endsWith('.tmp')).toBe(false)
        if (entry.isDirectory()) checkNoTmp(join(targetDir, entry.name))
      }
    }
    checkNoTmp(profile.rootDir)

    // 2. 缓存目录不可写（同名普通文件阻塞目录创建，对 root 与普通用户均必然失败）：
    //    AcpRuntimeManager 必须 fail-closed 拒绝启动，绝不回退默认 Agent 也绝不 spawn 子进程
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })
    const unwritableCache = join(dir, 'cache-is-a-file')
    writeFileSync(unwritableCache, 'blocker')

    let spawnCount = 0
    const subprocess = {
      spawn() {
        spawnCount += 1
        throw new Error('should not spawn when managed custom agent fails')
      },
    } as unknown as SubprocessRuntime

    const manager = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => ({ id: 'acc-1', alias: 'System', revision: 1, system: true, home: dir }),
      cacheDir: unwritableCache,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toMatchObject({
        code: AGY_LINK_ERROR.LAUNCH_FAILED,
        message: expect.stringContaining('托管 CustomAgent 初始化失败'),
      })
      expect(spawnCount).toBe(0)
    } finally {
      await manager.dispose()
    }
  })

  it('AcpRuntimeManager avoids killing freshly published link on microtask-slot waiter abort, and aborts/cleans up when sole waiter aborts before init', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-rt-race-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })

    interface FakeProc {
      readonly passedSignal: AbortSignal | undefined
      terminated: boolean
      readonly initRequested: Promise<{ id: unknown; protocolVersion: unknown }>
      replyInitialize: () => void
    }
    const procs: FakeProc[] = []
    const spawnWaiters = new Map<number, Array<(proc: FakeProc) => void>>()
    const waitForSpawn = (index: number): Promise<FakeProc> => {
      const existing = procs[index]
      if (existing) return Promise.resolve(existing)
      return new Promise<FakeProc>((resolve) => {
        const list = spawnWaiters.get(index) ?? []
        list.push(resolve)
        spawnWaiters.set(index, list)
      })
    }

    const subprocess = {
      spawn(options: Parameters<SubprocessRuntime['spawn']>[0]) {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        let terminated = false
        let resolveDone!: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
        const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((r) => { resolveDone = r })
        let resolveInitReq!: (req: { id: unknown; protocolVersion: unknown }) => void
        const initRequested = new Promise<{ id: unknown; protocolVersion: unknown }>((r) => { resolveInitReq = r })
        let initReq: { id: unknown; protocolVersion: unknown } | undefined

        let buf = ''
        stdin.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8')
          for (;;) {
            const nl = buf.indexOf('\n')
            if (nl === -1) break
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: { protocolVersion?: unknown } }
            if (msg.method === 'initialize') {
              initReq = { id: msg.id, protocolVersion: msg.params?.protocolVersion ?? 1 }
              resolveInitReq(initReq)
            }
          }
        })

        const terminate = (): void => {
          if (terminated) return
          terminated = true
          proc.terminated = true
          stdin.end()
          stdout.end()
          resolveDone({ exitCode: 0, signal: 'SIGTERM' })
        }

        const proc: FakeProc = {
          passedSignal: options.signal,
          terminated: false,
          initRequested,
          replyInitialize: () => {
            if (!initReq || terminated) return
            stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: initReq.id,
              result: { protocolVersion: initReq.protocolVersion, agentCapabilities: {} },
            })}\n`)
          },
        }
        const idx = procs.length
        procs.push(proc)
        for (const notify of spawnWaiters.get(idx) ?? []) notify(proc)
        spawnWaiters.delete(idx)

        return {
          stdin,
          stdout,
          stderr: null,
          control: undefined,
          collected: {
            stderr: { readFrom: () => ({ text: '', nextOffset: 0, truncated: false }) },
          },
          done,
          terminate,
          waitForExit: async () => {
            if (terminated) return true
            await done
            return true
          },
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime

    // 场景 1：initialize 刚成功并进入 promise.then 发布 #current 的同微任务槽内，原等待方 abort
    //        -> 不得反向击杀已上线共享进程，后续 getLink 必须直接复用该健康链路
    const acLate = new AbortController()
    let resolveAccountCalls = 0
    const manager1 = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => {
        resolveAccountCalls += 1
        // 第 2 次调用恰好发生在 promise.then 发布 this.#current 的微任务槽内
        if (resolveAccountCalls === 2) {
          acLate.abort(new Error('waiter aborted at exact publish microtask'))
        }
        return { id: 'acc-race', alias: 'Race', revision: 1, system: true, home: dir }
      },
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const p1 = manager1.getLink({}, acLate.signal)
      const proc0 = await waitForSpawn(0)
      await proc0.initRequested
      expect(proc0.passedSignal).toBeUndefined()
      proc0.replyInitialize()

      await expect(p1).rejects.toThrow(/取消/)
      // 等待所有微任务/finally 收尾，确认刚上线的共享进程完全未被击杀
      await new Promise((r) => setTimeout(r, 20))
      expect(procs).toHaveLength(1)
      expect(proc0.terminated).toBe(false)

      const reusedLink = await manager1.getLink({})
      expect(reusedLink.closed).toBe(false)
      expect(procs).toHaveLength(1)
    } finally {
      await manager1.dispose()
    }
    expect(procs[0]!.terminated).toBe(true)

    // 场景 2：启动尚未完成时唯一等待方 abort -> 正确中止并回收，绝不写入 #current，后续 getLink 拉起全新进程
    const acEarly = new AbortController()
    const manager2 = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => ({ id: 'acc-early', alias: 'Early', revision: 1, system: true, home: dir }),
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const pEarly = manager2.getLink({}, acEarly.signal)
      const proc1 = await waitForSpawn(1)
      await proc1.initRequested
      expect(proc1.passedSignal).toBeUndefined()
      acEarly.abort(new Error('sole waiter cancelled during initialize'))

      await expect(pEarly).rejects.toThrow(/取消/)
      await new Promise((r) => setTimeout(r, 20))
      expect(proc1.terminated).toBe(true)

      // 下一次 getLink 必须启动全新进程，绝不复用已中止的旧进程
      const pFresh = manager2.getLink({})
      const proc2 = await waitForSpawn(2)
      await proc2.initRequested
      proc2.replyInitialize()
      const freshLink = await pFresh
      expect(freshLink.closed).toBe(false)
      expect(procs).toHaveLength(3)
      expect(proc2.terminated).toBe(false)
    } finally {
      await manager2.dispose()
    }
    expect(procs[2]!.terminated).toBe(true)
  })

  it.skipIf(!REAL_TESTS_ENABLED || !REAL_AGY_BIN)('runs real `agy models` and folds real per-family tiers', async () => {
    const { runtime, killAll } = createRealSubprocessRuntime()
    const cliRun = createSubprocessCliRun(runtime, () => resolveHttpsProxy(undefined))
    try {
      const families = await fetchAgyModels(cliRun, REAL_AGY_BIN!)
      expect(families.length).toBeGreaterThan(3)
      const neon = families.find((f) => f.id === 'gemini-4-neon')
      const claude = families.find((f) => f.id === 'claude-sonnet-5-5')
      expect(neon?.tiers).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh']))
      expect(claude?.tiers).toEqual(expect.arrayContaining(['low', 'medium', 'high']))
      expect(claude?.tiers).not.toContain('xhigh')
    } finally {
      killAll()
    }
  }, 60_000)
})
