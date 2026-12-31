# Changelog

All notable changes to **Antigravity ACP for DeepSeek Harness** (`dsh-bundle-antigravity-acp`) are documented in the single-source detailed changelog:

- Full release notes (Chinese, with PR/issue references and verification logs): **[docs/changelog.md](docs/changelog.md)**
- Published GitHub Releases: **[GitHub Releases](https://github.com/AlaIchhe/dsh-antigravity-acp/releases)**

## Recent Highlights

- **v3.0.5 (2026-12-31)**: Sync contract baseline to `agy 1.6.7`, drop retired OTLP contract fixtures and legacy `view_file` read-gate aliases in favor of a single `read_file` source of truth, classify `1.6.6` unsupported-location notices and non-interactive login hints, scope system-directory old-conversation cleanup with `--agent dsh-bridge`, and remove internal thin-barrel re-exports.
- **v3.0.4 (2026-12-30)**: Eliminate `path=full` budget deadlocks on long Strata/subagent sessions by evicting older `compact-checkpoint` cards (preserving the latest `spine-fold` and anchor card), protecting and fairly window-truncating oversized `subagent-settled` reports with structured `summary`/`senderSessionId` across full and delta paths, folding superseded `ContextForm` `snapshot`/`catalog` messages, stripping `retired` system notices under pressure, adding sanitized `sysSections` diagnostics ([#58](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/58)), and syncing the `agy 1.6.5` contract baseline.
- **v3.0.3 (2026-12-29)**: Fold superseded DSH `system-prompt` sections (such as old `tools:sdk` and `ops:catalog` blocks replaced after PTC dynamic tool discovery) across full and incremental prompt paths ([#56](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/56)), and emit sanitized oversize/continuation diagnostics without logging prompt text.
- **v3.0.2 (2026-12-29)**: Preserve `compact-checkpoint` summaries while omitting oversized `<recent-messages>` quotes ([#55](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/55)), compact MCP on-demand tool catalogs only after history elision, reject irreducible >140 KB ACP prompts before dispatch without closing healthy reused sessions, and upgrade `@agentclientprotocol/sdk` to `2.16.1`.
- **v3.0.1 (2026-12-28)**: Fix two gateway configuration file races (CodeQL #6 and #7), adopt official DSH RC service contracts, and retry settings writes only on explicit revision conflicts.
- **v3.0.0 (2026-12-27, breaking)**: Requires DSH `^0.4.0-rc.1` and Cordis 4.3. Uses `dsh-provider-ui@2.0.0` account and quota components. Upgrade the host first or stay on 2.7.1 for DSH 0.3 and 0.4 alpha.
- **v2.7.1 (2026-12-26)**: Adapt to `dsh-provider-ui@1.5.0` (localized optimistic rejection messages, reactive locale sync in model menu pane, stabilized slot bridge, React 19 & optimistic-queue retirement fixes) and DSH `v0.4.0-alpha.2` (`@deepseek-ai/dsh-*@0.4.0-alpha.2` / `cordis@4.2.2-alpha.4` baseline and `ImageAttachmentRef.coordinateSpace` resize notices).
- **v2.7.0 (2026-12-26)**: Import and sync isolated Enterprise LLM Gateway accounts from cc-switch, or enter settings manually. Isolate routing and model caches across accounts, guide users when no account is configured, and correct the login documentation ([#50](https://github.com/AlaIchhe/dsh-antigravity-acp/issues/50)).
- **v2.6.1 (2026-12-25)**: Resolve CodeQL `js/file-system-race` alert #5 in `tests/acp-runtime.test.ts` using atomic exclusive file creation (`flag: 'wx'`).
- **v2.6.0 (2026-12-25)**: **Breaking**: remove primary system account login (`primary`) in favor of pure plugin-managed isolated accounts with email-as-default title and zero-account empty states; adapt Web Client to `dsh-provider-ui@1.4.0` (`Menu`/`EmptyState`/`Text`/`Notice.action`, optimistic settings, DSH 0.4 services, bilingual RPC & UI i18n); resolve all CodeQL alerts and stabilize cross-platform CI (Ubuntu, macOS, Windows).
- **v2.5.2 (2026-12-24)**: Recognize `dsh-live-compact` checkpoints (`compact-checkpoint` / `spine-checkpoint` / `spine-fold`), harden long tool-continuation cold-replay byte budget elision, and sync `agy 1.6.4` contract baseline.
- **v2.5.1 (2026-12-24)**: Fix permanent `AGY_SESSION_UNRECOVERABLE` after foreign-provider tool switchback and extend progressive PTC SDK `system` compaction to DSH `0.4.x`.
- **v2.5.0 (2026-12-23)**: Non-breaking compatibility for DSH `0.4.0-alpha.1` while maintaining full DSH `0.3.x` support.
- **v2.4.10 (2026-12-23)**: Live CLI installation progress bar over `watchEvents` with reconnect replay.
- **v2.4.9 (2026-12-23)**: In-band denial for disallowed native reads (including offloaded text), Windows (`x64`/`arm64`) one-click `agy` CLI installation, and `agy 1.6.3` baseline sync.
