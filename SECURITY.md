# Security Policy

## Supported Versions

Active fixes target the latest published major release. The 3.x line requires DeepSeek Harness `^0.4.0-rc.1`.

| Version | Supported |
| --- | --- |
| `3.x` | Development; active once released |
| `2.x` | Until 3.0.0 is released |
| `1.3.x` (DSH 0.2.x legacy) | Security fixes only on critical issues, best-effort |
| `< 1.3` | No |

## Security Model & Boundaries

Because this plugin bridges DeepSeek Harness to the local `agy` binary and manages isolated account directories, we enforce the following defense-in-depth boundaries:

- **DSH-owned tool execution & approvals**: All workspace tools exposed to Antigravity run over a private `127.0.0.1` loopback MCP bridge using per-conversation random Bearer tokens and strict scope isolation. Tool execution still goes through DSH's own approval and sandbox policy.
- **Native tool gating**: By default, the managed agent configuration restricts `agy`'s built-in tools to prevent bypassing DSH approvals. Native `read_file`/`view_file` is only permitted for strictly validated session media paths, and optional `generate_image` (`enableNativeImageGeneration`) defaults to `false` with `PreToolUse` (`force_ask`) and workspace/session path guards.
- **Credential isolation**: Additional accounts run in separate directories (`~/.antigravity-acp-accounts/<id>` or `$AGY_ACP_ACCOUNTS_DIR/<id>`) with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, atomic writes, and fail-closed isolation verification (`.dsh-isolation-unverified`). System account credentials are never copied or modified.
- **Log & error redaction**: `src/runtime/redact.ts` redacts tokens, OAuth codes/callback URLs, authorization headers, and OTel bearer tokens from logs and RPC error messages.
- **Provenance**: npm releases are published exclusively via GitHub Actions with SLSA `--provenance` attestation.

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub issues, discussions, or pull requests.**

1. Use [GitHub Private Vulnerability Reporting](https://github.com/AlaIchhe/dsh-antigravity-acp/security/advisories/new) to report suspected vulnerabilities confidentially.
2. Include:
   - Affected plugin version, DSH version, `agy` version, and OS
   - Minimal reproduction steps or proof of concept
   - Expected vs. actual security boundary behavior
3. **Never attach** live refresh tokens, OAuth callback URLs, authorization codes, or unredacted session transcripts.

We aim to acknowledge reports within 72 hours and coordinate a fix and disclosure timeline with the reporter.
