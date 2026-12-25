# Contributing to Antigravity ACP for DeepSeek Harness

Thank you for your interest in contributing! Whether you are fixing a bug, improving documentation, or adding a feature, this guide explains how to get set up quickly.

> **No private tooling required:** External contributors **do not** need any reverse-engineering directory or local `agy` installation to build, lint, typecheck, or run the full offline unit/UI test suite. Everything runs cleanly with `npm ci && npm run check`.

## Prerequisites

- **Node.js**: `^24.22.3` or `>=26.13.1` (matching `package.json#engines.node`)
- **npm**: bundled with Node.js

## Quick Contributor Workflow

1. Fork and clone the repository:
   ```sh
   git clone https://github.com/<your-username>/dsh-antigravity-acp.git
   cd dsh-antigravity-acp
   npm ci
   ```
2. Run the full offline check (identical to PR CI):
   ```sh
   npm run check
   ```
   This runs:
   - `npm run check:baseline` — verifies the SHA-256 integrity of the committed contract snapshot
   - `npm run lint` — Biome formatting and lint checks
   - `npm run typecheck` — TypeScript checks for both host (`tsconfig.json`) and web client (`tsconfig.client.json`)
   - `npm run build` — builds host `dist/` and bundles `dist/client.js` via Rolldown
   - `npm run test:unit` — runs all offline unit, contract-gate, and happy-dom Web UI tests (`AGY_REAL_ACP=0`)

3. Make your changes and add or update regression tests under `tests/`.
4. Format and verify before opening a PR:
   ```sh
   npm run lint:fix
   npm run check
   ```

> **Note on `npm test`:** Running bare `npm test` includes live integration suites that may invoke a locally signed-in `agy` binary and consume real quota. Always use `npm run test:unit` or `npm run check` for offline development.

## Architecture Overview

```text
DSH Host (Cordis)
  └─ src/index.ts (Composition Root)
       ├─ src/session/        Adapter, RoundOrchestrator, SessionCoordinator, SessionLifecycle, CatalogStore
       ├─ src/bridge/         Private loopback multi-scope MCP bridge, OTel receiver, tool schema & RE2 sanitizer
       ├─ src/protocol/       ACP v1 stdio JSON-RPC link & buffered stream
       ├─ src/runtime/        Shared per-account ACP runtime, managed agent, proxy, CLI installer, redaction
       ├─ src/accounts/       Isolated account directories, OAuth/RT transactions, AccountsManager
       ├─ src/remote/         remote:antigravity Typert RPC service & SWR QuotaStore
       ├─ src/shared/         Zero-Node shared RPC contract, model grouping & i18n message descriptors
       └─ src/client/         React/TSX Web UI (Settings tabs, composer quota pill, model menu)
```

For deeper module responsibilities and protocol details, see [docs/development.md](docs/development.md) and [docs/reference.md](docs/reference.md).

## Guidelines for Pull Requests

- **Keep changes focused**: One bug fix or feature per PR makes review faster and safer.
- **Respect the contract baseline**: Do not manually edit `tests/contracts/fixtures/agy-contract-snapshot.json` to work around failing assertions—its SHA-256 integrity is mechanically verified. Upstream `agy` contract updates are handled separately by maintainers using `npm run contract:sync`.
- **Keep user-facing strings localizable**: Client UI strings live in `locale/en.json` and `locale/zh.json`. Host RPC messages should provide structured `messageKey` / `messageParams` alongside fallback `message` strings whenever shown in the UI.
- **Never commit secrets or real user data**: Do not commit tokens, OAuth callbacks, personal account paths, or unredacted transcripts.
- **Commit style**: Conventional Commits are preferred (`fix(session): ...`, `feat(client): ...`, `docs: ...`, `chore(ci): ...`).

## Maintainer-Only Workflows

Synchronizing upstream `agy` contract snapshots (`npm run contract:sync`) and running live binary / quota-consuming smoke tests (`npm run check:contract:live`, `npm run test:real`) are documented separately in [docs/development.md](docs/development.md).

## Code of Conduct

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md) in all project spaces.
