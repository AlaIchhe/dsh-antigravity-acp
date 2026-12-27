<p align="center">
  <img src="icon.svg" width="96" height="96" alt="Antigravity ACP logo">
</p>
<h1 align="center">Antigravity ACP for DeepSeek Harness</h1>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  Use Google Antigravity models inside <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> while keeping DSH's tools, approvals, and sandbox.<br>
  Reuse your existing <code>agy</code> login, manage multiple personal accounts, pick native thought levels, and track live plan quotas right in DSH.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-bundle-antigravity-acp"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-bundle-antigravity-acp?color=427ded"></a>
  <a href="https://www.npmjs.com/package/dsh-bundle-antigravity-acp"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-bundle-antigravity-acp?color=2f9e44"></a>
  <a href="https://github.com/AlaIchhe/dsh-antigravity-acp/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AlaIchhe/dsh-antigravity-acp/actions/workflows/ci.yml/badge.svg"></a>
  <a href="#compatibility"><img alt="DSH ^0.4.0-rc.1" src="https://img.shields.io/badge/DSH-%5E0.4.0--rc.1-318ccf"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-7461d5"></a>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> · <a href="#quick-start">Quick Start</a> · <a href="#daily-use">Daily Use</a> · <a href="#faq">FAQ</a> · <a href="docs/configuration.md">Configuration</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/screenshots/quota-popover-dark.png">
  <source media="(max-width: 600px)" srcset="assets/screenshots/quota-popover-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/features-dark.png">
  <img src="assets/readme/features-light.png" alt="Expand the quota pill beside the composer to inspect remaining quota windows and reset times per model group.">
</picture>

*Screenshots show sample data. Actual available models and quotas depend on your Antigravity account.*

## Highlights

- **Official ACP v1, DSH-owned tools**: Drives the official `agy acp` binary over stdio while routing every tool call back to DeepSeek Harness over a private loopback multi-scope MCP bridge—preserving DSH's permission approvals, sandbox, and audit trail.
- **Shared per-account processes & session continuity**: Concurrent conversations share a single long-lived `agy` process per account with idle recycling, cross-restart `session/resume`, sub-session `session/fork`, and budget-aware cold replay for long tool histories.
- **Isolated multi-account management & live quota views**: Every account runs in its own isolated directory managed from Settings—supporting Google OAuth sign-in (including headless callback paste), Refresh Token import, Enterprise LLM Gateway import (one-click import & optional auto/manual sync from host `~/.gemini/config/config.json` such as `cc-switch`, or manual form/JSON paste), and one-click CLI installation on Linux, macOS, and Windows. Quota views use SWR caching plus real-time event streaming so UI updates stay fast and proxy-safe.
- **Native thought levels & multimodal support**: Exposes each model's declared `thought_level` options directly in DSH's reasoning menu, supports image attachments, and offers opt-in Nano Banana image generation behind strict path guards.
- **Contract-tested against real `agy` releases**: SHA-256 contract snapshots, live zero-token binary checks, and automated unit/UI tests.

## Quick Start

### Compatibility

| Plugin | DeepSeek Harness | Recommendation |
| --- | --- | --- |
| **3.x** | `^0.4.0-rc.1` | Upgrade DSH first. Keep your existing accounts and settings. |
| **2.7.1** | `0.3.x` or `0.4.0-alpha` | Pin `dsh-bundle-antigravity-acp@2.7.1` until you upgrade DSH. |
| **1.3.23** | `0.2.x` | Stay on `1.3.23` until upgrading DSH. |

Requirements for `3.x`:
- Node.js `^24.22.3` or `>=26.13.1`
- A Google account with access to Antigravity, or an Enterprise LLM Gateway configuration (`~/.gemini/config/config.json`)
- Official `agy` CLI `1.5.32+` recommended (verified through `1.6.4`; minimum supported `1.5.28`; `1.5.32+` enables `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` for expanded context windows). Don't have `agy` installed yet? You can install it directly from the plugin settings page.

### 1. Install the bundle

Run this on the host running DeepSeek Harness (replace `web` with your target profile if different):

```sh
dsh plugin --profile web add dsh-bundle-antigravity-acp
```

<details>
<summary>Still on DSH 0.2.x? Expand for the 1.3.23 command</summary>

```sh
dsh plugin --profile web add dsh-bundle-antigravity-acp@1.3.23
```

</details>

Reload your DSH service as prompted, refresh the browser, and open **Settings → Antigravity ACP → Accounts**.

### 2. Connect an account

All accounts in `2.6.x` are stored in isolated directories managed by the plugin (host `~/.gemini` credentials are never reused implicitly). If `agy` is missing, click **Install official CLI** first. Then connect an account via any of the three options:

- **Add account**: Complete Google OAuth sign-in (with headless callback paste supported); defaults to the account email as the title.
- **Import RT**: Migrate your own Refresh Token verified directly by the official `agy` CLI.
- **Import gateway**: Import an Enterprise LLM Gateway config—either one-click from host `~/.gemini/config/config.json` (e.g. `cc-switch`, with optional automatic and manual sync) or by filling in fields / pasting `config.json`.

Click **Use account** whenever you want to switch between multiple accounts, and ensure your target account has the **Active** badge.

<details>
<summary>Preview account settings</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/settings-dark.png">
  <img width="645" src="assets/screenshots/settings-light.png" alt="Accounts tab showing connected accounts and plan quotas.">
</picture>

</details>

### 3. Send your first message

Open the DSH model picker, choose a model under **Antigravity (ACP)**, and send `Reply with OK only`. Once that succeeds, try a read-only tool prompt in a workspace directory (e.g., `List top-level files in the current directory without modifying anything`) to confirm DSH tool approvals work end to end.

## Daily Use

- **Curate your model list**: Toggle models in **Settings → Antigravity ACP → Models**. Changes apply immediately without interrupting active chats.
- **Switch thought levels**: Use DSH's native reasoning-effort menu. Available levels adapt to each model automatically.
- **Inspect remaining quota**: Click the quota pill next to the composer to view remaining windows and reset times per model group. When a group has multiple windows (e.g., 5h and weekly), the pill shows the lowest remaining percentage.
- **Resume work across restarts**: Multiple conversations can run in parallel. After DSH restarts or idle processes recycle, the plugin automatically attempts `session/resume` when local mappings and upstream state allow.

## FAQ

**Do I need a separate API key?**

No for standard Google OAuth accounts—the plugin drives the official `agy` CLI using your Antigravity account and does not grant extra model access or quota. If you route through an Enterprise LLM Gateway (e.g. via `cc-switch`), use **Import gateway** in **Settings → Antigravity ACP → Accounts** to import your host `~/.gemini/config/config.json` (with auto/manual sync) or enter your gateway URL and key directly.

**How do I sign in on a headless server without a browser?**

In the **Accounts** tab, click **Add account**, copy the sign-in URL, complete authorization in your local browser, then paste the redirected callback URL or authorization code back into **Submit callback**. Never share callback URLs or tokens in chat or issues.

**I am signed in, but Antigravity does not appear in the model picker.**

Open the **Models** tab, click **Refresh catalog**, and make sure not all models are hidden (click **Show all** if needed). If the catalog is still empty, verify `agy` works directly on the DSH host for that account.

**The plugin cannot find `agy`, or I need an outbound proxy.**

Set **Official agy CLI path** or **Outbound proxy URL** under **Connection & Advanced** and click **Save advanced settings**. See [Configuration](docs/configuration.md) for environment variables and hot-reload rules.

**No quota pill is shown, or quota data looks stale.**

Make sure the selected model belongs to Antigravity and **Show quota pill beside composer** is enabled under **Connection & Advanced**. You can always click **Refresh quota** on the **Accounts** tab.

Hit `incompatible-version` during installation? Check [Compatibility](#compatibility) and [Upgrade & Troubleshooting](docs/reference.md#升级与排障).

## Architecture & Privacy

![Conversations travel over ACP to agy while DSH tool calls return through a private loopback MCP bridge for host approval and execution.](assets/banner.svg)

This is an independent open-source plugin, not an official Google product. It communicates with `agy acp` on the DSH host over [Agent Client Protocol](https://agentclientprotocol.com/). Prompts and tool outputs returned to the model are processed by the official CLI; the local MCP bridge executes tools on the host, not model inference.

All connected accounts are isolated in separate local directories under `~/.antigravity-acp-accounts/<id>` (overridable via `AGY_ACP_ACCOUNTS_DIR`) and managed exclusively inside the plugin. Multi-account and token migration features are strictly for managing your own personal accounts—do not share, pool, or resell accounts. See [SECURITY.md](SECURITY.md) for our threat model and vulnerability disclosure policy.

## Documentation & Contributing

| Topic | Document |
| --- | --- |
| Proxy, CLI paths, timeouts & env vars | [docs/configuration.md](docs/configuration.md) |
| Architecture, permissions, session continuity & protocol limits | [docs/reference.md](docs/reference.md) · [docs/claims.md](docs/claims.md) |
| Contributing guide, local build & test workflow | [CONTRIBUTING.md](CONTRIBUTING.md) · [docs/development.md](docs/development.md) |
| Security policy & vulnerability reporting | [SECURITY.md](SECURITY.md) |
| Release history | [CHANGELOG.md](CHANGELOG.md) · [docs/changelog.md](docs/changelog.md) |

Contributions and issue reports are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and use our [GitHub Issue templates](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/new/choose) when reporting bugs (remember to redact tokens, OAuth callback URLs, and sensitive logs).

Licensed under the [MIT License](LICENSE).
