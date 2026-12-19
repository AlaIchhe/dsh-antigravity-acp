# 开发、验证与发布

[返回主页](../README.md) · [使用参考](reference.md) · [配置](configuration.md) · [更新记录](changelog.md)

## 从源码安装

先核对[兼容性](../README.md#兼容性)。仓库不提交 `dist/`，不能把 `github:` 地址当作已构建的插件安装。以下为 POSIX shell 示例，按需替换 `web`：

```sh
git clone https://github.com/AlaIchhe/dsh-antigravity-acp.git
cd dsh-antigravity-acp
npm ci
npm run build
dsh plugin --profile web add "file:$PWD"
```

按安装提示重载 DSH，然后[连接账号并开始对话](../README.md#快速开始)。客户端使用宿主提供的 React，`dsh-provider-ui` 随客户端一起打包，用户无需额外安装。

## 项目结构

| 入口 / 目录 | 职责 |
|---|---|
| [`src/index.ts`](../src/index.ts) | 纯装配根（Composition Root）：Cordis 注入、事件接线与卸载闭环 |
| [`src/settings.ts`](../src/settings.ts) | 唯一配置 Schema（`Config`）与 `liveHostConfig` |
| [`src/core/`](../src/core/) | 底层通用原语：统一错误码（`errors.ts`）、运行时类型守卫（`guards.ts`）、取消原语（`abort.ts`） |
| [`src/shared/`](../src/shared/) | Host + Client 共享契约（零 Node 依赖）：单一声明式 Typert RPC 与事件流契约（`rpc-contract.ts`）、模型分组与家族折叠（`model-groups.ts`、`model-families.ts`）、纯守卫与重试/单飞（`guards.ts`、`retry.ts`） |
| [`src/storage/`](../src/storage/) | 统一原子文件写入原语（`atomic-fs.ts`）与目录互斥锁（`dir-lock.ts`） |
| [`src/accounts/`](../src/accounts/) | 账号目录隔离（`isolation.ts`）、`agy >= 1.5.28` 登录与登录态探测（`agy-auth-driver.ts`）、事务化 RT 导入与解析（`auth-tx.ts`、`rt-parser.ts`）和账号状态管理（`manager.ts`、`store.ts`） |
| [`src/protocol/`](../src/protocol/) | ACP v1 stdio JSON-RPC 链路（`agent-link.ts`）、缓冲流（`agent-stream.ts`）与扩展类型（`acp-types.ts`，对齐 `@agentclientprotocol/sdk@1.4.0`） |
| [`src/bridge/`](../src/bridge/) | 私有 loopback 多作用域并发 MCP 桥（`mcp-bridge.ts`、`mcp-scope.ts`、`mcp-types.ts`）、异步流式 OTel 接收器（`otel-receiver.ts`）及纯工具 Schema/RE2 清理与动态路由规划（`tool-schema.ts`、`re2-sanitizer.ts`、`tool-router-plan.ts`、`tool-args.ts`） |
| [`src/session/`](../src/session/) | 核心领域：`adapter`（薄外观）、`round-orchestrator`（单回合与工具续轮编排）、`session-lifecycle`、`session-coordinator`、`session-reuse`、`session-store`、`turn-registry`、`turn-runner`、`upstream-errors`、`catalog-store`、`model-router`、`usage-accounting`、`transcript`、`prompt-blocks`、`permission`、`media-path-guard` |
| [`src/runtime/`](../src/runtime/) | `acp-runtime`（方案 A 共享进程与事务化冷启）、`custom-agent`、`isolated-cli-settings`、`binary`、`process-env`、`proxy`、`cli-runner`、`account-refusal`、`agy-usage`、`agy-conversations`、`agy-cli`（汇总出口）、`agy-cli-install`、`agy-paths`、`integrity`、`redact` |
| [`src/remote/`](../src/remote/) | `remote.antigravity` 宿主 Typert 服务与 `watchEvents` 事件流广播 |
| [`src/client/`](../src/client/) | TypeScript + JSX Web Client（适配 `dsh-provider-ui@^1.1.2`、`hooks.ts` 实时订阅与 `settings/*` 分页，`scripts/build-client.mjs` 经 rolldown 打包至 `dist/client.js`） |

## 构建与验证

在已执行 `npm ci` 的仓库根目录运行：

```sh
npm run lint                # Biome 全仓静态检查（src/、tests/、scripts/、vitest.config.ts）
npm run typecheck           # tsc --noEmit && tsc -p tsconfig.client.json --noEmit
npm run build               # clean + tsc -p tsconfig.build.json && node scripts/build-client.mjs
npm run check:baseline      # 校验真实契约快照 SHA-256 完整性、与 /root/re/agy/current 同步度及可选基线锁
npm run check:contract      # 运行离线机械契约门禁 + 零 token 真机活体契约门禁
npm run check:contract:live # 强制要求本机存在真实 agy 二进制并运行零 token 活体契约门禁
npm run contract:sync       # 从 /root/re/agy/current 与本机真实 agy 重新采集并签名契约快照
npm run test:unit           # 离线单元测试、契约门禁与 happy-dom 前端测试（AGY_REAL_ACP=0，别名 test:fast）
npm run check               # 依次执行 check:baseline + lint + typecheck + build + test:unit（与 PR CI 一致）
npm run check:refactor      # 重构期锁定契约基线（禁止改动契约快照与契约门禁文件）并执行完整 check
```

仓库已配置 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)，每个 PR 和 `main` 推送都会自动运行 `npm run check`。

`npm test` 会发现包括真机测试在内的全部套件。非 CI 环境下，若检测到 `agy` 和已登录账号，**默认可能发起真实请求、消耗额度**；日常离线验证请使用 `npm run test:unit` 或 `npm run check`。

确认可使用测试账号和额度后，显式运行真机集成回归：

```sh
# 仅验收托管 Agent 能否实际推理：临时空工作目录、一次无工具请求，默认 Gemini Neon low。
# 这不是零 token 契约检查；需系统账号已登录，确认该用例通过而不是 skipped。
AGY_REAL_ACP=1 npx vitest run tests/real-session-core.test.ts -t 'managed agent smoke'
# 完整实机套件：
npm run test:real
# 或按需指定真机套件：
AGY_REAL_ACP=1 npx vitest run tests/integration-real-agent.test.ts tests/real-usage-accounting.test.ts
```

## 发布

- 本仓库通过 [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) 自动发布到 npm 并附带 SLSA `--provenance` 溯源证明：推送匹配 `package.json` 版本号的 `v*` 标签（例如 `v1.3.6` 或预发布 `v1.3.6-rc.1`）后，CI 会自动校验标签版本、运行 `npm run check`，并按版本号是否含预发布后缀自动选择 `latest` 或对应 dist-tag（如 `rc`）发布。
- **不要在本地手动执行 `npm publish`**，否则会与 CI 触发的发布产生 `E409` 竞态冲突，且发出的包缺少 provenance 证明。`package.json` 已通过 `prepublishOnly` 护栏默认拦截非 CI 环境的 `npm publish`（仅在应急时可显式传 `ALLOW_LOCAL_PUBLISH=1` 覆盖）。
- 标准发版流程：更新 `package.json`、`package-lock.json` 与 `docs/changelog.md` → 本地验证通过 → 提交并打 annotated tag `v<version>` → `git push origin main v<version>` → 等待 `Publish package` workflow 通过后创建 GitHub Release。
