<p align="center">
  <img src="icon.svg" width="96" height="96" alt="Antigravity ACP logo">
</p>
<h1 align="center">Antigravity ACP for DeepSeek Harness</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  在 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 里使用 Google Antigravity 的模型，沿用 DSH 的工具、审批和沙箱。<br>
  可直接使用 <code>agy</code> 的登录状态，在 DSH 中切换个人账号、调整思考强度、查看剩余额度。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-bundle-antigravity-acp"><img alt="npm 版本" src="https://img.shields.io/npm/v/dsh-bundle-antigravity-acp?color=427ded"></a>
  <a href="https://www.npmjs.com/package/dsh-bundle-antigravity-acp"><img alt="npm 月下载量" src="https://img.shields.io/npm/dm/dsh-bundle-antigravity-acp?color=2f9e44"></a>
  <a href="https://github.com/AlaIchhe/dsh-antigravity-acp/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AlaIchhe/dsh-antigravity-acp/actions/workflows/ci.yml/badge.svg"></a>
  <a href="#兼容性"><img alt="DSH ^0.4.0-rc.1" src="https://img.shields.io/badge/DSH-%5E0.4.0--rc.1-318ccf"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-7461d5"></a>
</p>

<p align="center">
  <a href="#核心特性">核心特性</a> · <a href="#快速开始">快速开始</a> · <a href="#日常使用">日常使用</a> · <a href="#常见问题">常见问题</a> · <a href="docs/configuration.md">配置</a> · <a href="docs/changelog.md">更新</a>
</p>

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/screenshots/quota-popover-dark.png">
  <source media="(max-width: 600px)" srcset="assets/screenshots/quota-popover-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/features-dark.png">
  <img src="assets/readme/features-light.png" alt="展开输入框旁的额度标签，查看不同模型组的剩余额度和重置时间。">
</picture>

*截图使用示例数据。实际可用模型与额度以你的 Antigravity 账号为准。*

## 核心特性

- **官方 ACP v1 直连，工具权归属 DSH**：通过 stdio 驱动宿主机官方 `agy acp`，所有文件、命令与 MCP 工具经私有回环多作用域 MCP 桥返回 DSH 执行与审批，完整保留 DSH 沙箱和权限审计。
- **按账号共享常驻进程 & 跨进程会话恢复**：并发多对话共享常驻进程、自动空闲回收；支持 `session/resume`、`session/fork` 与长历史冷重放预算裁剪。
- **纯隔离多账号与实时额度**：所有账号均运行在独立隔离目录中，支持在设置页一键新增 Google OAuth 登录（含无头回调粘贴）、导入 Refresh Token，或导入 Enterprise LLM Gateway 网关配置（支持从本机 `~/.gemini/config/config.json` 如 `cc-switch` 一键导入并开启自动/手动同步，也支持手动填写或粘贴 JSON）；输入框旁与模型菜单提供 SWR 毫秒级非阻塞额度视图与实时事件推送。
- **原生思考强度与多模态**：动态对齐各模型声明的 `thought_level` 档位；支持图像输入与按需启用带路径守卫的内置 Nano Banana 生图。
- **契约门禁保障**：内置离线 SHA-256 契约快照与零 token 真机活体契约测试，紧跟官方 `agy` 与 DSH 版本演进。

## 快速开始

### 兼容性

| 插件 | DeepSeek Harness | 安装建议 |
| --- | --- | --- |
| **3.x** | `^0.4.0-rc.1` | 先升级 DSH，再升级插件；无需清空已有账号和配置 |
| **2.7.1** | `0.3.x` 或 `0.4.0-alpha` | 未升级宿主时请固定使用 `dsh-bundle-antigravity-acp@2.7.1` |
| **1.3.23** | `0.2.x` | 升级 DSH 前保留此版本 |

使用 3.x 需要 Node.js `^24.22.3` 或 `>=26.13.1`，以及有权使用 Antigravity 的 Google 账号或 Enterprise LLM Gateway 网关配置（`~/.gemini/config/config.json`）。官方 CLI `agy` 推荐并实测基线为 `1.5.32+`（已验证至 `1.6.4`，最低兼容 `1.5.28`，`1.5.32+` 起可通过 `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` 释放更高上下文窗口上限）。尚未安装 `agy`？可以稍后在插件设置页安装。

### 1. 安装插件

在运行 DSH 的机器上执行。以下以 `web` 为例；如果你使用其他 profile，请把 `web` 换成对应名称。

```sh
dsh plugin --profile web add dsh-bundle-antigravity-acp
```

<details>
<summary>仍在使用 DSH 0.2.x？展开查看安装命令</summary>

```sh
dsh plugin --profile web add dsh-bundle-antigravity-acp@1.3.23
```

</details>

按安装提示重载对应的 DSH 服务，刷新页面，打开 **设置 → Antigravity ACP → 账号**。

### 2. 连接账号

2.6.x 起所有账号均采用插件托管的独立隔离目录（不会隐式复用宿主机 `~/.gemini` 登录态）。如果页面提示缺少 `agy`，先点击 **安装官方 CLI**，随后按以下任一方式连接账号：

- **新增账号登录**：通过官方 Google OAuth 完成授权（支持服务器无浏览器回调粘贴），未填写备注名时默认以邮箱作为标题。
- **导入 RT**：迁移本人的 Refresh Token，由官方 `agy` 现场刷新校验。
- **导入网关配置**：支持从宿主机 `~/.gemini/config/config.json`（如 `cc-switch`）一键导入并开启自动同步/随时手动同步，也支持手动填写网关地址与 Key 或粘贴 `config.json`。

需要切换多个账号时点击目标账号的「使用此账号」，并确认要用的账号带有 **当前使用** 标记。

<details>
<summary>查看账号设置示例</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/settings-dark.png">
  <img width="645" src="assets/screenshots/settings-light.png" alt="账号页显示已连接账号及各自的套餐额度。">
</picture>

</details>

### 3. 发起第一次对话

打开 DSH 的模型选择器，在 **Antigravity (ACP)** 下选一个模型，发送「请只回复：连接成功」。收到正常回复就说明对话已经接通。

想再试试工具调用？在项目目录里发送「请列出当前目录的一级文件，不要修改任何内容」。如果 DSH 请求审批，先检查操作再决定是否允许。

## 日常使用

- **精简模型列表**：在「设置 → Antigravity ACP → 模型」关闭不常用的模型。开关即时生效，不中断正在进行的对话。
- **调整思考强度**：在对话中打开 DSH 的思考强度菜单。可选档位随模型变化，不需要为每个档位单独添加模型。
- **查看剩余额度**：点击输入框旁的额度标签，查看各组的剩余量和重置时间。一个模型组有多个百分比窗口时，标签显示其中最低的可用值。比如上图中，5 小时剩余 86%、每周剩余 62%，标签显示 **62%**。
- **继续之前的工作**：可以并行打开多个对话。重启 DSH 或空闲进程被回收后，插件默认尝试恢复原会话；是否能恢复取决于本地映射和上游会话状态。

## 常见问题

**需要单独申请 API Key 吗？**

普通 Google OAuth 账号不需要：插件通过官方 `agy` CLI 使用你的 Antigravity 账号，不提供额外的模型权限或额度。若你通过 Enterprise LLM Gateway（例如 `cc-switch`）接入，可在「设置 → Antigravity ACP → 账号」点击「导入网关配置」，一键导入并同步本机 `~/.gemini/config/config.json` 或手动填写网关地址与 API Key。

**服务器没有浏览器，怎么登录？**

在「账号」页点击「新增账号登录」，复制授权链接，在自己的浏览器中完成授权。把跳转后的回调地址或授权码粘贴回原设置页，点击「提交回调」。不要把这些信息发到聊天或 Issue 中。

**已登录，但模型选择器里没有 Antigravity？**

先在「模型」页点击「刷新模型目录」，再检查是否隐藏了全部模型。点击「全部显示」可以恢复显示。若目录仍为空，检查当前账号和运行 DSH 的机器能否正常使用 `agy`。

**找不到 CLI，或需要设置代理？**

在「连接与高级」中填写宿主机上的「官方 agy CLI 路径」或「出网代理地址」，点击「保存高级配置」。详见[配置指南](docs/configuration.md)。

**输入框旁没有额度，或数据没有更新？**

先确认当前模型属于 Antigravity，再检查「连接与高级」是否开启了「在输入框旁显示额度药丸」。关闭它会停止该入口的定时轮询，但仍可在「账号」页点击「刷新额度」。

安装时遇到 `incompatible-version`？请先[核对版本](#兼容性)，再查看[升级与排障](docs/reference.md#升级与排障)。

## 工作原理与隐私

![对话通过 ACP 交给 agy，DSH 工具调用经本地 MCP 桥返回宿主审批和执行。](assets/banner.svg)

这是第三方开源插件，并非 Google 官方产品。插件通过 [Agent Client Protocol](https://agentclientprotocol.com/) 与 DSH 宿主机上的 `agy acp` 通信。对话内容和返回给模型的工具结果会交给官方 CLI 处理；本地工具桥不代表模型在本地推理。

所有已连接账号均独立保存在本地隔离目录中（不复用宿主机终端 `~/.gemini` 登录状态），详见[账号与数据存储](docs/reference.md#账号与数据存储)。多账号及迁移功能仅供管理本人账号，请勿跨用户共享、池化或转售额度。安全边界与漏洞披露流程见 [SECURITY.md](SECURITY.md)。

## 文档与贡献

| 我想了解… | 从这里开始 |
| --- | --- |
| 代理、路径、超时与会话恢复 | [配置与环境变量](docs/configuration.md) |
| 工具权限、会话和协议限制 | [技术参考](docs/reference.md) · [上游行为验证记录](docs/claims.md) |
| 从源码安装、构建、测试或提交 PR | [贡献指南](CONTRIBUTING.md) · [开发与验证](docs/development.md) |
| 安全模型与漏洞反馈 | [安全策略](SECURITY.md) |
| 升级前后有哪些变化 | [更新记录](docs/changelog.md) · [CHANGELOG.md](CHANGELOG.md) |

欢迎提交 Pull Request 或通过 [GitHub Issues](https://github.com/AlaIchhe/dsh-antigravity-acp/issues) 反馈问题。请附上操作系统、DSH、插件和 `agy` 版本、复现步骤及脱敏后的报错，勿附令牌、授权链接或完整会话日志。

本项目采用 [MIT 许可证](LICENSE)。
