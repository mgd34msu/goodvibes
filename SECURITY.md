# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| GoodVibes v4 (`goodvibes-next`) | :white_check_mark: |
| Latest published v3 minor line | :white_check_mark: |
| Earlier minor or major lines | :x: |

Security fixes land on the active v4 line and latest published minor line. Upgrade to the latest release to receive security updates.

## Reporting a vulnerability

**Please do not file public GitHub issues for security vulnerabilities.**

Report security issues privately via GitHub private vulnerability reporting:

- **GitHub private vulnerability reporting**: Use the [Security tab](https://github.com/mgd34msu/goodvibes/security/advisories/new) on this repository

Include:
- A description of the vulnerability
- Steps to reproduce
- Potential impact assessment
- Any suggested mitigations (optional)

## Response SLA

| Severity | Initial Response | Fix Target |
|----------|-----------------|------------|
| Critical (CVSS 9.0+) | 24 hours | 7 days |
| High (CVSS 7.0–8.9) | 48 hours | 14 days |
| Medium (CVSS 4.0–6.9) | 5 business days | 30 days |
| Low (CVSS < 4.0) | 10 business days | Best effort |

Reporters will be notified when the vulnerability is confirmed, when a fix is staged, and when a release ships.

## Security Architecture (v4)

The full v4 security model is documented in [docs/security.md](./docs/security.md) and enforced by 12 automated validation gates (`bun run validate`):

- **Spine isolation & containment**: Core spine packages (`contracts`, `redaction`, `judgment`, `policy-jev`, `sandbox`, `secrets`, `kernel`) never import upward from `modules/` or `apps/`. All process spawning, symlink/workspace boundary checks, and SSRF/cloud-metadata URL validators live canonically in `@goodvibes/sandbox`.
- **OS Sandboxing**: Shell and MCP commands run via `runContained` / `wrapContainedCommand` using Linux `bwrap` (`--unshare-pid/ipc/uts`, `--new-session`, `--die-with-parent`, sensitive `$HOME` overlays) and macOS Seatbelt `(deny default)` allowlists with per-command private temp directories.
- **Policy & Decisions System**: 5 permission modes (`ask`, `jev-decides`, `plan`, `just-vibes`, `yolo`), owner & built-in `never-run` hard-deny rails enforced even in `yolo` mode, persistent SQLite `session_exposure` taint tracking, and model-agnostic System One / Jev evaluation with ordered fallbacks.
- **3-tier Redaction & Encrypted Secrets**: AES-256-GCM at-rest secrets store (`~/.goodvibes/next/secrets.enc`) with scope classification (`credential-scope:check`), runtime masking of stored secrets and Luhn+IIN payment cards across tool outputs, PTY streams, and turn events, and tokenized-only `mod-payments` storage (never storing raw PAN/CVV).
- **Antigravity (`agy`) Safety Rule**: `packages/driver-antigravity` is built behind `AgentDriver` and unit-tested strictly against local stubs; live/E2E Antigravity spawns remain disabled and blocked by CI AST checks pending Google ToS/AUP clarification.
- **Daemon & Remote Access**: Local bearer tokens (`0600` `daemon.json`), constant-time token verification, scoped single-use pairing codes with rate limiting, origin validation on WebSocket upgrades and pairing redemption, and read-only `~/.goodvibes/` v3 migration.
