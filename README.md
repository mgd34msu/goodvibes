# GoodVibes Next (v4)

A clean-slate, modular, event-sourced AI agent and coding cockpit built from the ground up.

## Architecture

GoodVibes Next flips the legacy monolith into **one narrow unified kernel** plus **small, independently typechecked, pluggable modules**:

- **Unified Event-Sourced Kernel (`packages/kernel`)**: Atomic WAL `bun:sqlite` `EventSink` committing domain events, materialized projections, command receipts, and outbox effects in one transaction, paired with an async `EffectWorker` and server-owned turn settlement.
- **One Wire Protocol (`packages/contracts`, `packages/client-runtime`)**: A single WebSocket RPC + cursor-resumable delta-projection stream shared by WebUI, Tauri Desktop, and CLI/TUI — eliminating dual event systems and brute-force polling.
- **Unified `AgentDriver` Contract (`packages/driver-core`)**: **GoodVibes Native** (`driver-native`, always the default for unmapped providers) implements the exact same interface as every external CLI harness (`driver-claude-code`, `driver-codex`, `driver-opencode`, `driver-muse`, `driver-acp`, and `driver-antigravity`), supporting concurrent per-provider subscription routing side by side.
- **Security, Jev Governance & 3-Tier Redaction (`packages/policy-jev`, `packages/sandbox`, `packages/redaction`)**: Modular Jev semantic permission gate (`ask`, `jev-decides`, `plan`, `just-vibes`, `yolo`), OS-contained subprocess execution, and an explicit 3-tier redactor:
  1. `local` — masks verified credentials and payment cards only; never hides `/home/<user>` or collapses normal truncated output to `[REDACTED]`.
  2. `export` — `local` plus owner-profile and home-path/username anonymization.
  3. `telemetry` — metadata and counters only (withholds free-text content).
- **Coding IDE & Fleet Capabilities (`packages/vcs-git`, `packages/forge-github`, `packages/pty`, `packages/preview`, `packages/fleet`)**: Per-thread Git worktrees, hidden-ref checkpoints synced with driver conversation rollback, GitHub PR workflows, managed PTY terminal, dev-server port scanning & embedded live preview, and clean active-only Fleet orchestration.
- **Shared UI & Unified CLI (`apps/web`, `apps/desktop`, `apps/cli`, `apps/daemon`)**: One React WebUI wrapped in a thin Tauri (Rust) desktop shell for 100% Web/Desktop parity, plus one unified CLI/TUI binary (`goodvibes` interactive TUI + `goodvibes run` headless).
- **Isolated State & v3 Import (`packages/import-v3`)**: Stores v4 state under `~/.goodvibes/next/` (leaving existing v3 `~/.goodvibes/` untouched) with an explicit one-way `goodvibes import-v3` migrator.

## Antigravity (`agy`) Driver Status

We are building the Antigravity (`agy`) driver functionality (`packages/driver-antigravity`) behind the unified `AgentDriver` interface so the architecture and unit-tested integration stay ready. **However, we will not be performing live or end-to-end (E2E) testing against Antigravity until Google further clarifies their Terms of Service and Acceptable Use Policy.** All tests for `driver-antigravity` run strictly against local stub fixtures.

## Development

```sh
bun install
bun run validate     # no-any check, tsc -b, isolated test suite, web build
bun run dev:daemon   # start the local v4 daemon
bun run dev:web      # start the React WebUI dev server
bun run dev:cli      # launch the unified TUI / headless CLI
```
