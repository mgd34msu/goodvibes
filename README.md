# GoodVibes (v4)

A clean-slate, modular, event-sourced AI coding cockpit and personal autonomy platform built on Bun, TypeScript, React, and Tauri.

GoodVibes v4 replaces the v3 monolith with **one narrow event-sourced kernel**, **one wire protocol**, **one unified `AgentDriver` contract**, and **35 opt-in modules** — delivering 100% feature parity across the Terminal TUI, WebUI, Tauri Desktop app, and scriptable headless CLI.

> **Looking for v3?** The final v3 codebase is preserved on the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch, and v4 isolates all runtime state under `~/.goodvibes/v4/` (with `~/.goodvibes/next/` reserved strictly for unreleased development branches). See [Migrating from v3 to v4](docs/migration-v3.md).

---

## Highlights

- **Unified Event-Sourced Kernel (`packages/kernel`)**: Single WAL `bun:sqlite` `EventSink` committing events, materialized projections, idempotency receipts, and outbox effects atomically — with server-owned turn settlement, durable crash recovery, visible queued follow-ups, mid-turn steering, session fork/rewind, and full-text search.
- **One Wire Protocol (`packages/contracts`, `packages/client-runtime`)**: A single WebSocket RPC and cursor-resumable delta stream shared by the React WebUI, Tauri Desktop app, and Terminal CLI/TUI.
- **53+ Native Providers, Live Catalog & Multi-Provider Synthetic Failover (`packages/driver-native`)**:
  - Automatic live catalog sync from `models.dev` (24h ETag disk cache) + parallel `/models` discovery + local loopback runtimes (Ollama, LM Studio, llama.cpp, vLLM, SGLang).
  - **Provider-first `/model` picker** with separated search (`providers`, `multi-provider synthetic`, and bare `models`) and persisted `model.default` / `drivers.default` across restarts.
  - **Same-tier synthetic failover pools (`multi/<slug>`)** across configured providers without ever crossing `free` / `paid` / `subscription` billing tiers.
  - Built-in **OpenAI ChatGPT / Codex PKCE OAuth** and **GitHub Copilot Device Flow** subscription sign-in.
- **Unified `AgentDriver` Contract (`packages/driver-core`)**: GoodVibes Native (`native`) shares one interface with external CLI harnesses (`claude-code`, `codex`, `opencode`, `muse`, `acp`, and `antigravity`), allowing concurrent per-provider subscription routing side by side while blocking cross-vendor account-ban routing.
- **6-Stop Autonomy Slider & System One / Jev Governance (`packages/judgment`, `packages/policy`)**: Slide seamlessly from `off` → `low` → `medium` → `high` → `max` → `yolo` backed by 8 specialized System One decision batteries, safe model-free fallback, owner `never-run` hard-deny rails (enforced even in `yolo`), and persistent SQLite `session_exposure` taint boundaries.
- **Defense-in-Depth Security (`packages/sandbox`, `packages/redaction`, `packages/secrets`)**: Linux `bwrap` and macOS Seatbelt OS containment, canonical SSRF/DNS-rebinding protection, AES-256-GCM at-rest secrets store, and 3-tier redaction (`local`, `export`, `telemetry`).
- **Full Terminal TUI + Shared Web/Desktop UI (`apps/cli`, `apps/web`, `apps/desktop`)**: 2D cell-grid borderless TUI with interactive workspace modals, Vim `:q` / `:wq` shortcuts, Work Tree tool/subagent inspection, multi-tab xterm PTY, Git worktrees & hidden-ref checkpoints, Fleet orchestration, QR device pairing, E2EE remote relay, and multi-machine Cluster Mesh.
- **35 Opt-In Modules & MCP (`modules/`, `packages/tools-core`)**: Lazily loaded `defineModule(...)` extensions with live enable/disable toggles, plus out-of-process MCP servers over stdio/HTTP/SSE with OAuth and SHA-256 tool digest pinning.

---

## Quick Start

### Install from a Git Checkout

Requires [Bun](https://bun.sh) `>= 1.3.14` (and Rust/Cargo only if building the Tauri desktop shell).

```sh
git clone https://github.com/mgd34msu/goodvibes.git
cd goodvibes
bun install
./scripts/install-from-checkout.sh
```

This installs `goodvibes`, `goodvibes-agent`, and `goodvibes-daemon` shims into `~/.local/bin` and stores all v4 state in `~/.goodvibes/v4/`.

### Run Locally in Development

```sh
bun install
bun run validate     # Run all 12 CI gates (zero-any, architecture, typecheck, 1,600+ isolated tests, web build, Rust)
bun run dev:daemon   # Start the local v4 daemon (127.0.0.1:4878)
bun run dev:cli      # Launch the interactive Terminal TUI
bun run dev:web      # Launch the React WebUI dev server
```

Inside the TUI:
- `/login` or `/providers` — sign in to OpenAI ChatGPT/Codex, GitHub Copilot, Claude Code, or configure any of the 53+ API providers
- `/model` — browse providers, multi-provider synthetic failover pools, or search models across all providers
- `/settings` — configure Autonomy, Models, Appearance, Context, Workspace, Extensions, Automation, and System
- `Ctrl+K` — Command Palette · `Shift+Tab` — cycle Autonomy · `:q` / `:wq` — quit or stage, commit, and quit

---

## Documentation

| Guide | What It Covers |
| --- | --- |
| [docs/README.md](docs/README.md) | Complete documentation index |
| [docs/installation.md](docs/installation.md) | Installing, upgrading, background service setup, Desktop builds, and uninstalling |
| [docs/terminal-app.md](docs/terminal-app.md) | Interactive TUI guide, workspace modals, keyboard shortcuts, Work Tree, themes, and `:q`/`:wq` |
| [docs/providers-and-models.md](docs/providers-and-models.md) | 53+ providers, live `models.dev` refresh, subscription OAuth, synthetic `multi/` pools, and CLI harnesses |
| [docs/autonomy-and-permissions.md](docs/autonomy-and-permissions.md) | 6-stop Autonomy Slider, System One / Jev decision batteries, `never-run` rails, and exposure taint |
| [docs/web-desktop-and-remote.md](docs/web-desktop-and-remote.md) | WebUI, Tauri Desktop app, QR pairing, E2EE remote relay, Cloudflare Tunnel, and Cluster Mesh |
| [docs/modules-and-mcp.md](docs/modules-and-mcp.md) | All 35 opt-in modules, MCP servers/clients, skills, hooks, and plugins |
| [docs/cli-flags.md](docs/cli-flags.md) | Complete CLI subcommands, headless `goodvibes run`, and flag reference |
| [docs/exit-codes.md](docs/exit-codes.md) | Standard process exit codes across all binaries |
| [docs/architecture.md](docs/architecture.md) | Monorepo layout, spine layering, event sourcing, wire protocol, and 12 CI validation gates |
| [docs/security.md](docs/security.md) | Threat model, OS sandboxing, SSRF containment, encrypted secrets, and 3-tier redaction |
| [docs/migration-v3.md](docs/migration-v3.md) | One-way read-only migration from v3 (`~/.goodvibes/v3/` or `~/.goodvibes/`) to v4 (`~/.goodvibes/v4/`) |
| [docs/llms-full.txt](docs/llms-full.txt) | Generated single-file reference index for LLMs (`bun run llms:generate`) |

---

## Antigravity (`agy`) Driver Status

We build and maintain the Antigravity (`agy`) driver (`packages/driver-antigravity`) behind the unified `AgentDriver` interface so the architecture and unit-tested integration remain ready. **However, we do not perform live or end-to-end (E2E) testing against Antigravity until Google clarifies its Terms of Service and Acceptable Use Policy.** All tests for `driver-antigravity` run strictly against local stub fixtures, enforced by CI AST checks.
