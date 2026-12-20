# Performance & UI Polish Engineering Standard

This document defines the latency, frame-time, bundle-size, keyboard-ergonomics, and desktop-integrity budgets for GoodVibes v4 across the WebUI, Tauri desktop shell, CLI/TUI, daemon, kernel, and client runtime, along with the automated checks that enforce them in local development and CI.

## 1. WebUI Bundle, Asset & Frame Budgets

All production WebUI assets are built into `apps/web/dist/` via `bun run build:web`. Bundle and asset budgets prevent initial-load regressions and keep lazy-loaded surfaces (xterm, syntax highlighters, secondary views) off the critical boot path.

| Metric | Budget | Enforcement Check |
| --- | --- | --- |
| Entry chunk (`assets/index-*.js`) raw | `<= 220 KB` | `bun scripts/web-bundle-budget.ts` |
| Entry chunk (`assets/index-*.js`) gzip | `<= 70 KB` | `bun scripts/web-bundle-budget.ts` |
| Initial eager JS (all `<script src>` + `<link rel="modulepreload">` in `dist/index.html`) raw | `<= 550 KB` | `bun scripts/web-bundle-budget.ts` |
| Initial eager JS gzip | `<= 180 KB` | `bun scripts/web-bundle-budget.ts` |
| Main CSS (`assets/index-*.css`) raw | `<= 65 KB` | `bun scripts/web-bundle-budget.ts` |
| Legacy `.woff` font files | `=== 0` | `bun scripts/web-bundle-budget.ts` |
| Total `.woff2` font files raw | `<= 200 KB` | `bun scripts/web-bundle-budget.ts` |
| 200-token live streaming `requestAnimationFrame` p95 | `<= 24 ms` | `apps/web/e2e/perf-and-polish.e2e.ts` |
| Console errors & uncaught page errors | `=== 0` | `apps/web/e2e/perf-and-polish.e2e.ts` |
| Horizontal viewport overflow (`scrollWidth <= innerWidth + 1`) | `0 px` (desktop `1440×900` & phone `390×844`) | `apps/web/e2e/perf-and-polish.e2e.ts` |

*(Sizes in `scripts/web-bundle-budget.ts` use binary kilobytes: `1 KB = 1024 bytes`, compressed with `Bun.gzipSync`.)*

## 2. Keyboard Shortcuts, Modal Stack & Terminal Passthrough Invariants

Keyboard handling across the WebUI and TUI is governed by declarative registries so shortcuts never silently collide, help dialogs never drift from runtime bindings, and interactive terminal surfaces always receive terminal control chords.

| Surface & Invariant | Requirement | Enforcement Check |
| --- | --- | --- |
| WebUI shortcut registry (`apps/web/src/lib/shortcut-registry.ts`) | `0` overlapping-scope chord collisions (`findShortcutCollisions().length === 0`) | `bun scripts/shortcuts-check.ts` |
| TUI keybinding catalog (`apps/cli/src/tui/keybindings.ts` + `modal-key-contexts.ts`) | `0` conflicts across all default global and modal contexts (`KeybindingsManager.getConflicts().length === 0`) | `bun scripts/shortcuts-check.ts` |
| TUI registry-backed help lines (`buildTuiShortcutsHelpLines()`) | Generated from live `KeybindingsManager` and includes `Ctrl+G p`, `d`, and `Ctrl+D` | `bun scripts/shortcuts-check.ts` |
| WebUI global `window.addEventListener('keydown', ...)` AST guard | Strictly allowlisted to centralized dispatchers only (`modal-portal.ts`, `App.tsx`, `ChatView.tsx`) | `bun scripts/shortcuts-check.ts` |
| Modal focus-trap & `inert` isolation | Opening any modal marks `#root` and lower modals `inert`; `Tab`/`Shift+Tab` stay trapped inside the topmost dialog | `apps/web/e2e/perf-and-polish.e2e.ts` |
| Stacked `Escape` dismissal | Pressing `Escape` dismisses strictly the topmost dialog layer (e.g., confirm alertdialog before Settings) and restores focus | `apps/web/e2e/perf-and-polish.e2e.ts` |
| xterm key passthrough | While focus is inside `.gv-xterm-host` / `[data-terminal-surface="true"]`, global chords (`Ctrl+B`, `Ctrl+K`, etc.) pass through to the PTY without toggling the sidebar or opening Command Palette | `apps/web/e2e/perf-and-polish.e2e.ts` |

## 3. Tauri v2 Desktop Shell Integrity & Cold-Paint Budgets

The desktop shell (`apps/desktop/src-tauri`) embeds the production `apps/web/dist` bundle with strict CSP and least-privilege capability rules:

| Invariant | Requirement | Enforcement Check |
| --- | --- | --- |
| Built frontend asset resolution | `apps/web/dist/index.html` exists; every local `src=` / `href=` resolves to a non-empty file inside `apps/web/dist/`; `tauri.conf.json` `build.frontendDist` matches | `bun scripts/desktop-bundle-check.ts` |
| Zero first-paint flash | `"main"` window sets `"visible": false` in `tauri.conf.json` and `capabilities/default.json` grants `core:window:allow-show` so the shell reveals only after first paint | `bun scripts/desktop-bundle-check.ts` |
| Hardened CSP | Permits `'self'`, `ws://127.0.0.1:*`, `http://127.0.0.1:*`, `wss:`, `https:` in `connect-src`, `'self'` in `default-src` / `script-src`, and forbids `object-src 'none'` | `bun scripts/desktop-bundle-check.ts` |
| IPC capability parity | Every IPC command declared in `apps/desktop/src-tauri/build.rs` (including `get_daemon_boot_diagnostics` and `restart_local_daemon`) has a matching `allow-*` permission in `capabilities/default.json` | `bun scripts/desktop-bundle-check.ts` |
| Rust shell quality | Zero test failures and zero compiler/Clippy warnings (`-D warnings`) | `cargo test`, `cargo clippy --all-targets -- -D warnings` |

## 4. CLI & TUI Startup Budgets

| Metric | Budget | Mechanism & Enforcement Check |
| --- | --- | --- |
| `goodvibes --version` cold start (median of 5 isolated runs) | `<= 50 ms` | Fast-path version output in `apps/cli/src/index.ts` before lazily importing the CLI runner or TUI; enforced by `bun scripts/perf-bench.ts` |
| TUI modal & global keybinding catalog | `0` default conflicts across all registered contexts | Enforced by `bun scripts/shortcuts-check.ts` |

## 5. Daemon, Kernel & Client-Runtime Latency & Streaming Budgets

### Cold Start & Control-Plane Benchmarks

Measured in an isolated temporary home directory (cleaned up automatically) by `bun scripts/perf-bench.ts`:

| Metric | Budget | Mechanism |
| --- | --- | --- |
| Daemon cold start (`startDaemon` -> `/health` HTTP 200, median of 3 runs) | `<= 250 ms` | Lazy dynamic import of all 35 opt-in modules (`apps/daemon/src/opt-in-catalog.ts`), zero disabled-module DDL at boot, instrumented via `DaemonBootTiming` (`lockMs`, `vaultMs`, `sqliteMs`, `modulesMs`, `listenMs`) |
| Loopback WS RPC `shell.snapshot` p95 | `<= 15 ms` | Direct SQLite WAL snapshot queries + `KernelWsHub` dispatch |
| Loopback WS RPC `autonomy.get` p95 | `<= 15 ms` | In-process policy/engine state read |
| Loopback WS RPC `daemon.perf.metrics` p95 | `<= 15 ms` | O(1) bounded ring-buffer percentile snapshots |
| Streaming fanout (500 `turn.delta` tokens -> 3 live WS subscribers) | Total drain `< 150 ms` (or post-flush `< 50 ms`), `0` duplicate durable full delta bodies, exact transcript reconstruction | Live delta coalescing (`packages/kernel/src/delta-coalescer.ts`), compact `turn.delta_ack` substitution for caught-up subscribers, and `WeakMap` frame serialization memoization in `KernelWsHub` |

### Runtime Control-Plane RPC Warning Budgets

At runtime, `apps/daemon/src/daemon-perf.ts` (`CONTROL_PLANE_RPC_BUDGET_MS`) monitors control-plane RPCs, emits structured `rpc.budget_exceeded` warnings when any call exceeds its budget, and surfaces latency percentiles (`p50Ms`, `p95Ms`, `maxMs`) via `daemon.perf.metrics`:

- **Snapshot & list queries (`100 ms` budget):** `shell.snapshot`, `session.detail`, `session.list`, `project.list`, `fleet.status`
- **Control mutations & diagnostics (`50 ms` budget):** `approval.resolve`, `autonomy.set`, `autonomy.get`, `settings.get`, `settings.set`, `modules.list`, `daemon.status`, `daemon.health`, `daemon.transport.metrics`, `daemon.perf.metrics`

### Client-Runtime Frame & Buffer Invariants

Implemented in `@goodvibes/client-runtime` and verified by `packages/client-runtime/src/performance-and-delta-ack.test.ts`:

- **`stateFlushMode: 'microtask'`**: Coalesces rapid bursts of incoming WebSocket frames into a single `subscribeState` notification per microtask while keeping `subscribeEvents` immediate.
- **Decoupled PTY output streaming**: High-throughput `pty.output` frames bypass React state reconciliation by default (`0` `subscribeState` notifications) and stream through a bounded `64 KiB` per-PTY ring buffer (`getPtyBufferedOutput`).
- **Lag detection & recovery**: Compact `turn.delta_ack` frames advance the client cursor with zero duplicate text payload when caught up, and automatically trigger `session.detail` resynchronization if a live delta was missed.

## 6. Automated CI Enforcement Matrix

| Check Command | Scope | CI Job (`.github/workflows/ci.yml`) |
| --- | --- | --- |
| `bun run validate` | Static AST invariants (`any:check`, `architecture:check`), schema/command/credential checks, strict `tsc -b`, isolated unit test suite, WebUI production build, Rust desktop tests & Clippy | `validate` (`ubuntu-latest`, `macos-latest`) |
| `bun scripts/web-bundle-budget.ts` | WebUI entry JS, eager JS, main CSS, `.woff` / `.woff2` budgets | Local & validation pipeline |
| `bun scripts/shortcuts-check.ts` | WebUI + TUI shortcut collision checks, help-line parity, WebUI `window.addEventListener('keydown')` AST allowlist | Local & validation pipeline |
| `bun scripts/desktop-bundle-check.ts` | Tauri `index.html` asset completeness, `visible: false`, CSP hardening, `build.rs` <-> `capabilities/default.json` IPC parity | Local & validation pipeline |
| `bun scripts/perf-bench.ts` | CLI `--version` cold start, daemon cold start, loopback WS RPC p95, 500-token × 3-subscriber WS streaming fanout & wire dedup | `validate` (`ubuntu-latest`) |
| `bun --cwd apps/web run test:e2e` | Live built WebUI + isolated daemon Playwright E2E suite (smoke, approvals/pairing, navigation, focus-trap & Escape stacking, xterm key passthrough, 200-token streaming rAF frame budget) | `web-e2e` (`ubuntu-latest`) |
