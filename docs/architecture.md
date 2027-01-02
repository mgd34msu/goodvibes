# GoodVibes v4 Architecture

GoodVibes v4.7.1 is a strict layered workspace built on **Bun 1.3.14**, **strict TypeScript** (`exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, zero `any` and zero production double-casts enforced via AST), **React**, and **Tauri v2 (Rust)**.

---

## Monorepo Layout

```text
packages/     28 core platform spine, unified driver, protocol, and shared service packages
modules/      38 opt-in defineModule(...) extensions (lazily loaded, ModuleContext ABI, live-toggleable)
apps/         4 unified surfaces (cli, daemon, web/PWA, desktop) sharing one daemon & wire protocol
scripts/      19 automated CI validation checks, isolated test runner, docs generator, installers
docs/         User, operator, security, and generated LLM reference docs
```

### 1. Platform Spine (`packages/`)

Spine packages form the foundational core and **must never import upward** from `modules/` or `apps/` (enforced by `scripts/architecture-check.ts`):

| Package | Responsibility |
| --- | --- |
| `@goodvibes/contracts` | Canonical Zod schemas, RPC envelopes, 7 `DriverId`s, 5 `PermissionMode`s, 6 `AutonomyLevel`s, and event types |
| `@goodvibes/redaction` | Deterministic redactor for logs, traces, support bundles, exports and what the decision model is asked (tiers `local`, `export`, `log`, `telemetry`, `model`), credential detectors, and Luhn+IIN payment card masking |
| `@goodvibes/judgment` | Model-agnostic System One / Jev decision client, ordered fallbacks, confidence calibration, and decision battery framework |
| `@goodvibes/policy` | Policy evaluator, autonomy-to-mode resolution, bounded shell AST walker (`walkShellCommand`), `ProductReachProbe`, `never-run` hard-deny rail, what the decision model is asked about actions, managed policy overlays, `ExposureTracker`, `UntrustedContentLedger`, and the list of which key belongs to the service and which to an app (`credential-scope.ts`) |
| `@goodvibes/sandbox` | Canonical OS process containment (`runContained`, `wrapContainedCommand` for Linux `bwrap` + Landlock fallback and macOS Seatbelt), symlink/workspace boundary validation, local runtime discovery, safe regex compilation, and canonical SSRF / DNS-rebinding guards (`ssrf.ts`) |
| `@goodvibes/secrets` | Write-only AES-256-GCM v2 AAD-bound encrypted secret store (`~/.goodvibes/v4/secrets.enc`), OS keychain master-key custody (macOS Keychain, Linux Secret Service, Windows DPAPI), cross-process SQLite locking, atomic writes, external ref resolvers, and scope enforcement |
| `@goodvibes/kernel` | Atomic WAL `bun:sqlite` `EventSink`, `SessionEngine`, `EffectWorker`, command receipts, WebSocket outbox, and durable turn/session projections |

### 2. Unified `AgentDriver` Layer (`packages/driver-*`)

All engines implement the single `AgentDriver` contract in `@goodvibes/driver-core`:

- `@goodvibes/driver-native` — GoodVibes Native engine (default for unmapped providers), 54 built-in providers plus custom `~/.goodvibes/v4/providers.json`, `ModelCatalogService` (`models.dev` + live `/models` + local runtimes + same-tier `multi/<slug>` failover pools), resilient SSE stream sniffing across all 4 wire protocols (`openai`, `openai-responses`, `anthropic`, `google`), prompt caching, multi-strategy compaction, cloud/subscription OAuth, and parallel tool execution.
- `@goodvibes/driver-claude-code` — Your installed Claude Code, run through Anthropic's Agent SDK.
- `@goodvibes/driver-codex` — OpenAI Codex CLI harness.
- `@goodvibes/driver-opencode` — OpenCode CLI harness.
- `@goodvibes/driver-muse` — Muse CLI harness.
- `@goodvibes/driver-acp` — Bidirectional ACP (Agent Client Protocol) JSON-RPC 2.0 driver, stdio host, and first-class presets (`claude-code-acp`, `cursor-agent`, `kiro-cli`, `pi-acp`).
- `@goodvibes/driver-antigravity` — Antigravity (`agy`) driver with steer support and its own sign-in, via ACP.

### 3. Shared Services, Protocols & SDK (`packages/`)

- `@goodvibes/tools-core` — Built-in core tools (`read`, `write`, `edit`, `multi_edit`, `exec`, `glob`, `grep`, `fetch`, `web_search`, `repl`), semantic code index, Worker-isolated QuickJS-WASM sandboxed plugin host with persistent SQLite KV (`api.storage`), opt-in `--bundle-npm` bundler, opt-in dev hot reload, Ed25519-signed SHA-256 pinned capability bundles, and out-of-process MCP client/server (stdio, HTTP, SSE, OAuth 2.1 discovery/DCR/PKCE, SHA-256 tool digest pinning, `elicitation/create`).
- `@goodvibes/plugin-sdk` — Typed public SDK and contracts for authoring capability-gated GoodVibes plugins, panels, tools, hooks, and channels.
- `@goodvibes/relay-protocol` — Shared zero-knowledge E2EE Noise-NK handshake (`P-256` and `X25519`), `aes-256-gcm` / `chacha20-poly1305` framed tunnel, SAS verification codes, and bounded wire protocol shared by daemon and clients.
- `@goodvibes/vcs-git` — Hardened Git execution (`GitHardeningError`), status/diff/stage/unstage/commit, hunk staging/reversion, per-thread worktrees, and hidden-ref turn checkpoints synchronized with conversation rollback.
- `@goodvibes/forge-github` — GitHub issues, pull requests, checks, webhooks, and reviews.
- `@goodvibes/pty` — Managed VT100 PTY terminal sessions with live output.
- `@goodvibes/preview` — Dev-server port scanning and embedded live preview tunneling.
- `@goodvibes/fleet` — Active-only Fleet & subagent orchestration graph with aggregate usage tracking.
- `@goodvibes/usage-history` — Token and cost history: readers for the records of Claude Code, Codex, OpenCode, Muse and Antigravity, the ledger of GoodVibes' own replies, and prices. The daemon runs it in a worker thread with a database of its own (`usage.db`).
- `@goodvibes/browser-history` — Reads the history and the bookmarks of the browsers on this computer in a worker thread, of any size and also while the browser is open.
- `@goodvibes/import-v3` — Strictly read-only, idempotent one-way v3 migrator across 16 store categories (with explicit `--archive-v3` opt-in).
- `@goodvibes/client-runtime` — Shared WebSocket RPC + cursor-resumable delta state store, `MultiEnvironmentConnectionPool` (6-tier route selection with power-state awareness), E2EE relay client, and wire compaction used by WebUI, Desktop, and CLI/TUI.

### 4. Unified Applications (`apps/`)

- `apps/daemon` — Single-process WAL SQLite daemon serving 812 classified HTTP/WS RPCs, cursor-resumable delta streams, SSE fallback, WAL read worker, versioned schema migrations, multi-user OIDC/SSO & rooms, moving chats of any size to other computers, unified MCP Gateway, `/v1` + A2A endpoints for other programs (chats of any length, with pictures and other files), per-principal auth isolation, seamless loopback same-origin browser bootstrap, dual-stack (`127.0.0.1` + `::1`) OAuth callbacks, durable `PhoneCommandStore`, multi-binary auto-updater with boot rollback, and live module/plugin lifecycles.
- `apps/web` — Code-split React WebUI & installable mobile PWA (Chat, Work, Library, Personal, Automation, Places, Fleet DAG, Diff Multibuffer, Multi-tab xterm PTY, Live Preview, Service Worker offline/update lifecycle) enforced under a 550 KB eager JS bundle budget.
- `apps/desktop` — Thin Tauri v2 (Rust) desktop shell wrapping `apps/web` with hardened CSP, single-instance handoff, multi-monitor window-state clamping, deep-link validation, host switcher, dedicated preview window, native screenshot capture + annotator, native speech dictation hook, and workspace-contained file reveal/open.
- `apps/cli` — Unified `goodvibes` CLI/TUI (with `--agent` and legacy `goodvibes-agent` alias), 2D cell-grid ANSI TUI compositor with frame coalescing, borderless modal kit, 73 declarative slash commands, `--inline`/`--accessible`/`--ssh`/`--standalone` modes, `/hosts` multi-host switching, `db salvage` / `backup` CLI, and headless `goodvibes run`.

---

## Event Sourcing & Wire Protocol

```mermaid
flowchart LR
  TUI["CLI / TUI (apps/cli)"] -->|WS RPC + Cursor Stream| Daemon["Daemon (apps/daemon)"]
  Web["WebUI / Desktop (apps/web + apps/desktop)"] -->|WS RPC + Cursor Stream| Daemon
  Remote["Mobile / Remote Client"] -->|E2EE Noise-NK Relay / Tailscale / CF Zero Trust| Daemon
  Daemon --> Engine["SessionEngine + EventSink (WAL SQLite)"]
  Engine --> Drivers["AgentDriver (Native + CLI Harnesses)"]
  Engine --> Policy["PolicyGate + System One / Jev + Sandbox"]
  Engine --> Modules["38 Opt-In Modules + MCP Gateway + QuickJS Plugins"]
```

- Every state mutation commits atomically in SQLite (`events`, materialized projections, idempotency receipts, outbox effects).
- Clients reconnect with their last seen `cursor` and receive exact missed deltas without full-state polling.
- When a model's answer breaks off and begins anew, a stream of `/v1/chat/completions` says so in a line and goes on with the whole new answer, and A2A replaces the artifact (`append: false`).
- A program that asks at `/v1/chat/completions` gets a reply as it wants it: one that ends before a text of `stop` or after `max_tokens` (or `max_completion_tokens`), in the form of `response_format`, and `n` answers at once. The work with tools before the answer is done once and does not count for `max_tokens`. `temperature`, `top_p`, `seed`, `presence_penalty` and `frequency_penalty` go to the models that take them. `reasoning_effort` sets the thinking level for that one reply, as far as the model has it. `logit_bias` and `logprobs` have no effect, and neither has `tool_choice`, because the agent works with its own tools. When a file or another part of a message can't be taken, the agent is told what is missing and why, and answers the rest. Each answer, and each piece of a stream, has the `session_id` of its chat, and a request that names it goes on in that chat. `finish_reason` is `length` when the reply could have gone on, and `refusal` is set when the model did not write in the form that was asked for. The address answers with GoodVibes' own agent and refuses a chat that runs in Codex, Claude Code or the like. When you switch a chat to one of these while a message from such a program waits in it, `stop`, `max_tokens` and `response_format` are kept to all the same, and `n` and what goes to the model, such as `temperature`, have no effect.
- Programs that speak A2A find the card at `/.well-known/agent-card.json` (the first ones at `/.well-known/agent.json`) and send JSON-RPC to `/a2a`, in the words of 1.0 (`SendMessage`), of 0.2 to 0.3 (`message/send`) or of the first draft (`tasks/send`). A context is a chat: one they name goes on, and with a new UUID they begin one. There are no push notifications; a program follows a task or asks for it again.
- An A2A task can be sent several messages, all in the same chat. One that still works takes the next message into its reply, or answers it right after that, and every program that has sent it something gets the whole reply. After a restart it goes on, and so does one whose stream broke off.
- New sessions inherit persisted defaults (`drivers.default`, `autonomy.level`, and the model kept for that driver: `model.default` for `native`, `drivers.<program>.model` for the others) directly inside `SessionEngine.createSession`.

---

## Single-Daemon In-Process Execution Model

GoodVibes intentionally executes the **native driver (`@goodvibes/driver-native`) in-process inside the single `apps/daemon` runtime**, while running external agent harnesses (`claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`) in per-session OS child processes:

- **Low RAM footprint**: Running native turns in the shared Bun daemon avoids duplicating a full JS runtime, provider catalog, and HTTP/SQLite connection state per open session or worktree.
- **Direct shared platform access**: Native turns read and write the shared WAL `bun:sqlite` store (`SessionEngine`, `EventSink`, memory, knowledge, receipts) and invoke `@goodvibes/policy`, `@goodvibes/tools-core`, and QuickJS-WASM worker-isolated plugins directly without IPC serialization overhead. Shell commands and tool subprocesses still execute inside `@goodvibes/sandbox` OS containment (`bwrap`/Landlock on Linux, Seatbelt on macOS).
- **Transactional outbox & crash recovery**: Every turn transition, tool call, approval request, and outbox effect is durably journaled in SQLite before dispatch. If the daemon restarts or crashes mid-turn, restart recovery reconciles interrupted runs from the WAL journal and replays uncommitted outbox effects cleanly.
- **Separate processes for external drivers**: Third-party CLI/ACP programs run as their own OS processes with your own environment, files and settings, as they do in your terminal, which keeps clean signal and cancellation boundaries per session. They are contained by `@goodvibes/sandbox` only when a managed policy requires OS containment.

---

## Auto-Update & Wire Compatibility (`protocolVersion: 1`)

- **Safe multi-binary auto-updater (`apps/daemon/src/auto-updater.ts`, `release-folders.ts`, `boot-rollback.ts`)**: Downloads verified release archives (`SHA256SUMS.txt`), defers upgrades while turns or fleet runs are active (`deferred-busy`), starts each new program once with `--version`, puts `goodvibes-daemon`, `goodvibes`, `goodvibes-agent`, `web-dist`, and `sdk` in place, each with a single rename and the running program first, and automatically rolls back to the previous version of all of them if a newly upgraded daemon fails startup health verification. The archive is written to disk as it arrives and unpacked piece by piece, so a release may be as big as it is: what it needs is compared with the free space before it is downloaded and again before it is unpacked. While things are being put in place, `.goodvibes-update.json` beside the programs says what comes and from where. After a power cut the next start, of whichever version is there then, finishes it, or puts everything back when that fails. `scripts/install.sh` works in the same way and writes the same file. Why a version could not be installed is kept in `lifecycle.json`, and `daemon.update.status` hands it out as `problem` for as long as that version is the newest.
- **The desktop app (`apps/daemon/src/desktop-package.ts`, `apps/desktop/src-tauri/src/update.rs`)**: A service that came in the AppImage, the `.app` or the `.deb` updates that whole package through the same auto-updater. The AppImage and the `.app` change places with the new one in a single step, and the one before is kept beside it; a `.deb` goes to `apt-get` through `pkexec`, and what was installed is packed first, to go back to. `goodvibes-desktop --service` starts the service of an AppImage. When the service that runs belongs to another installation, the app has its own one update the package with `goodvibes-daemon --update-app`. Where neither systemd nor launchd starts the service again, the program that has made the update stays until the new version has run for as long as every start must, and starts it again when it fails before that (`supervised-relaunch.ts`).
- **Modules after an update (`apps/daemon/src/module-start-error.ts`)**: Once a version has run for 30 seconds, and each time a module is switched after that, the service writes down in `lifecycle.json` which opt-in modules run, so that this is also known when nothing runs while another version is installed. The updater, the checkout update and `goodvibes service refresh` write it down once more before they end the old version. When one of them does not start in the new one, the start is broken off and the next one, before it opens the database, puts the version before back in place, with the module and the reason in the receipt, and the new version is held as rejected. Errors of the network, a service, the disk or another program do not count, and neither does a module that did not run before. When there is no version to go back to, or the reason doesn't count, the service goes on without the module, and both apps show the module and the reason (`module-start-failures.ts`) until it starts or is switched off.
- **The databases when a version is undone (`apps/daemon/src/database-downgrade.ts`, `database-registry.ts`)**: What follows goes for `goodvibes.db`, for `decisions.db` and for `usage.db`. Before a new version changes the database, a copy is made (`database-backup.ts`): at once and without taking space where the file system can keep a file twice (btrfs, xfs, APFS), and written in full elsewhere. While it is written, `owner.json` says `copying`, and the service answers at its address with what it is doing (`startup-status.ts`). When there is no room for the copy, nothing is changed and the version before comes back. When the version before comes back and cannot read the changed one, that copy is put in place again with every row that was added, changed or deleted since, compared with the copy after the same schema migrations, so that what a migration did isn't taken for the user's work. Rows and columns the old structure has no place for are listed in the changed database, which stays beside it as `goodvibes.db.from-<version>`. When the disk has no room to take anything over, all that was done since is listed there. Each start takes over from it what has got a place, after the migrations of the core, the daemon and every module, and removes the file once the list is empty. When there is no such copy, because an older version was put in place by hand, `decisions.db` and `usage.db` begin anew with everything the older structure has a place for, and the later file is kept in the same way. Beside the databases nothing the version before needs is moved or deleted at the first start: which of several keys a provider goes on with is only noted (`legacy-provider-key-migration.ts`), and the secrets of a renamed account are copied (`legacy-account-migration.ts`). What is no longer needed goes when the new version has run for 30 seconds, together with the copy of the database. After the database, the programs, the web app and the SDK of a release are exchanged with the kept ones (`boot-rollback.ts`), the running program last. How far that is stands in `lifecycle.json`, and after a power cut the next start goes on with it.
- **Updates the user asks for (`apps/daemon/src/updates.ts`, `checkout-update.ts`)**: `daemon.update.check` looks for the newest version, `daemon.update.install` installs it, and `daemon.update.status` says how far it is. A release goes through the auto-updater, also while automatic updates are off. In a Git checkout the packages and the web app of the new commit are prepared beside it, in `.tmp/goodvibes-update`; once nothing runs, the service ends, moves the checkout forward, and starts the new version once to see whether it comes up. That start also loads the enabled opt-in modules, without their setup, so it begins none of their work. If it doesn't come up, the old commit, its packages, its web app and the database go back, and so they do when the new version fails to start again and again. `service-start.ts` notes each start in `lifecycle.json` before the rest of the service is loaded, and goes back before that, too, when three have failed in a row. A thread (`start-watch-worker-entry.ts`) ends a start that hangs, until the version has shown that it runs. While a start waits for something outside of GoodVibes, such as a keychain that is locked, nothing counts against the version, and `owner.json` says `waiting` and for what. What the update is about to do is written to `update.json` there before the first change. `checkout-integrity.ts`, the first import of every program, looks for it, and has the prepared copy finish an update that was cut off before anything else is loaded.
- **Non-breaking `protocolVersion: 1` wire contract**: The daemon HTTP/WebSocket RPC, cursor-resumable delta stream, and E2EE relay transport maintain backward-compatible `protocolVersion: 1` semantics across non-breaking releases. New RPC methods and event fields are additive and optional, allowing CLI/TUI, WebUI, mobile PWA, and packaged Tauri Desktop clients to upgrade independently across minor and patch versions without forced lockstep restarts or dropped cursors.

---

## Automated Validation Checks & Isolated Test Runner

Never run plain `bun test`; always use `bun run test` or `bun run validate` (`scripts/test.ts` isolates `HOME`/`TMPDIR`, blocks all outbound non-loopback network traffic via `scripts/test-network-guard.ts`, and refuses clock sleeps, module mocks, snapshots, and skipped/todo tests).

`bun run validate` runs all **19 automated checks** sequentially:

| Check | Command | Enforces |
| --- | --- | --- |
| `any:check` | `bun run any:check` | Zero `any` types and zero production double-casts via TypeScript AST |
| `architecture:check` | `bun run architecture:check` | Spine layering, daemon opt-in module decoupling, contained-spawn allowlist, canonical SSRF boundary, zero live Antigravity spawns in tests |
| `commands:check` | `bun run commands:check` | All 73 slash commands declarative via `defineCommand` with valid metadata |
| `credential-literals:check` | `bun run credential-literals:check` | 16 secret/token/PEM/JWT/URL-password/Luhn-card detectors |
| `credential-scope:check` | `bun run credential-scope:check` | All declared `secrets.set(...)` keys classified in `packages/policy/src/credential-scope.ts` |
| `contracts:check` | `bun run contracts:check` | Core Zod schemas, 7 driver IDs, 5 permission modes |
| `ddl:check` | `bun run ddl:check` | Every SQLite table is made in one place only |
| `module-abi:check` | `bun run module-abi:check` | All 38 opt-in modules use `ModuleContext` ABI with zero cross-module queries and zero eager `mod_*` tables at boot |
| `rpc-auth:check` | `bun run rpc-auth:check` | All 812 RPC methods classified across owner-only, admin, and scoped principals |
| `rpc-surface:check` | `bun run rpc-surface:check` | Every RPC method for people is called by an app; the others are marked as for the agent, webhooks, administration or internal use |
| `shortcuts:check` | `bun run shortcuts:check` | Zero WebUI/TUI keyboard shortcut collisions and allowlisted `keydown` listeners |
| `llms:check` | `bun run llms:check` | `docs/llms-full.txt` matches `bun run llms:generate` |
| `typecheck` | `bun run typecheck` | Full `tsc -b` strict composite build |
| `test` | `bun run test` | Full isolated, network-blocked test suite of `packages/`, `modules/`, and `apps/` |
| `build:web` | `bun run build:web` | Production Vite build of `apps/web` |
| `web:bundle-budget` | `bun run web:bundle-budget` | Eager WebUI JS (`<= 550 KB`) and font budgets |
| `desktop:bundle-check` | `bun run desktop:bundle-check` | Tauri `index.html` assets, `visible=false`, hardened CSP, and an IPC capability for each command of the app |
| `desktop:cargo-test` | `cargo test` in `apps/desktop/src-tauri` | Rust desktop unit tests |
| `desktop:cargo-clippy` | `cargo clippy --all-targets -- -D warnings` | Zero Rust warnings |
