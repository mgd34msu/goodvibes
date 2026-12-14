# GoodVibes v4 Architecture

GoodVibes v4 replaces the legacy v3 monolith with a strict layered workspace built on **Bun 1.3.14**, **strict TypeScript** (`exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, zero `any` enforced via AST), **React**, and **Tauri v2 (Rust)**.

---

## Monorepo Layout

```text
packages/     Core platform spine, unified drivers, and shared libraries
modules/      35 opt-in defineModule(...) extensions (lazily loaded, live-toggleable)
apps/         Unified surfaces sharing one daemon & wire protocol
scripts/      12 CI validation gates, isolated test runner, docs generator, installers
docs/         User, operator, security, and generated LLM reference docs
```

### 1. Platform Spine (`packages/`)

Spine packages form the foundational core and **must never import upward** from `modules/` or `apps/` (enforced by `scripts/architecture-check.ts`):

| Package | Responsibility |
| --- | --- |
| `@goodvibes/contracts` | Canonical Zod schemas, RPC envelopes, 7 `DriverId`s, 5 `PermissionMode`s, 6 `AutonomyLevel`s, and event types |
| `@goodvibes/redaction` | Deterministic 3-tier redactor (`local`, `export`, `telemetry`), credential detectors, and Luhn+IIN payment card masking |
| `@goodvibes/judgment` | Model-agnostic System One / Jev decision client, 22 security gate / 89 total decision batteries, ordered fallbacks, and calibration support |
| `@goodvibes/policy` | `PolicyGate`, autonomy-to-mode resolution, `never-run` hard-deny rail with wrapper unwrapping, `ExposureTracker`, `UntrustedContentLedger`, and `CredentialScopeRegistry` |
| `@goodvibes/sandbox` | Canonical process containment (`runContained`, `wrapContainedCommand` for Linux `bwrap` & macOS Seatbelt), symlink/workspace boundary validation, local runtime discovery, and canonical SSRF / DNS-rebinding guards |
| `@goodvibes/secrets` | Encrypted AES-256-GCM at-rest secret store (`~/.goodvibes/v4/secrets.enc`) with atomic writes and scope enforcement |
| `@goodvibes/kernel` | Atomic WAL `bun:sqlite` `EventSink`, `SessionEngine`, `EffectWorker`, command receipts, and durable turn/session projections |

### 2. Unified `AgentDriver` Layer (`packages/driver-*`)

All engines implement the single `AgentDriver` contract in `@goodvibes/driver-core`:

- `@goodvibes/driver-native` — GoodVibes Native engine (default for unmapped providers), 53 built-in providers, `ModelCatalogService` (`models.dev` + live `/models` + local runtimes + same-tier `multi/<slug>` failover pools), resilient SSE stream sniffing across all 4 wire protocols (`openai`, `openai-responses`, `anthropic`, `google`), prompt caching, multi-strategy compaction, cloud/subscription OAuth, and parallel tool execution.
- `@goodvibes/driver-claude-code` — Sandboxed Claude Code CLI harness.
- `@goodvibes/driver-codex` — Sandboxed OpenAI Codex CLI harness.
- `@goodvibes/driver-opencode` — Sandboxed OpenCode CLI harness.
- `@goodvibes/driver-muse` — Sandboxed Muse CLI harness.
- `@goodvibes/driver-acp` — Bidirectional ACP (Agent Client Protocol) JSON-RPC 2.0 driver and stdio host.
- `@goodvibes/driver-antigravity` — Antigravity (`agy`) driver built behind `AgentDriver`, unit-tested strictly against local stubs (live/E2E execution paused pending Google ToS/AUP clarification).

### 3. Shared Services (`packages/`)

- `@goodvibes/tools-core` — Built-in core tools (`read`, `write`, `edit`, `multi_edit`, `bash`, `glob`, `grep`, `web_fetch`), semantic code index, `@file` expansion, and out-of-process MCP client/server (stdio, HTTP, SSE, OAuth discovery/DCR, SHA-256 tool digest pinning).
- `@goodvibes/vcs-git` — Git status/diff/stage/unstage/commit, hunk staging/reversion, per-thread worktrees, and hidden-ref turn checkpoints synchronized with conversation rollback.
- `@goodvibes/forge-github` — GitHub issues, pull requests, checks, and reviews.
- `@goodvibes/pty` — Managed VT100 PTY terminal sessions with output redaction.
- `@goodvibes/preview` — Dev-server port scanning and embedded live preview.
- `@goodvibes/fleet` — Active-only Fleet & subagent orchestration graph.
- `@goodvibes/import-v3` — Strictly read-only, idempotent one-way v3 migrator.
- `@goodvibes/client-runtime` — Shared WebSocket RPC + cursor-resumable delta state store used by WebUI, Desktop, and CLI/TUI.

### 4. Unified Applications (`apps/`)

- `apps/daemon` — Single-process WAL SQLite daemon serving HTTP/WS RPCs, cursor-resumable delta streams, bearer + cookie/pairing auth, dual-stack (`127.0.0.1` + `::1`) OAuth callbacks, and live module lifecycles.
- `apps/web` — Code-split React WebUI (Chat, Work, Library, Personal, Places, Fleet, Diff Multibuffer, Multi-tab xterm PTY, Live Preview, Mobile PWA).
- `apps/desktop` — Thin Tauri v2 (Rust) desktop shell wrapping `apps/web` with hardened CSP and deep-link validation.
- `apps/cli` — Unified `goodvibes` CLI/TUI (including `--agent` and legacy `goodvibes-agent` alias), 2D cell-grid ANSI TUI compositor, borderless modal kit, 68 declarative slash commands, `--inline`/`--accessible`/`--ssh` modes, and headless `goodvibes run`.

---

## Event Sourcing & Wire Protocol

```mermaid
flowchart LR
  TUI["CLI / TUI (apps/cli)"] -->|WS RPC + Cursor Stream| Daemon["Daemon (apps/daemon)"]
  Web["WebUI / Desktop (apps/web + apps/desktop)"] -->|WS RPC + Cursor Stream| Daemon
  Daemon --> Engine["SessionEngine + EventSink (WAL SQLite)"]
  Engine --> Drivers["AgentDriver (Native + CLI Harnesses)"]
  Engine --> Policy["PolicyGate + System One / Jev + Sandbox"]
  Engine --> Modules["35 Opt-In Modules + MCP"]
```

- Every state mutation commits atomically in SQLite (`events`, materialized projections, idempotency receipts, outbox effects).
- Clients reconnect with their last seen `cursor` and receive exact missed deltas without full-state polling.
- New sessions inherit persisted defaults (`model.default`, `drivers.default`, `autonomy.level`, `model.reasoningEffort`) directly inside `SessionEngine.createSession`.

---

## Validation Gates & Isolated Test Runner

Never run plain `bun test`; always use `bun run test` or `bun run validate` (`scripts/test.ts` isolates `HOME`/`TMPDIR`, blocks all outbound non-loopback network traffic via `scripts/test-network-guard.ts`, and refuses clock sleeps, module mocks, snapshots, and skipped/todo tests).

`bun run validate` runs all **12 CI gates** sequentially:

| Gate | Command | Enforces |
| --- | --- | --- |
| `any:check` | `bun run any:check` | Zero `any` annotations or casts via TypeScript AST |
| `architecture:check` | `bun run architecture:check` | Spine layering, contained-spawn allowlist, canonical SSRF boundary, zero live Antigravity spawns in tests |
| `commands:check` | `bun run commands:check` | All 68 slash commands declarative via `defineCommand` with valid metadata |
| `credential-literals:check` | `bun run credential-literals:check` | 16 secret/token/PEM/JWT/URL-password/Luhn-card detectors |
| `credential-scope:check` | `bun run credential-scope:check` | Every `secrets.set(...)` key classified in `packages/policy/src/credential-scope.ts` |
| `contracts:check` | `bun run contracts:check` | Core Zod schemas, 7 driver IDs, 5 permission modes |
| `llms:check` | `bun run llms:check` | `docs/llms-full.txt` matches `bun run llms:generate` |
| `typecheck` | `bun run typecheck` | Full `tsc -b` strict composite build |
| `test` | `bun run test` | Full isolated, network-blocked test suite (`211` files, `1,615+` tests) |
| `build:web` | `bun run build:web` | Production Vite build of `apps/web` |
| `desktop:cargo-test` | `cargo test` in `apps/desktop/src-tauri` | Rust desktop unit tests |
| `desktop:cargo-clippy` | `cargo clippy --all-targets -- -D warnings` | Zero Rust warnings |
