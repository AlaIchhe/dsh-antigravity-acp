# 开发、验证与发布（v1.0）

[返回主页](../README.md) · [使用参考](reference.md) · [配置](configuration.md) · [更新记录](changelog.md)

## 项目结构

| 入口 / 目录 | 职责 |
|---|---|
| [`src/index.ts`](../src/index.ts) | 纯装配根（Composition Root）：Cordis 注入、事件接线与卸载闭环 |
| [`src/settings.ts`](../src/settings.ts) | 唯一配置 Schema（`Config`）与 `liveHostConfig` |
| [`src/shared/`](../src/shared/) | Host + Client 共享契约（`rpc-contract.ts`、`model-groups.ts`，零 Node 依赖） |
| [`src/storage/`](../src/storage/) | 统一原子文件写入原语（`atomic-json.ts`） |
| [`src/accounts/`](../src/accounts/) | 多账号目录隔离（`isolation.ts`）、官方 `agy` 登录与登录态探测驱动（`agy-auth-driver.ts`）、账号状态机（`manager.ts`）；插件零自管 OAuth、零凭据文件读写 |
| [`src/protocol/`](../src/protocol/) | ACP v1 stdio JSON-RPC 链路（`agent-link.ts`） |
| [`src/bridge/`](../src/bridge/) | 私有 loopback 多作用域并发 MCP 桥（`mcp-bridge.ts`） |
| [`src/session/`](../src/session/) | 核心领域：`adapter`、`session-lifecycle`、`turn-registry`、`catalog-store`、`model-router`、`session-coordinator`、`session-reuse`、`session-store`、`transcript`、`turn-runner`、`usage-accounting`、`permission`、`tool-args`、`tool-schema` |
| [`src/runtime/`](../src/runtime/) | `acp-runtime`（方案 A 共享进程管理）、`custom-agent`、`binary`、`process-env`、`proxy`、`agy-cli`、`agy-cli-install`、`integrity`、`redact`、`abort` |
| [`src/remote/`](../src/remote/) | `remote.antigravity` 宿主 Typert 服务 |
| [`src/client/`](../src/client/) | TypeScript + JSX Web Client（`scripts/build-client.mjs` 经 rolldown 打包至 `dist/client.js`） |

## 构建与验证

```console
npm run typecheck   # tsc --noEmit && tsc -p tsconfig.client.json --noEmit
npm run build       # tsc -p tsconfig.build.json && node scripts/build-client.mjs
npm test            # vitest run（离线隔离回归）
npm run check       # 顺序执行 typecheck → build → test
```

发版前运行真机集成回归：

```console
AGY_REAL_ACP=1 npx vitest run tests/integration-real-agent.test.ts tests/real-usage-accounting.test.ts
```

## 发布

- 本仓库通过 [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) 自动发布到 npm 并附带 SLSA `--provenance` 溯源证明：推送匹配 `package.json` 版本号的 `v*` 标签（例如 `v1.3.6` 或预发布 `v1.3.6-rc.1`）后，CI 会自动校验标签版本、运行 `npm run check`，并按版本号是否含预发布后缀自动选择 `latest` 或对应 dist-tag（如 `rc`）发布。
- **不要在本地手动执行 `npm publish`**，否则会与 CI 触发的发布产生 `E409` 竞态冲突，且发出的包缺少 provenance 证明。`package.json` 已通过 `prepublishOnly` 护栏默认拦截非 CI 环境的 `npm publish`（仅在应急时可显式传 `ALLOW_LOCAL_PUBLISH=1` 覆盖）。
- 标准发版流程：更新 `package.json`、`package-lock.json` 与 `docs/changelog.md` → 本地验证通过 → 提交并打 annotated tag `v<version>` → `git push origin main v<version>` → 等待 `Publish package` workflow 通过后创建 GitHub Release。
