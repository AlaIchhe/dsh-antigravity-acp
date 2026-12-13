# dsh-antigravity-acp

[![Publish package](https://github.com/AlaIchhe/dsh-antigravity-acp/actions/workflows/publish.yml/badge.svg)](https://github.com/AlaIchhe/dsh-antigravity-acp/actions/workflows/publish.yml)

在 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 里接入 Google 官方 **Antigravity ACP agent**（v1.0）：
用 DSH 的界面选模型、调思考强度、管理多账号与额度，工具调用仍经私有 loopback MCP 桥回到 DSH 审批和执行。


## 核心能力（v1.0）

- **按账号共享常驻 ACP 进程（方案 A）**：同一账号下的多个并发对话共享一条官方 ACP stdio 进程，按 `sessionId` 多路复用；切换账号或重新登录后自动回收旧进程。
- **真正并发的私有 MCP 桥**：每个 DSH 对话拥有独立 Bearer token、工具目录、挂起队列与监听器；工具执行、审批与沙箱完全留在 DSH。
- **原生模型目录与思考强度**：观测 ACP 1.5+ `category === 'model'` 与 `thought_level`（并集只读 `agy models` 家族清单）；设置页通过 `hiddenModels` 控制选择器显示/隐藏。
- **跨进程会话恢复与活跃续期**：映射持久化在 `sessions.json`（v3），重启后通过 `session/resume` 接回；`promptTimeoutMs` 按无活动超时计时，长任务多步工具循环不会被误杀。
- **多账号与实时额度（ToS 合规路径）**：系统账号沿用本机官方 `agy` 登录态（不触碰凭据文件）；隔离账号经官方 `agy acp --login` + `--gemini-dir` / `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 独立隔离（无头主机直接粘贴回调 URL 或授权码，RT 导入亦交由官方 `agy` 自身刷新校验）；套餐额度统一经官方 `agy --output-format json --print /usage` 获取（可选开启 `cliCreditsEnabled` 附带查 `/credits`），插件自身对 Google 零直连 HTTP。
- **类型安全的 RPC 与 TSX 客户端**：Host 与 Client 共享 `src/shared/rpc-contract.ts` 定义的 `remote.antigravity` 9 方法强类型契约，客户端经 rolldown 打包至 `dist/client.js`（零 `node:*` 依赖）。

> **合规与使用范围说明**：本插件仅通过 Google Antigravity 官方未修改的 `agy acp` / `agy` CLI 接口运行。多账号与 Refresh Token 导入功能**仅限本人个人账号自用与迁移**，请勿跨用户共享、池化或转售账号额度（遵守 Google Antigravity Terms of Service §6）。

## 安装

```bash
# 从 npm 安装（正式版）
dsh plugin --profile <profile> add dsh-bundle-antigravity-acp
# 或安装预发版（rc）
dsh plugin --profile <profile> add dsh-bundle-antigravity-acp@rc
```

> 如需从源码本地安装，先克隆仓库并执行 `npm ci && npm run build`，再以 `dsh plugin --profile <profile> add file:/path/to/dsh-antigravity-acp` 安装（仓库不提交 `dist/`，不支持直接通过 `github:` 安装）。

安装后重载 DSH 服务，在「设置 → Antigravity ACP」里完成账号登录或使用本机 CLI 登录态即可开始对话。

## 兼容性

本版（`2.x`）是**破坏性升级**：只支持 DSH `0.3.x`，不再内置 DSH `0.2.x` 的兼容分支。

| 依赖 | 本版要求 | 强制方式 |
|---|---|---|
| DSH | `>=0.3.0-rc.1 <0.4.0-0` | `package.json` 的 `engines.dsh`；DSH 在安装与 profile 启动时校验，不满足即拒绝 |
| Node.js | `^24.22.3 \|\| >=26.13.1` | `engines.node`；与 DSH `0.3.0-rc.1` 自身的 Node 要求一致（Node 25.x 等奇数版不被 DSH 支持） |
| Antigravity CLI（`agy`） | 实测基线 `1.5.30`；硬性下限 `1.5.25` | 插件每次启动都下发 `--cli_dir_name`（本仓库 2026-12-07 抓取的 `agy 1.5.25` help 中已存在该参数），低于此版本未验证 |
| React / `dsh-provider-ui` | 无需手动安装 | 客户端只从宿主取 `react` 与 `react/jsx-runtime`（React 19）；`dsh-provider-ui@0.3.0` 是构建期依赖，已打包进 `dist/client.js` |

`agy` 的功能依赖按版本分层，缺项只影响对应能力、不会静默出错：

- `agy usage --json`（`1.5.22+`）：额度与账号卡片取数；
- `session/fork`（`1.5.23+`）：分叉会话免冷重放，缺失时自动退化为重建会话；
- `settings.json` 的 `permissions` 规则（`1.5.30+`）：`agy acp` 开始遵循它，插件据此用 `--cli_dir_name` 把 CLI 设置隔离到 `<appDataDir>/dsh-bridge/`，避免用户的 `permissions.allow` / `toolPermission` 绕过桥工具权限闸门。

**不再支持**

- **DSH `0.2.x`**：请安装最后一个兼容版本 `dsh plugin --profile <profile> add dsh-bundle-antigravity-acp@1.3.23`，升级到 DSH `>=0.3.0-rc.1` 后再换 `2.x`。
- **`agy` < 1.5.25**：未做适配验证。建议在设置页「账号」里用内置安装器升级到官方最新版，或手动执行 `curl -fsSL https://antigravity.google/cli/install.sh | bash`。

**不满足要求时会发生什么**

DSH 拒绝安装或启动该插件，返回 `incompatible-version` 并列出未满足的 `engines.dsh`。若确认要强行运行，可授予**精确版本豁免**（有崩溃与数据损坏风险，DSH 会先打印风险提示）：

```bash
dsh plugin --profile <profile> allow-version dsh-bundle-antigravity-acp@2.0.1 --dsh-version <你的DSH版本> --accept-risk
```

升级 DSH 后请用 `dsh plugin --profile <profile> revoke-version dsh-bundle-antigravity-acp@2.0.1 --dsh-version <原DSH版本>` 收回豁免。

## 使用

1. **账号**：设置页 →「账号」→ 使用本机「主账号（系统登录）」或点击「新增账号登录」完成 Google 授权（无头主机可直接粘贴回调地址）。多账号各自隔离 HOME，一键切换。
2. **模型**：在 DSH 模型选择器中选择 `Antigravity (ACP)` 下的模型家族；可在设置页「模型」标签里切换显示/隐藏。
3. **思考强度**：在 DSH 的思考强度菜单中选择 agent 声明的档位（例如 Hydrogen 的 `xhigh`），写入官方 `thought_level` 配置项。
4. **额度**：账号卡片自动展示各模型组剩余额度与倒计时；对话输入框旁的额度药丸跟随当前账号与当前模型。

详细技术边界、配置项与排障见 [docs/reference.md](docs/reference.md)、[docs/configuration.md](docs/configuration.md)、[docs/development.md](docs/development.md) 与 [docs/changelog.md](docs/changelog.md)。

## 开发与验证

```bash
npm ci
npm run typecheck   # 宿主 + 客户端双 tsconfig 类型检查
npm run build       # 构建 dist/ 与 dist/client.js（rolldown）
npm test            # 离线单元测试与回归套件（vitest）
npm run check       # 顺序执行 typecheck → build → test
```

## 许可

MIT，与上游一致。版权归 `dsh-bundle-antigravity-acp contributors`；本分支的修改同样以 MIT 发布。
