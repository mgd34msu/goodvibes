# Security Policy

## Supported Versions

| Version | Branch | Supported |
| --- | --- | --- |
| GoodVibes v4 (`4.7.x`) | `main` | :white_check_mark: |
| GoodVibes v3 (`v3.11.1`, archived) | `v3-archive` | :x: |
| Earlier minor or major lines | — | :x: |

Security fixes land on `main` (GoodVibes v4). Version 3 gets no security updates. Upgrade to the latest v4 release to receive them.

## Reporting a Vulnerability

**Please do not file public GitHub issues for security vulnerabilities.**

Report security issues privately via GitHub private vulnerability reporting:

- **GitHub private vulnerability reporting**: Use the [Security tab](https://github.com/mgd34msu/goodvibes/security/advisories/new) on this repository.

Include:
- A description of the vulnerability
- Steps to reproduce
- Potential impact assessment
- Any suggested mitigations (optional)

## Response SLA

| Severity | Initial Response | Fix Target |
| --- | --- | --- |
| Critical (CVSS 9.0+) | 24 hours | 7 days |
| High (CVSS 7.0–8.9) | 48 hours | 14 days |
| Medium (CVSS 4.0–6.9) | 5 business days | 30 days |
| Low (CVSS < 4.0) | 10 business days | Best effort |

Reporters will be notified when the vulnerability is confirmed, when a fix is staged, and when a release ships.

## Security Architecture (v4.7.1)

The full v4.7.1 security model is documented in [docs/security.md](./docs/security.md):

- **Spine Isolation & Canonical Containment**: Core spine packages (`contracts`, `redaction`, `judgment`, `policy`, `sandbox`, `secrets`, `kernel`) never import upward from `modules/` or `apps/`. All process containment, symlink/workspace boundary validation, Windows UNC normalization, and SSRF/DNS-rebinding validators live canonically in `@goodvibes/sandbox`.
- **OS Sandboxing (`@goodvibes/sandbox`)**: Shell tools and out-of-process stdio MCP servers of GoodVibes' own agent run via `runContained` / `wrapContainedCommand` using Linux `bubblewrap` (`--unshare-pid/ipc/uts`, a session without a terminal, `--die-with-parent`, read-only system mounts, sensitive `$HOME` overlays) with Linux Landlock where `bubblewrap` can't run, and macOS Seatbelt `(deny default)` allowlists (Windows runs via WSL2), plus stripped dynamic-linker and secret environments. Other agent programs (Claude Code, Codex, OpenCode, Muse, Antigravity, ACP agents) run as they do in your terminal, without this sandbox, unless a managed policy requires it.
- **Bounded Shell AST Walker, Policy Evaluator & `ProductReachProbe`**: Shell commands are parsed through a bounded AST walker that unwraps nested wrappers (`sudo`, `env`, `sh -c`, `eval`, `xargs`, `find -exec`, `parallel`, `watchexec`, `gdb`/`lldb`), handles flag arity, container build/write targets, nested SQL comments & DB CLI exec flags, locale-collation glob ranges, and auto-exec directory-tree writes, protects GoodVibes state directories, and enforces built-in and owner `never-run` hard-deny rails across every autonomy level — including `yolo`. What a session has read from outside is recorded in SQLite (`session_exposure`) and labelled for the agent.
- **Passwords & Keys Kept Out of Logs (`@goodvibes/redaction`)**: Passwords, keys, tokens and payment card numbers are taken out of the service's log output, telemetry, traces and support bundles. The agent, the conversation, exported sessions and shared links hold them as they are, so treat an export as you treat the session.
- **Payment Cards (`mod-payments`)**: The number and the CVV are stored only in the encrypted vault and go only into the payment page of the shop a purchase was opened for. The agent and the apps see the last four digits and the expiry date, which also stands in the database, unencrypted.
- **Write-Only Encrypted Vault & OS Keychain Custody (`@goodvibes/secrets`)**: AES-256-GCM v2 envelopes with per-entry and outer AAD (`~/.goodvibes/v4/secrets.enc`), OS keychain master-key custody (macOS Keychain, Linux Secret Service; without one, also in WSL2, a file only your account can read) with secure keyfile wipe on migration, write-only RPC surface (secrets are never returned in plaintext over RPC), and a scope for every credential key: needed by the service, or only by an app.
- **Git Hardening (`@goodvibes/vcs-git`)**: What GoodVibes does with Git itself runs without hooks, `fsmonitor`, external diff/merge tools, credential helpers, remote protocols, and submodule recursion, plus strict symlink, bundle, and bounded config/index checks. In a folder you trust, your own commits run your Git hooks in the sandbox, and pushes use your own sign-in ([more](./docs/security.md#git-execution-hardening-goodvibesvcs-git)).
- **Per-Principal Daemon Isolation, Unified HTML5 Sandbox & Remote Access**: Strict principal separation across owner, paired device, restricted device, peer-link, and session-scoped tokens across all RPC methods, HTTP, WebSocket, and SSE streams; constant-time bearer checks; local loopback auto-connect verified by same-origin bootstrap token and OS peer checks; unified `parse5` WHATWG HTML5 dual-mode iframe sanitization (`@goodvibes/client-runtime/sandbox-html`) with `MessageChannel` liveness for MCP Apps and plugin panels; Noise-NK E2EE relay framing (`@goodvibes/relay-protocol`); WebAuthn passkey step-up (`ES256`/`EdDSA`/`RS256` with `signCount` clone detection); and Cloudflare Zero Trust JWT verification.
- **Sandboxed Plugins & Pinned MCP (`@goodvibes/tools-core`)**: `untrusted` and `limited` plugins execute inside QuickJS-WASM with zero host APIs, triple-parser import-macro blocking (`TypeScript` AST + `Bun.Transpiler.scanImports` + `@ast-grep/napi`), confined plugin builds, Ed25519 signature verification, SHA-256 pinned USTAR bundles, and deny-by-default capabilities. MCP servers and the unified MCP Gateway enforce workspace pinning, SHA-256 tool schema pinning, OAuth 2.1 security checks, and strict `elicitation/create` validation.
- **Read-Only v3 Migration**: `importFromV3` never mutates v3 files by default and never auto-decrypts v3 `secrets.enc`; archiving loose legacy files into `~/.goodvibes/v3/` requires explicit `--archive-v3` opt-in.
