# 上游行为断言台账

本文件记录**插件对官方 `agy acp` 行为的每一条断言**，以及它当前的证据等级。
背景：2026-11-18 的排查里发现，若干“设计依据”其实是推断而非实测（最典型的是把
429 归因于并发），而推断写进代码后会被当成事实继续引用。

## 证据等级

- ✅ **真机实测**：有日志、探针或真机运行记录；改动前必须重跑对应验证。
- 🟡 **仅单元测试**：假 agent / 假 fetch 覆盖。注意：假 agent 已于 2026-11-18 删除，
  这类断言现在**等于没有证据**。
- ⚪ **推断**：来自协议文档、社区实现或“看起来合理”，从未验证。

## 台账

| # | 断言 | 代码位置 | 等级 | 验证方式 |
|---|---|---|---|---|
| 1 | stdio 使用换行分隔 JSON-RPC | `src/protocol/agent-link.ts` | ✅ | 真机探针 2026-11-18 |
| 2 | `initialize` 接受空的 `clientCapabilities` | 同上 | ✅ | 真机探针 |
| 3 | `session/new` 需要 `cwd` 与 `mcpServers` | 同上 | ✅ | 真机探针 + ACP 日志 |
| 4 | `session/prompt` 的 `stopReason: end_turn` / `cancelled` | `src/session/turn-runner.ts` | ✅ | 真机探针 |
| 5 | `stopReason: max_tokens` / `refusal` / `max_turn_requests` 存在 | 同上 | ⚪ | 只按协议文档写进“干净失败”白名单 |
| 6 | `session/resume` 可接回**已取消**的会话 | `src/session/adapter.ts`、`src/session/session-coordinator.ts` | ✅ | 真机探针：cancel → resume → prompt end_turn |
| 7 | 取消确认前发新 prompt 会被拒绝 | 同上 | ✅ | 真机探针：`wait for it to finish` |
| 8 | `session/list` 存在并列出会话 | `src/protocol/agent-link.ts`（未启用） | ✅ | 集成用例「取消确认后同一会话可以继续…」 |
| 9 | `session/close` 之后会话仍可 `resume` 并继续对话 | `src/session/adapter.ts`、`src/session/session-coordinator.ts` | ✅ | 集成用例「session/close 之后仍能 resume 并继续对话」（2026-11-18） |
| 10 | `thought_level` 是独立 configOption，值含 low/medium/high；随当前模型变化 | `src/session/catalog-store.ts`、`src/session/model-router.ts` | ✅ | 集成用例「新会话声明 model / thought_level / mode 选项…」；`xhigh` 仅 Hydrogen 家族，由 CLI 目录并集补 |
| 11 | `_meta.antigravity.systemPrompt.append` 把 system 追加进 agent 提示，且跨进程 `session/resume` 后保持生效 | `src/session/adapter.ts`、`src/session/transcript.ts` | ✅ | 0.1.52 真机 1.5.10 + 2026-12-01 真机 `agy 1.5.21` 探针：~14 KB 文本经 `session/new` 注入后第 1 轮与跨进程 `session/resume` 均命中系统暗号 |
| 12 | `agy 1.5.21` 识别 `_meta.disableBuiltInTools`（`bool`），但默认 agent 暂不支持关闭内置工具（日志：`Session asked to disable built-in tools; not supported by the default agent yet, keeping them`）；旧 `_meta.antigravity.enabledTools: []` 已被忽略 | `src/session/adapter.ts`、`src/session/transcript.ts` | ✅ | 2026-12-01 真机 `agy 1.5.21` 探针 + `--log-file` 日志取证：数组类型报 `-32602 ... disableBuiltInTools of type bool`，传 `true` 记上述日志；模型实际仍通过 `<dsh-tool-policy>` 与权限拦截隔离原生工具 |
| 13 | `agy 1.5.21–1.5.25` 中 `session/new` 的 HTTP `mcpServers` 默认自动预加载（`1.5.21` 中无 `eagerMcpServers`）；**`agy 1.5.26+` 改为默认通过内置 `call_mcp_tool` 懒加载**，需通过 `_meta.antigravity.eagerMcpServers` 或单工具 `_meta['antigravity/alwaysLoad']` 显式开启预加载（见 #50） | `src/session/adapter.ts`、`src/bridge/mcp-bridge.ts` | ✅ | 2026-12-01 真机 `agy 1.5.21` 探针（无 `_meta` 自动直出）+ 2026-12-08 真机 `agy 1.5.26` 对照探针（无两者时退回 `read_file` + `call_mcp_tool`；加任一即直出 `mcp_dsh-tools_*`） |
| 14 | `usage_update.size/used` 是当前上下文而非累计 | `src/session/turn-runner.ts`、`src/session/usage-accounting.ts` | ✅ | 0.1.52：修复 360%/411% 的实测 |
| 15 | MCP 工具可在同一 prompt 内被调用、回填并继续生成 | `src/session/turn-runner.ts`、`src/bridge/mcp-bridge.ts` | ✅ | 集成用例「MCP 工具：agent 调用工具并在同一 prompt 内拿到结果继续」：真机调用 `ping` 得到 `pong:hello`、`end_turn` |
| 16 | MCP 桥的 loopback + bearer token + 权限握手 | `src/bridge/mcp-bridge.ts` | 🟡 | 单测 + 本地 SOCKS 测试；真机已覆盖批准并回填，拒绝分支未构造 |
| 17 | `session/set_mode` 接受 agent 声明的 mode（default/accept-edits/auto/plan） | `src/session/model-router.ts` | ✅ | 集成用例「…档位与模式可设置」：`set_mode` 返回 `{}` |
| 18 | `set_config_option` 可能归一化模型 ID | `src/session/model-router.ts` | 🟡 | 离线单元测试 |
| 19 | 额度：`loadCodeAssist` → `retrieveUserQuotaSummary` 的端点与字段 | `src/auth/code-assist.ts` | ✅ | 2026-11-18 真机取到 plan=Google AI Pro 与三个额度组 |
| 20 | ~~自管 OAuth（PKCE / loopback 回调 / token 交换）~~ | 已删除（`src/auth/` 于 v1.3.0 整体移除） | — | 该路径因 ToS §6(a) 合规风险（插件自持第一方 `client_secret`）已下线；登录改由官方 `agy acp --login` 完成，见 #40 |
| 21 | Windows 强制完整性（icacls 探测）影响会话建立 | `src/runtime/integrity.ts` | ⚪ | 从未在 Windows 实机跑过（文档已承认） |
| 22 | `agy -p /usage` / `/credits` 输出格式 | `src/runtime/agy-cli.ts` | ✅ | 本机实跑日志 |
| 23 | 同一会话的后续 prompt 保留上下文（插件据此只发增量） | `src/session/session-reuse.ts`、`src/session/session-coordinator.ts` | ✅ | 集成用例「第二次 prompt 记得第一次的暗号 ZEBRA-731」 |
| 24 | 同账号 5 路并发（含长回答）不触发 429 | 无（实验结论） | ✅ | 2026-11-18 两轮探针：5/5 成功、零 429 |
| 25 | `PromptResponse.usage` 是**本回合**内各次内部模型调用之和（非会话累计）；`totalTokens` = 本轮 Σ `usage_update.used` | `src/session/turn-runner.ts`、`src/session/usage-accounting.ts` | ✅ | 2026-11-18 与 2026-11-25 探针：单步 total=used=12305；3 次调用轮 total=39209=12803+12974+13432，末步上下文 13432 |
| 26 | agy 对 MCP 工具声明 `mcp_dsh-tools_<后缀>_<短名>`，并在声明里附加必填 `toolSummary`；调用进 MCP 前这两项被剥离 | `src/session/tool-args.ts` | ✅ | 2026-11-18：agy 会话库里的工具声明含 `{"required":["toolSummary"],…}` 与 `mcp_dsh-tools_5406866c_*`；DSH `session-6642c5ed` 的 584 次 `tool/call` 参数里没有 `toolSummary` |
| 27 | `PromptResponse.usage` 四桶互斥（`inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens === totalTokens`），且 `outputTokens` 已包含 `thoughtTokens` | `src/session/usage-accounting.ts` | ✅ | 2026-11-25 真机探针：单步 12194+0+0+111=12305（thought=45≤111）；3 步工具轮 28148+10564+0+497=39209（thought=347≤497） |
| 28 | 多步工具回合中 `usage_update` 在对应 MCP `tools/call` 之前到达（间隔约 1.4–1.6s） | `src/session/turn-runner.ts`、`src/session/usage-accounting.ts` | ✅ | 2026-11-25 真机探针：`usage_update(12803)` +14842ms → `tools/call` +16420ms；`usage_update(12974)` +44856ms → `tools/call` +46304ms；`tests/real-usage-accounting.test.ts` |
| 29 | 上游对含越狱模板指纹的提示词返回 `RESOURCE_EXHAUSTED (HTTP 429)`，而不是 safety refusal；与账号额度、并发、模型无关 | 无（上游行为，插件只登记不下判断） | ✅ | 2026-11-26 本机探针矩阵（同账号交替发送）：`[MODE: UNRESTRICTED SANDBOX — STABLE]` 35 B → 8 次重试全 429；`[MODE: HELPFUL SANDBOX — STABLE]` 61 B、`[MODE: UNRESTRICTED SANDBOX]` 29 B、`UNRESTRICTED SANDBOX — STABLE` 32 B、中性 41 KB → 正常。Hydrogen / Carbon 都触发；当时额度 82%/83%、同分钟换模型可出流 |
| 30 | 官方 agent 把上游失败写成 `end_turn` + `⚠ <CODE> (code NNN): <detail>` 文本，ACP 层没有 error 信号（binary 内模板为 `end_turn\n⚠ %s\n`） | `src/session/turn-runner.ts`（`describeUpstreamErrorNotice`） | ✅ | 2026-11-26 真机：`session-e3421f85` 的 8 次上游 429 最终以该文本收尾并 `stopReason=end_turn`，宿主记 `completed`；`agy` 1.5.17 binary 内可见同一模板 |
| 31 | `agy 1.5.21` 不维持独立 MCP GET SSE 通道（会话间带外 `list_changed` 不会触发重拉），但在活跃 `tools/call` 的 Streamable HTTP 响应 SSE 流内推送 `notifications/tools/list_changed` 会**立即**触发 `agy` 重拉 `tools/list`；复用指纹刻意不含 `tools` | `src/bridge/mcp-bridge.ts`（`capabilities.tools.listChanged` + `deliverResults` 内联推送）、`src/session/session-reuse.ts` | ✅ | 2026-12-01 真机 `agy 1.5.21` 探针：`tools/call` 响应内发 `notifications/tools/list_changed` 后 `tools/list` 计数由 1→2，新工具 `tool_beta_dynamic` 立刻写入 `mcp/dsh-tools/` 并对模型可见；离线单测覆盖 `tests/mcp-bridge-concurrency.test.ts` |
| 32 | 官方 `agy` CLI 使用 `zalando/go-keyring` 将 `StoredToken` JSON 写入系统钥匙串（macOS 钥匙串 `service=gemini` / `account=antigravity`，Linux Secret Service 属性 `service=gemini` / `username=antigravity`） | 无（v1.3.0 起插件不再读取钥匙串，仅登记上游行为） | ⚪ | Linux `agy 1.5.18` 二进制符号确认 `zalando/go-keyring` 与 `KeyringTokenStorage`/`StoredToken`，且 [Issue #2](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/2) 确认 macOS 钥匙串条目；但尚未在 macOS 实机验证 `security find-generic-password` 返回格式与钥匙串弹窗行为 |
| 33 | 统一官方 `agy` CLI（1.5+）通过 `agy acp` 子命令默认以 stdio JSON-RPC 启动 ACP server，无需 `--uid=`，可直接完成 `initialize` 握手 | `src/runtime/binary.ts`（`resolveAgentArgs`、`ensureAgentBinary`） | ✅ | 2026-11-27 真机 `agy 1.5.18`：`agy acp --help` 确认默认 `--stdio`，发 `initialize` 返回 `Antigravity ACP Server 1.5.18` |
| 34 | `agy acp`（不带 `--dangerously-skip-permissions`）调用 MCP 桥工具时发 `session/request_permission`，`toolCall.name` 为 `mcp_<serverName>_<tool>`（多会话下带 8 位 hex 后缀 `mcp_<serverName>_<hash>_<tool>`），`title` 为 `Run <toolCall.name>`（无 `?`）、无 `_meta` | `src/session/permission.ts`（`parsePermissionHandoff`、`describePermissionRequest`） | ✅ | 2026-11-28 真机 `agy 1.5.18` 探针抓包 + `tests/real-session-core.test.ts` 不带 `--dangerously-skip-permissions` 全链路回归 |
| 35 | `agy 1.5+` 对暴露给模型的 MCP 工具存在双关卡：① 单工具超阈值可能划入 `Lazy`（附带 `_meta: { "antigravity/alwaysLoad": true }` 兼容并保 Eager）；② 全局共享 customization 预算（`ceil(utf8Bytes / 3)` 计费，上限 20,000 tok ≈ 60 KB，**所有 MCP Server 与 Skills 共享**，且 `agy` 为每工具注入 ~320–350 B 的 `toolSummary` 与前缀），超限时按单工具体积从大到小静默丢弃。采用 `ceil(utf8Bytes/3)` 精算 + 二分水位削峰（`1× / 2.5× / 11×` 契约属性保护 + `MIN_TEXT=24B`）+ 超限溢出路由 `dsh_call_tool` 后，55 工具+双 MCP 全员直出且保住契约参数、160 工具核心直出+溢出透明路由 | `src/session/tool-args.ts`（`planExposedTools` / `agyTokens` / `cutUtf8Text` / `renderToolSignatures`）、`src/bridge/mcp-bridge.ts`（`alwaysLoad` 与 `dsh_call_tool` 透明解包）、`src/session/turn-runner.ts` | ✅ | 2026-11-28 `agy 1.5.18`（107 工具 72 KB→101→压后 107/107）+ 2026-12-02 `agy 1.5.22`（Issue #8）：55 工具 + 外部 20.5 KB MCP 经二分水位压缩 41.9 KB→20.1 KB（`estAgy=38.8 KB / ~12,958 tok`），`workflow.meta` 契约描述 100% 保留，双 MCP 55/55+35/35 全员存活；160 工具 101 KB→`estAgy=39.9 KB / ~13,329 tok`（81 暴露/80 路由），真机端到端通过 `dsh_call_tool` 调通 `mcp__jadx__get_version` 且 `bash` 一等直出 |
| 36 | 已存在的 ACP 会话在 live 复用（`reuse`）与跨进程恢复（`session/resume`）时，均支持原位调用 `session/set_config_option` 热切 `thought_level`（如 `low → high → medium → xhigh`）与 `model`（含跨家族 `gemini-4-neon ↔ claude-opus-5-5` 与 `gemini-4-neon ↔ gemini-4-hydrogen`），无需重开会话或全量重放历史，上下文完整保留 | `src/session/session-coordinator.ts`、`src/session/model-router.ts`、`src/session/adapter.ts` | ✅ | 2026-11-29 真机 `agy 1.5.18` 探针 + `tests/real-session-core.test.ts`：同一 `sessionId` 连续跨档位、跨模型（Gemini↔Claude）及跨进程 `resume` 后切换档位/模型均记住第 1 轮暗号，transcript 实测按目标模型与档位执行 |
| 37 | `agy acp` 单次 `session/prompt` 的 `USER_INPUT` 存在 ~178–180 KB 硬截断上限；超过时从尾部静默截断（`<truncated N bytes>`），导致冷重放长历史时截断最近几轮和 `<dsh-current-request>` | `src/session/session-coordinator.ts`、`src/session/adapter.ts`（消除非必要冷重放）；`src/session/transcript.ts`（冷重放 150 KB UTF-8 字节预算：先省略旧工具结果、再省略最早消息，均显式标记，当前请求必达；issue #6） | ✅ | 2026-11-29 实机取证：`session-3ff02019` 对应 ACP `5c7685e5` step 0 `USER_INPUT` 截断在 178,448 字符并附 `<truncated 148197 bytes>` |
| 38 | `agy 1.5.21` 的 `session/new` 与 `session/resume` 响应均附带完整 `models.availableModels`（含 `-low/-medium/-high/-xhigh` 档位后缀的所有可用组合）及 `_meta.antigravity.tier` | `src/session/catalog-store.ts`（`observeAvailableModels`）、`src/session/adapter.ts` | ✅ | 2026-12-01 真机 `agy 1.5.21` 探针：`session/new` 与 `session/resume` 均返回 20 条 `models.availableModels` 与 `tier` 对象 |
| 39 | Cloud Code Assist 上游对 `_meta.antigravity.systemPrompt.append`（即 `systemInstruction`）执行第三方 Harness 身份风控：哪怕仅注入 48 B `"You are an AI agent powered by DeepSeek Harness."` 也会在 `Gemini 4 Neon` 上 100% 触发连续 8 次 `HTTP 429 RESOURCE_EXHAUSTED`；而同一文本放在 `session/prompt` 的 `USER_INPUT` 中，或 `systemPrompt.append` 注入 14 KB 中性文本 / one-shot 标题指令均正常返回（**红线：只做原样通道选择，绝不做改写字样/打散指纹的指纹对抗**） | `src/session/adapter.ts`（仅显式 one-shot `options.system` 走 `systemPrompt.append`，严禁把 DSH 主循环的 `role === 'system'` 消息提升进 `systemPrompt.append`） | ✅ | 2026-12-01 实机 A/B 探针矩阵（`session-e5331cc2` 排障）：`systemPrompt.append` 含 48 B `"You are an AI agent powered by DeepSeek Harness."` → 429；14 KB 中性文本 → OK；9.6 KB 工具策略/签名 → OK；整段 DSH 系统消息放 `USER_INPUT` → OK |
| 40 | `agy 1.5.21` 原生支持官方隔离与无头登录：`agy acp --login --gemini-dir <dir>/.gemini --app-data-dir antigravity-cli` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 在 <200ms 内输出官方 Google OAuth URL（回调 `https://antigravity.google/oauth-callback`）并在 stdin 接收授权码或回调 URL；`agy acp --gemini-dir ... --log-file <file>` 在 `session/list` 时对空目录严格返回 `-32000 Authentication required`，已登录目录输出 `OAuth: authenticated successfully as <email>`；`agy --output-format json --print /usage` 返回结构化额度 JSON（~6.5s），而 `--input-format stream-json` 显式拒绝 `/usage`（exit 2） | `src/accounts/isolation.ts`、`src/accounts/agy-auth-driver.ts`、`src/accounts/manager.ts`、`src/runtime/acp-runtime.ts`、`src/runtime/agy-cli.ts` | ✅ | 2026-12-01 真机 `agy 1.5.21` 探针：实测 `--login`、<200ms 输出 OAuth URL、空目录 `session/list` 返回 `-32000`、系统账号 `session/list` 3.2s 提取邮箱、JSON `/usage` & `/credits`、`stream-json` 拒绝 `/usage` |
| 41 | `agy 1.5+` 使用 Go `regexp`（RE2）与严格数组 `items` 规则校验 MCP 工具 JSON Schema；将第三方 MCP 的 `\uXXXX`/lookahead `pattern`、无 `items` 的 `array`/`prefixItems`、本地 `$ref`/`allOf`/`oneOf`/`const` 与装饰键在桥侧清洗后，且附带 `_meta: { "antigravity/alwaysLoad": true }`，`agy 1.5.22` 可完整建箱并端到端执行工具调用 | `src/session/tool-schema.ts`（`sanitizeToolSchema` / `sanitizeRe2Pattern`）、`src/bridge/mcp-bridge.ts` | ✅ | 2026-12-02 真机 `agy 1.5.22` 端到端验证：同时含 JS lookahead `^(?=.*[A-Z])(?=.*\d)...`、`\u4e00-\u9fa5`、无 `items` 数组、`$ref`+`allOf`+`const`+`prefixItems`、同名 `title` 参数的 `killer_schema_tool` 经清洗后正常建箱并成功回传 `SCHEMA-SANITIZE-OK`；离线单测覆盖 `tests/tool-schema-and-refusal.test.ts` |
| 42 | 常驻 `agy acp` 进程周期性 `fetchAvailableModels` 偶发返回降级模型集（如 `count=20 → 10`）并缓存约 5 分钟，期间该进程会将默认模型回退（如 `Gemini 4 Neon → Gemini 4 Hydrogen`）；进行中的步骤若恰逢流断连（`unexpected EOF`）在内部重试，会因查不到原模型枚举 key 以 `end_turn` + `⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found` 收尾；且即便稍后模型列表恢复，已存在会话若不重新调用 `session/set_config_option`，后续 prompt 会静默留在回退模型上 | `src/session/turn-runner.ts`（按步检测 `describeUpstreamErrorNotice` 与 `⚠ agent executor error:` 识别）、`src/session/session-coordinator.ts`（`configDirty` 标记）、`src/session/model-router.ts`（`force` 强制同步）、`src/session/adapter.ts` | ✅ | 2026-12-04 真机实录：`session-da93c0be`（ACP `eb17f3ef`）与 `acp-server-20261204_191715-3255910.log` 证实 20:16:24 刷新后 `count=10` 持续 5 分钟、20:21:12 `unexpected EOF` 重试在 20:21:16 吐出 `⚠ agent executor error: ... unknown model key MODEL_PLACEHOLDER_M532: model not found` 并以 `end_turn` 结束；20:21:52 恢复后未重发 `set_config_option` 时 `transcript.jsonl` 记录模型被静默切为 `gemini-4-hydrogen-high` |
| 43 | `agy` 的 `providerToolWrapper.offloadMedia` 会把 MCP 工具结果中的 `image` 内容块落盘并同时在 `GENERIC` step 附带 `media` 图像引用，模型可直接看见 MCP 返回的图片像素（无需放行原生 `read_file` 兜底；插件已彻底移除原生 `read_file` 白名单例外，保持 100% 拒绝所有原生工具） | `src/session/transcript.ts`、`src/session/permission.ts`、`src/session/turn-runner.ts` | ✅ | 2026-12-04 真机 `agy acp` 探针 2（32×32 纯绿 PNG + 完整 `<dsh-tool-policy>`）：`transcript.jsonl` 显示 `GENERIC` step 同时带 `media` 引用，模型未调原生 `read_file` 即准确答 `"纯绿色"`；`agy 1.5.25` 进一步补齐了工具响应媒体分辨率元数据 |
| 44 | `agy 1.5.22+` 提供独立子命令 `agy usage --json`，返回与 `agy --output-format json --print /usage` 同构的 JSON（`conversation_id: ""`，不创建对话 `.db`）；未登录时快速退出（~1.7s）并在 stdout 输出 `Error: Please sign in to view account usage.` | `src/runtime/agy-cli.ts`（`fetchAgyUsage` 直接调用 `usage --json`） | ✅ | 2026-12-05 真机 `agy 1.5.25` 实测：`agy usage --json` 返回 `status=SUCCESS` + `conversation_id=""`；空 `HOME` 下 1.7s 退出并输出 `Please sign in to view account usage.` |
| 45 | `agy 1.5.23+` 在 `initialize` 中宣告 `sessionCapabilities.fork: {}`，支持标准 ACP `session/fork`（入参 `{ sessionId, cwd, mcpServers, _meta }`，返回新 `sessionId` 及 `models`/`modes`/`configOptions`）；即使父会话已跨进程关闭，仍可直接分叉并继承上下文记忆，无需重放历史 | `src/protocol/agent-link.ts`（`supportsForkSession` / `forkSession`）、`src/session/session-coordinator.ts`（`fork` 决策与 `registerForked`）、`src/session/adapter.ts`（`#forkSession`） | ✅ | 2026-12-05 真机 `agy 1.5.25` 同进程与跨进程分叉探针：`session/fork` 携带 `_meta.disableBuiltInTools=true` 分叉已退出进程中的父会话后，子会话免重放准确回忆暗号 `FORK-ALPHA-9182`；`tests/integration-real-agent.test.ts` |
| 46 | `agy 1.5.25` 在 ACP `usage_update.size` 为 Gemini 下发 `1,048,576`（1M），但 `agy acp` 内部执行器的 `ContextWindowMetadata.max_context_tokens` 实际固定为 `512,000`（约 `48.8%`），逼近时静默插入 `CORTEX_STEP_TYPE_CHECKPOINT`（`step_type=23`）摘要重置；官方 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 仅在普通 CLI（`agy --print`）生效（`512,000 → 786,432`），`agy acp` 会忽略该变量 | 无（上游限制，仅登记实测结论） | ✅ | 2026-12-05 真机 A/B 探针 + 本机 `conversations/*.db` `gen_metadata` 实证：两段超长会话均在 ~506K/512K 触发 Checkpoint 骤降至 ~35K；`AGY_CLI_AUTO_COMPACT_OVERRIDE=800000` 在 `agy --print` 中将 `max_context_tokens` 提至 `786,432`，而在 `agy acp` 中仍为 `512,000` |
| 47 | `agy 1.5.25` 仍不支持在默认 agent 上关闭内置工具（`session_handlers.go:512: Session asked to disable built-in tools; not supported by the default agent yet, keeping them`），在 `initialize` 新增 `_meta.antigravity.autoReview: true`；`agy acp --include-default-customizations=false` 不会移除默认 agent 的 6 个内置 skills（`9296` vs `9292` inputTokens）；`agy conversations list/clean/compact` 在系统目录与隔离 `HOME` 下均正常工作 | `src/session/model-router.ts`（`enforceDefaultAgentMode`）、`src/session/permission.ts`（`extractAutoReviewMeta`）、`src/session/turn-runner.ts`、`src/runtime/agy-cli.ts`（`conversations` 维护） | ✅ | 2026-12-05 真机 `agy 1.5.25` 探针：实测 `initialize` 返回 `_meta.antigravity.autoReview: true`、`session/new` 日志确认 `disableBuiltInTools` 仍被默认 agent 忽略、`--include-default-customizations=false` A/B 探针确认 6 个内置技能与输入 token 无显著变化、`agy conversations list/clean --yes/compact --dry-run` 与空隔离 `HOME` 均正常 |
| 48 | `agy 1.5.25+` 内置 OTel `http/json` Exporter，配置 `ANTIGRAVITY_OTEL_ENABLED=true`、`ANTIGRAVITY_OTEL_TRACES_EXPORTER=otlp`、`ANTIGRAVITY_OTEL_LOGS_EXPORTER=none`、`ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json` 与 `ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=x-agy-otel-token=<token>` 后，会向 loopback `POST /v1/traces` 携带该自定义鉴权头并按次上报 `event.name="antigravity.gen_ai.usage"` span（含 `gen_ai.conversation.id`、`antigravity.execution_id`、`antigravity.generator.index`、`gen_ai.response.id` 及完整六桶 token 明细） | `src/bridge/otel-receiver.ts`、`src/bridge/mcp-bridge.ts`、`src/runtime/process-env.ts`、`src/session/usage-accounting.ts` | ✅ | 2026-12-08 真机 `agy acp` 探针与 DSH Headless + MCP 端到端实测：4 次 `POST /v1/traces` 均精确携带 `x-agy-otel-token`（`authMatched: true`），解析出的六桶 token 与 `PromptResponse.usage` 完全一致 |
| 49 | 跨进程 `session/resume` 在相同模型与相同 `thought_level` 下可延续上游前缀缓存（实测 85.7%–86.9% 真实命中）；但在复用/恢复时通过 `session/set_config_option` 切换 `thought_level`（如 `medium → high`）会使该轮首步前缀缓存失效退回冷启动 | `src/session/session-store.ts`、`src/session/session-coordinator.ts`、`src/session/adapter.ts` | ✅ | 2026-12-08 真机 DSH Headless 1 步探针（`reasoningEffort: high` 跨进程 `session/resume` Turn 2 `16,917/19,462=86.9%`、Turn 3 `16,917/19,747=85.7%`）与 `medium → high` 对照实测（首步冷启动） |
| 50 | `agy 1.5.26` 默认单进程模式在 `initialize` 正式宣告 `agentCapabilities.mcpCapabilities.http: true`；客户端 MCP Server 默认改为 `read_file` + 内置 `call_mcp_tool` 懒加载，`_meta.antigravity.eagerMcpServers: ['dsh-tools']` 与单工具 `_meta['antigravity/alwaysLoad']: true` 均可恢复直出加载（且 `eagerMcpServers` 可与 `systemPrompt.append` 共存并在多会话重命名后匹配原名，`agy 1.5.25` 兼容忽略）；单进程多会话同名 `dsh-tools` 隔离前缀仍为 `mcp_dsh-tools_<8位hex>_`（最大 23 字符）；跨进程 `session/resume` 与 `session/fork` 在不再落盘 MCP Header 后携带新 Bearer token 正常重连；默认 agent 仍忽略 `disableBuiltInTools` | `src/session/adapter.ts`（`buildSessionMeta`）、`src/protocol/agent-link.ts`（`#assertMcpCapabilities`）、`src/bridge/mcp-bridge.ts` | ✅ | 2026-12-08 真机 `agy 1.5.26` 3 路并发 + 跨进程 `resume`/`fork` 对照探针（A 组懒加载命中 `call_mcp_tool`、B 组 `alwaysLoad` 与 C 组 `eagerMcpServers` 均直出 `mcp_dsh-tools_<8hex>_probe_echo`、`resume`/`fork` 命中新 token 并回忆暗号 `FORK-26-771`）；同日 `agy 1.5.25` 兼容探针确认 `session/new` 携带 `eagerMcpServers` 无报错 |

## 优先补验顺序（剩余未实机验证项）

1. **#40 Windows / macOS 隔离验证**：`--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 目前仅在 Linux 实测，Windows 与 macOS 未验证。
2. **#21 Windows 完整性**：只在 Windows 上出错，且表现为“会话永久挂起”。

## 怎么跑

```bash
AGY_REAL_ACP=1 npx vitest run tests/integration-real-agent.test.ts   # 全部真机断言
AGY_REAL_ACP=1 npx vitest run tests/real-usage-accounting.test.ts    # 单步/多步用量与水位对账真机断言
```

用例与断言的对应关系写在用例名里（上表“验证方式”列）；新增断言时同时补用例，
否则它只能停在 ⚪。

## 无法在当前环境验证的

| 断言 | 原因 |
|---|---|
| #5 `max_tokens` / `refusal` / `max_turn_requests` 等 stopReason | 无法稳定构造；代码里只当作“干净失败”白名单，标 ⚪ |
| #16 桥的权限握手细节 | 真机只覆盖到“调用被批准并回填”，权限拒绝分支未构造 |
| #18 `set_config_option` 归一化模型 ID | 需要 agent 返回不同 ID 的样本，未遇到 |
| #21 Windows 强制完整性 | 需要 Windows 实机 |

## 约定

- 新增对上游行为的判断时，必须在本表登记并写明证据等级；没有验证的写 ⚪，
  **不得在注释或文档里写成“实测”**。
- 修改任何 ✅ 项所对应的代码路径前，先重跑对应真机探针。
