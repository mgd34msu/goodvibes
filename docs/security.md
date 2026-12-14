# GoodVibes v4 Security Model

GoodVibes v4 enforces defense in depth across its spine, drivers, tools, daemon, and all 35 opt-in modules, backed by **12 automated CI validation gates** (`bun run validate`).

---

## Core Security Controls

- **Model-Agnostic Decisions System (`packages/judgment` + `packages/policy`)**: Supports hosted Jev or any self-hosted System One-compatible decision model with ordered failover and 8 specialized decision batteries (`tool`, `shell-exec`, `edit-target`, `link-host`, `egress`, `payment`, `browser-action`, `memory-promotion`). Confident negative readings deny; unsure or unavailable readings fail safe to `ask`. Without a configured decision model in `medium` / `high` (`jev-decides`), writes, shell exec, network, and admin actions fail safe to `ask`.
- **Owner & Built-In `never-run` Hard Safety Rail**: Built-in catastrophic patterns (`rm -rf /`, `rm -rf ~`, fork bombs, `mkfs`, raw block-device `dd` / redirection, `chmod -R 777 /`) and owner-registered `permissions.neverRun` patterns are enforced **even in `yolo` mode**, with wrapper unwrapping across `sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `nohup`, `nice`, `time`, `command`, and `exec`.
- **Persistent Taint & Exposure Boundaries**: Reading untrusted external content (web fetch, browser, email, external channels, MCP tool outputs) records a durable SQLite `session_exposure` entry that survives daemon restarts and propagates via `exposure.inherit` to spawned child subagents and forks. Exposure stays sticky until explicitly cleared by the owner (`exposure.clear`) or a fresh session is started.
- **Tiered Durable Permission Rules**: Remembered `workspace` and `always` rules support `toolName`, `commandPrefix`, and `pathPrefix` scoping, stored in SQLite (`permission_rules`).
- **3-Tier Redaction (`packages/redaction`)**:
  - `local`: masks verified credentials, inline secrets, and Luhn+IIN payment cards ONLY — strictly idempotent and never hiding `/home/<user>` or collapsing normal terminal/tool output to `[REDACTED]`.
  - `export`: `local` + owner-profile and home-path/username anonymization (used for session export and `support-bundle`).
  - `telemetry`: metadata and counters only (withholds free-text content).
- **OS Sandboxing (`packages/sandbox`)**:
  - Linux `bwrap`: isolated mount/PID/IPC/UTS namespaces, `--new-session` (TIOCSTI defense), `--die-with-parent`, read-only `/usr`, `/bin`, `/lib`, `/opt`, `/nix/store`, `/etc`, tmpfs state cover over `~/.goodvibes`, optional `--unshare-net`.
  - macOS Seatbelt (`sandbox-exec`): write allowlist restricted to `cwd` + `/tmp` + `/dev/null`, explicit `file-read*` denials over sensitive `$HOME` credential/keychain/browser/`.goodvibes` paths plus `/etc/shadow` & `/etc/master.passwd`, optional `(deny network*)`.
  - Sanitized child environments strip ambient secret keys and dynamic-linker injection variables (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `NODE_OPTIONS`).
  - Core shell tools, external CLI harnesses, and out-of-process stdio MCP plugins route through `wrapContainedCommand` / `runContained`, enforced by `scripts/architecture-check.ts`.
- **Encrypted Secrets & Scope Registry (`packages/secrets`)**: AES-256-GCM at-rest secret storage (`0600` keyfile, atomic temp-file + rename persistence at `~/.goodvibes/v4/secrets.enc`) enforcing `CredentialScopeRegistry` (116 declared keys across `daemon-needed` vs `surface-local`, verified by `scripts/credential-scope-check.ts`).
- **SSRF & DNS Rebinding Protection (`packages/sandbox/src/ssrf.ts`)**: Single canonical containment module across all packages and opt-in modules (enforced by `scripts/architecture-check.ts`) — blocks loopback, RFC1918, CGNAT, multicast, Teredo/ISATAP/ULA/link-local IPv6, and cloud metadata IPs (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`) across literal hosts, DNS resolution, and every redirect hop, plus strictly bounded response stream readers.
- **MCP Tool Pinning & OAuth Safety (`packages/tools-core`)**: Pins discovered MCP tool schemas by SHA-256 digest (`McpToolPinStore`) to detect silent schema tampering, enforces SSRF checks on HTTP/SSE MCP transports and OAuth discovery/DCR endpoints, and validates redirect URIs strictly.
- **Daemon Auth, Pairing & E2EE Remote Relay (`apps/daemon`, `modules/mod-remote-access`)**: Constant-time bearer verification, `0600` `daemon.json`, scoped single-use rate-limited pairing codes, strict `Origin` checks on WS upgrades and cookie logouts, step-up authentication on admin RPCs, monotonic permission ceilings for peer links, and end-to-end encrypted relay frames.
- **Read-Only One-Way v3 Migration (`packages/import-v3`)**: Never mutates v3 files by default; imports into isolated `~/.goodvibes/v4/goodvibes.db` and never auto-decrypts v3 encrypted secrets. Organizing loose legacy `~/.goodvibes/*` files into `~/.goodvibes/v3/` happens only when explicitly requested via `--archive-v3`.
- **Antigravity (`agy`) Safety Rule**: `packages/driver-antigravity` is built behind `AgentDriver` and unit-tested strictly against local stubs (`spawnImpl`). No live or E2E testing is performed against Antigravity until Google clarifies its Terms of Service and Acceptable Use Policy — enforced by AST check in `scripts/architecture-check.ts`.
