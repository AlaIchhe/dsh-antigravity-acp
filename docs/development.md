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
| [`src/shared/`](../src/shared/) | Host + Client 共享契约（`rpc-contract.ts`、`model-groups.ts`，零 Node 依赖） |
| [`src/storage/`](../src/storage/) | 统一原子文件写入原语（`atomic-json.ts`） |
| [`src/accounts/`](../src/accounts/) | 账号目录隔离、官方 CLI 登录与登录态探测、本人账号迁移和账号状态管理 |
| [`src/protocol/`](../src/protocol/) | ACP v1 stdio JSON-RPC 链路（`agent-link.ts`） |
| [`src/bridge/`](../src/bridge/) | 私有 loopback 多作用域并发 MCP 桥（`mcp-bridge.ts`） |
| [`src/session/`](../src/session/) | 核心领域：`adapter`、`session-lifecycle`、`turn-registry`、`catalog-store`、`model-router`、`session-coordinator`、`session-reuse`、`session-store`、`transcript`、`turn-runner`、`usage-accounting`、`permission`、`tool-args`、`tool-schema` |
| [`src/runtime/`](../src/runtime/) | `acp-runtime`（方案 A 共享进程管理）、`custom-agent`、`binary`、`process-env`、`proxy`、`agy-cli`、`agy-cli-install`、`integrity`、`redact`、`abort` |
| [`src/remote/`](../src/remote/) | `remote.antigravity` 宿主 Typert 服务 |
| [`src/client/`](../src/client/) | TypeScript + JSX Web Client（`scripts/build-client.mjs` 经 rolldown 打包至 `dist/client.js`） |

## 构建与验证

在已执行 `npm ci` 的仓库根目录运行：

```sh
npm run typecheck   # tsc --noEmit && tsc -p tsconfig.client.json --noEmit
npm run build       # tsc -p tsconfig.build.json && node scripts/build-client.mjs
npm run test:fast   # 排除真机套件，适合日常开发
```

`npm test` 会发现包括真机测试在内的全部套件。非 CI 环境下，若检测到 `agy` 和已登录账号，**默认可能发起真实请求、消耗额度**。`npm run check` 依次执行类型检查、构建和 `npm test`，也遵循这一规则。只做本地验证时可显式关闭真机测试：

```sh
AGY_REAL_ACP=0 npm run check
```

确认可使用测试账号和额度后，显式运行真机集成回归：

```sh
AGY_REAL_ACP=1 npx vitest run tests/integration-real-agent.test.ts tests/real-usage-accounting.test.ts
```

## 发布

- 本仓库通过 [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) 自动发布到 npm 并附带 SLSA `--provenance` 溯源证明：推送匹配 `package.json` 版本号的 `v*` 标签（例如 `v1.3.6` 或预发布 `v1.3.6-rc.1`）后，CI 会自动校验标签版本、运行 `npm run check`，并按版本号是否含预发布后缀自动选择 `latest` 或对应 dist-tag（如 `rc`）发布。
- **不要在本地手动执行 `npm publish`**，否则会与 CI 触发的发布产生 `E409` 竞态冲突，且发出的包缺少 provenance 证明。`package.json` 已通过 `prepublishOnly` 护栏默认拦截非 CI 环境的 `npm publish`（仅在应急时可显式传 `ALLOW_LOCAL_PUBLISH=1` 覆盖）。
- 标准发版流程：更新 `package.json`、`package-lock.json` 与 `docs/changelog.md` → 本地验证通过 → 提交并打 annotated tag `v<version>` → `git push origin main v<version>` → 等待 `Publish package` workflow 通过后创建 GitHub Release。
