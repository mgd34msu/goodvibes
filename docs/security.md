# GoodVibes v4 Security Model

GoodVibes v4.3.0 enforces defense in depth across its spine, drivers, tools, daemon, remote protocols, and all 37 opt-in modules, continuously verified by **19 automated CI validation checks** (`bun run validate`).

---

## Core Security Controls

### Bounded Shell AST Walker, `PolicyGate` & `ProductReachProbe` (`@goodvibes/policy`, `@goodvibes/judgment`)

- **Bounded Shell AST Walker (`packages/policy/src/shell-ast/`)**: Every shell command is parsed through a bounded AST tokenizer and walker (`walkShellCommand`) before evaluation. It unwraps nested wrappers and execution chains (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `find -exec`, `parallel`, `nohup`, `nice`, `time`, `command`, `exec`, `systemd-run`, `strace`), tracks variable assignments, `$(...)` / backtick substitutions, unquoted heredocs, redirections, `cd`/`pushd` transitions, and bounded local script reads, failing conservatively on opaque control flow.
- **`ProductReachProbe` (`packages/policy/src/product-reach.ts`)**: Inspects parsed programs, path candidates, container bind mounts, `tar`/`rsync`/`socat`/remote-shell arguments, inline interpreters, and environment mutations to prevent untrusted commands from reaching or modifying GoodVibes state directories (`~/.goodvibes/`), vault files, daemon credentials, or policy configuration.
- **Owner & Built-In `never-run` Hard Safety Rail**: Built-in catastrophic patterns (`rm -rf /`, `rm -rf ~`, fork bombs, `mkfs`, raw block-device `dd` / redirection, `chmod -R 777 /`) and owner-registered `permissions.neverRun` patterns are unconditionally denied **across every autonomy level — including `yolo`**.
- **Model-Agnostic Decisions System**: Supports hosted Jev or any self-hosted System One-compatible decision model with ordered failover across **22 core security batteries** (part of **84** registered System One batteries across the platform). At `medium` a confident no denies and an unsure answer asks you. At `high` the model decides alone and asks you only about extremely serious damage that can't be undone. `max` and `yolo` use no model. With no decision model set, or while it doesn't answer, `medium` and `high` act like `max`. See [Autonomy Slider & Permissions](autonomy-and-permissions.md).
- **Deletions By Their Actual Path**: At every level, `yolo` included, a deletion that names its target by a wildcard, a `{…}` pattern, a variable, a `$(...)` or a loop value, or that doesn't show it at all (`find -delete`, `xargs rm`, `git clean -fd`), is not run. The same goes for deletions in Python, JavaScript, Perl, Ruby and PHP code in the command. The agent is told to name the paths. The real location, with links followed, is checked against the `never-run` list.
- **Managed Policy & Tiered Durable Permission Rules**: Immutable operator/enterprise policy ceilings (`managed-policy.ts`) layer above session settings. What you allow for the session, the workspace or always is kept in SQLite (`permission_rules`) and never covers more than the card said: commands with the same first two words, exactly one command, a website, a file, or a tool with its target.
- **Persistent Taint & Exposure Boundaries**: Reading untrusted external content (web fetch, browser pages, email, MCP tool outputs) records a durable SQLite `session_exposure` entry (`ExposureTracker` and `UntrustedContentLedger`) that survives daemon restarts and propagates via `exposure.inherit` to forked sessions and spawned child subagents until explicitly cleared by the owner (`exposure.clear`) or a fresh session is started. It has no limit on the number of sources. It labels what comes from outside and is no reason by itself to ask, refuse or lock a session.
- **Your Account on Chat Channels**: From Slack, Discord and WhatsApp set to accept any number, only accounts you have added can write to GoodVibes. The list is checked on every message, also on Slack's webhook, and with no account added nothing gets through. See [Your Account on Chat Channels](./modules-and-mcp.md#your-account-on-chat-channels).

### OS Process Containment (`@goodvibes/sandbox`)

- **Linux `bubblewrap` (`bwrap`), Landlock / cgroup v2 & macOS Seatbelt**:
  - Primary Linux isolation (including Windows via WSL2) runs under `bwrap` with isolated mount/PID/IPC/UTS namespaces, `--new-session` (TIOCSTI defense), `--die-with-parent`, read-only system trees (`/usr`, `/bin`, `/lib`, `/opt`, `/nix/store`, `/etc`), tmpfs overlays hiding `~/.goodvibes` and sensitive `$HOME` paths, private per-command temp directories, cgroup v2 resource limits when available, and optional `--unshare-net`.
  - On Linux kernels with Landlock LSM enabled where `bwrap` is unavailable, `@goodvibes/sandbox` detects and falls back to kernel **Landlock** (`landlock_create_ruleset`, `landlock_add_rule`, `PR_SET_NO_NEW_PRIVS`, `landlock_restrict_self`).
- **macOS Seatbelt (`sandbox-exec`)**: `(deny default)` allowlist profiles restricting writes to the workspace `cwd` + the Git folder of its repository (without its hooks and settings, if that folder lies outside of `cwd`) + private temp directory + `/dev/null`, with explicit `file-read*` denials over sensitive `$HOME` credential/keychain/browser/`.goodvibes` paths plus `/etc/shadow` and `/etc/master.passwd`, and optional `(deny network*)`.
- **Sanitized Child Environments**: For GoodVibes' own agent, tools and MCP servers, strips ambient secret environment variables and dynamic-linker / runtime injection variables (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `NODE_OPTIONS`). External programs (Claude Code, Codex, OpenCode, Muse, ACP agents) get your own environment.
- **Canonical Containment Enforcement**: Core shell tools and out-of-process stdio MCP servers of GoodVibes' own agent route through `wrapContainedCommand` / `runContained`, enforced via AST checks in `scripts/architecture-check.ts`. With **OS Contained Sandbox** switched off in the settings, the agent's own commands and Python code run without the sandbox; plan sessions, read-only folders, calls that ask for the sandbox or for no network, and a managed policy that requires it keep it. External programs run without the sandbox unless a managed policy requires OS containment, in which case they are contained or do not start.

### Passwords & Keys: Readable in Your Work, Hidden in Logs (`@goodvibes/redaction`)

- **The agent reads and writes what is there**: A password, key or card number in a file, a command's output, a web page, a mail or your message reaches the agent as it is, and it can use it like any other text. The conversation, exported sessions, shared links and hand-offs to another machine hold the same text.
- **Logs are cleaned**: The service's log output, telemetry and traces, and support bundles have passwords, keys, tokens and payment card numbers replaced by `[REDACTED]`.
- **Deterministic tiers**:
  - `local`: Masks verified credentials, inline secrets, and Luhn+IIN payment cards ONLY — strictly idempotent and never hiding `/home/<user>` or collapsing normal text to `[REDACTED]`.
  - `export`: Takes out the home folder, the user name and the owner profile (used for exported sessions and shared links). Passwords stay readable, so treat an export as you treat the session itself.
  - `log`: `local` + `export` (used for traces and `support-bundle`).
  - `telemetry`: Metadata and counters only (withholds free-text content).
- **GoodVibes' own keys**: Error texts of services GoodVibes calls with a stored key never show that key, and the vault never hands a stored value to the agent.
- **Payment Cards (`mod-payments`)**: The card number, its expiry date and its CVV are stored encrypted in the vault, in one entry per card. They go only into the payment page of the shop a purchase was opened for. The agent, the logs and the answers of the service show the last four digits, and whether a CVV is stored. The number and the CVV can be entered only on the machine GoodVibes runs on, not from a paired phone or over the relay. You are asked about every purchase; see [Purchases](autonomy-and-permissions.md#purchases) for what happens without an answer.

### Write-Only Encrypted Vault & OS Keychain Custody (`@goodvibes/secrets`)

- **AAD-Bound AES-256-GCM v2 Vault (`~/.goodvibes/v4/secrets.enc`)**: Every stored entry is encrypted with per-entry AAD (`['goodvibes.secrets.v1', secretKey]`) inside an outer AAD-bound envelope (`goodvibes.secrets.v2`) to prevent cross-key ciphertext substitution, persisted with atomic temp-file + rename writes and cross-process SQLite write locking (`secrets.lock.sqlite`).
- **OS Keychain Master-Key Custody**: Automatically stores the 32-byte master key in the platform OS keychain — **macOS Keychain**, **Linux Secret Service**, or **Windows DPAPI** — writing only a non-secret SHA-256 fingerprint (`secrets.key.meta`) on disk and securely wiping and unlinking plaintext `secrets.key` on migration (with `0600` file fallback on headless/isolated hosts and for a service that cannot reach the keychain).
- **Write-Only RPC Surface & Scope Registry**: Daemon RPC exposes `secrets.set`, `secrets.list` (metadata only), and `secrets.delete` — secret values are never returned in plaintext over RPC. Every key is classified in `CredentialScopeRegistry` (**146** declared keys across `daemon-needed` vs `surface-local`, enforced by `scripts/credential-scope-check.ts`). External secret references (such as `op://` via `secrets-1password`) resolve lazily without copying plaintext into disk config.

### Git Execution Hardening (`@goodvibes/vcs-git`)

- Invokes Git through a strict hardened flag profile disabling hooks (`core.hooksPath=/dev/null`), `core.fsmonitor`, `core.sshCommand`, remote/external protocols (`protocol.*.allow=never`), submodule recursion, external diff/merge/editor/gpg/credential helpers, and automatic GC.
- Validates repository layouts, gitfiles, symlinks (bounded hop cap), config includes (bounded depth and file count), and index size limits before executing workspace Git operations (`GitHardeningError`).

### Per-Principal Daemon Isolation & Remote Access (`apps/daemon`, `@goodvibes/relay-protocol`, `mod-remote-access`, `mod-cloudflare`)

- **Per-Principal WS/SSE/RPC Isolation (`apps/daemon/src/auth-principals.ts`)**: Enforces strict separation across `owner`, paired device, restricted device, peer-link, and session-scoped principals across HTTP endpoints, WebSocket subscriptions, SSE streams, and RPC dispatch. Snapshots and event envelopes are sanitized per principal so restricted or session-scoped clients cannot observe unrelated domains or sessions.
- **Local Loopback Auth & Auto-Connect**: Daemon stores a `0600` bearer token in `~/.goodvibes/v4/daemon.json` and verifies tokens in constant time. Local browser auto-connect at `http://localhost:4878/` requires a same-origin `POST /api/local-session` presenting a daemon-minted bootstrap header (`x-goodvibes-local-bootstrap`), verified `Sec-Fetch-Site: same-origin` / `Host` / `Origin` match, and Linux `/proc/net/tcp*` peer-UID verification (failing closed to explicit bearer sign-in when peer-UID verification is unavailable).
- **Noise-NK E2EE Relay & WebAuthn Passkey Step-Up**: Remote relay traffic uses a Noise-NK-shaped handshake (`P-256` and `X25519`) with `aes-256-gcm` / `chacha20-poly1305` AEAD, transcript- and counter-bound AAD, and deterministic SAS verification codes. Privileged remote RPCs enforce WebAuthn passkey step-up (`ES256`, `EdDSA`, `RS256`) with bounded CBOR parsing and monotonic `signCount` clone detection.
- **Cloudflare Zero Trust & Peer Links**: Verifies Cloudflare Access JWTs (`RS256`/`ES256`) against cached JWKS endpoints, blocks cross-origin/HTTP-downgrade redirects when forwarding Access service-token headers, and holds sessions started or handed over through a peer link at or below the level picked for that link.

### SSRF & DNS Rebinding Protection (`packages/sandbox/src/ssrf.ts`)

- Single canonical containment module across all packages and opt-in modules (enforced by `scripts/architecture-check.ts`).
- Blocks loopback, RFC1918, CGNAT, multicast, Teredo/ISATAP/ULA/link-local IPv6, and cloud metadata IPs (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`) across literal hosts, DNS resolution, and every redirect hop, using DNS-pinned HTTP requests and strictly bounded response readers.

### Sandboxed Plugins & Hardened MCP (`packages/tools-core`)

- **Unified WHATWG HTML5 Sandbox Sanitizer (`@goodvibes/client-runtime/sandbox-html`)**: Both `/api/mcp/apps/:name` and `/api/plugins/panel-html/:pluginId/:panelId` plus `apps/web` share one `parse5` WHATWG HTML5 §13.2 serializer (`scriptingEnabled: false`) with dual-mode post-emit round-trip verification (`assertSafeFinalHtml`), opaque CSP with `frame-ancestors`, and mandatory single-shot `MessageChannel` liveness handshakes in `McpAppFrame`.
- **QuickJS-WASM Plugin Sandbox & Triple-Parser Macro Blocking**: Runs `untrusted` and `limited` plugins with zero host globals, triple-parser import-macro blocking (`TypeScript` AST + `Bun.Transpiler.scanImports` + `@ast-grep/napi`), confined `goodvibes plugin build`, transitive relative-only import validation confined to the plugin directory, 64 MiB heap / 256 KiB stack / 10 s timeout caps, Ed25519 manifest + code-digest signature verification, SHA-256 pinned USTAR bundle unpacking, and content-bound trust tiers (`plugin-trust.json`).
- **MCP Pinning, OAuth 2.1 & Elicitation**: Pins discovered MCP tool schemas by SHA-256 digest (`McpToolPinStore`) to block rug-pull schema tampering, enforces SSRF checks across HTTP/SSE MCP transports and OAuth 2.1 discovery/DCR endpoints, and validates `elicitation/create` payloads against strict schema and policy rules.

### Read-Only v3 Migration & Antigravity Safety Policy

- **Read-Only One-Way v3 Migration (`packages/import-v3`)**: Never mutates v3 files by default; imports into isolated `~/.goodvibes/v4/goodvibes.db` and never auto-decrypts v3 encrypted secrets. Organizing loose legacy `~/.goodvibes/*` files into `~/.goodvibes/v3/` happens only on explicit `--archive-v3` opt-in.
- **Antigravity (`agy`) Safety Rule**: `packages/driver-antigravity` is tested only against local stubs (`spawnImpl`). No live or E2E testing is performed against Antigravity — enforced by AST check in `scripts/architecture-check.ts`.
