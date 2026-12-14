# GoodVibes

[![CI](https://github.com/mgd34msu/goodvibes/actions/workflows/ci.yml/badge.svg)](https://github.com/mgd34msu/goodvibes/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/mgd34msu/goodvibes)](https://github.com/mgd34msu/goodvibes/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/goodvibes.sh-website-0a7ea4)](https://goodvibes.sh)

GoodVibes is an autonomous coding agent and personal assistant that runs on your own machine.

Most AI coding tools live inside a single terminal tab: close the tab and work stops; try to let them run and you either drown in `Allow? [y/N]` prompts or turn safety off completely. GoodVibes is built around a persistent local daemon (`127.0.0.1:4878`), a single event-sourced SQLite log, and a two-model architecture — your frontier model does the real work, while an optional fast decision model (**Jev** / System One) handles routine approvals and guardrails inside real OS sandboxing (`bubblewrap` on Linux, Seatbelt on macOS).

Start a task in the terminal, spin up parallel agents in isolated git worktrees, and keep moving. Steer running sessions from the Web UI or native Tauri Desktop app, approve high-stakes calls from your phone, or check in from Telegram, Slack, Discord, Signal, WhatsApp, or Matrix. Bring your own models — 53 built-in providers (Anthropic, OpenAI API or ChatGPT/Codex subscription, Gemini, OpenRouter, GitHub Copilot, AWS Bedrock, Vertex AI, and local servers like Ollama, LM Studio, llama.cpp, vLLM, and SGLang), automatic same-tier multi-provider failover (`multi/<slug>`), or external CLI harnesses (`claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`).

---

## Install

Requires [Bun](https://bun.sh) `>= 1.3.14` (and Rust/Cargo only if building the Tauri desktop shell). Linux and macOS (`x64` / `arm64`).

### From a Git Checkout

```sh
git clone https://github.com/mgd34msu/goodvibes.git
cd goodvibes
bun install
./scripts/install-from-checkout.sh
```

This installs `goodvibes`, `goodvibes-agent`, and `goodvibes-daemon` into `~/.local/bin` and stores all v4 state in `~/.goodvibes/v4/`.

```sh
cd ~/code/my-project
goodvibes              # interactive coding terminal app (TUI)
goodvibes-agent        # personal assistant & autonomy/fleet cockpit
```

<details>
<summary>More install options (release installer, background service, local dev, uninstall)</summary>

- **Release installer (SHA-256 verified):** `sh scripts/install.sh [--version <tag|latest>] [--bin-dir <path>]`
- **Background daemon service (`systemd --user` / `launchd`):** `goodvibes service install && goodvibes service start`
- **Local development:** `bun run validate` (12 CI gates), `bun run dev:daemon`, `bun run dev:cli`, `bun run dev:web`
- **Uninstall binaries/shims (keeps `~/.goodvibes/`):** `./scripts/uninstall.sh`

Full options and Desktop build prerequisites: [docs/installation.md](docs/installation.md).

</details>

---

## What's in the Box

One install ships five surfaces backed by the same local daemon, settings, memory, and control plane:

| Surface | Role |
| --- | --- |
| **`goodvibes`** | Borderless 2D cell-grid terminal app with interactive workspace modals, parallel worktree agents, checkpoints/rewind, Vim `:q` / `:wq`, MCP/ACP support, and headless `goodvibes run`. ([guide](docs/terminal-app.md)) |
| **`goodvibes-agent`** | Terminal personal assistant and autonomy/fleet cockpit for mail, calendar, reminders, notes, memory, and shared knowledge. ([guide](docs/modules-and-mcp.md)) |
| **`goodvibes-daemon`** | Always-on WAL SQLite control plane (`127.0.0.1:4878`) holding sessions, schedules, watchers, workflows, chat channels, QR remote pairing, E2EE relay, and multi-machine Cluster Mesh. ([guide](docs/architecture.md)) |
| **Web UI** | Shared React browser app served by `goodvibes web` and installable on your phone (`goodvibes pair`) for live chat, approvals, fleet steering, xterm PTY, mail, and knowledge. ([guide](docs/web-desktop-and-remote.md)) |
| **Desktop App** | Native Tauri v2 desktop shell (`apps/desktop`) wrapping the shared Web UI with OS tray, deep links, and daemon lifecycle integration. ([guide](docs/web-desktop-and-remote.md)) |

Inside the TUI:
- `/login` or `/providers` — sign in to OpenAI ChatGPT/Codex (PKCE OAuth), GitHub Copilot (Device Flow), Claude Code, or configure any of the 53 built-in providers
- `/model` — provider-first picker with live `models.dev` refresh, separated search (`providers`, `multi-provider synthetic`, `models`), and persisted default selection
- `/settings` — configure Autonomy, Models, Appearance, Context, Workspace, Extensions, Automation, and System
- `Ctrl+K` — Command Palette · `Shift+Tab` — cycle Autonomy · `:q` / `:wq` — quit or stage, commit, and quit

---

## Upgrading & Migrating from GoodVibes v3

GoodVibes v4 stores all runtime state under **`~/.goodvibes/v4/`** so major releases stay cleanly separated from v3 (and ready for future major releases):

```text
~/.goodvibes/
  v3/       Archived GoodVibes v3 configuration (moved via --archive-v3)
  v4/       GoodVibes v4 runtime state (goodvibes.db, secrets.enc, cache/, worktrees/)
```

The final v3 codebase is preserved on the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch.

### Import Your v3 Data into v4

```sh
# One-way, read-only import (auto-detects ~/.goodvibes/v3/ or legacy ~/.goodvibes/)
goodvibes import-v3

# Import AND tidy loose legacy ~/.goodvibes/* v3 files into ~/.goodvibes/v3/
goodvibes import-v3 --archive-v3
```

You can also run the import (with the optional v3 archive toggle) under **Settings → Migration** in the Web UI or Desktop app.

- **Read-only by default & idempotent:** `goodvibes import-v3` never modifies v3 files and uses `INSERT OR IGNORE`, so it is safe to re-run. Passing `--archive-v3` moves loose legacy v3 files into `~/.goodvibes/v3/` while leaving `v4/` and all other versioned directories untouched.
- **What transfers:** Settings, registered workspaces, companion chat & CLI sessions, memories & knowledge graphs, calendar events, permission rules, owner profile, skills, templates, bookmarks, schedules, workflows, occasions, watchers, notes, and channel profiles.
- **Re-authenticate secrets:** Encrypted v3 `secrets.enc` files are intentionally not auto-decrypted — sign back in with `/login` or `/providers` after importing.

Full migration details: [docs/migration-v3.md](docs/migration-v3.md).

---

## How It Works in Practice

### Observable Autonomy & Process Control

Agents run in parallel — in isolated git worktrees when needed — with real hidden-ref checkpoints, rewind, and review loops before code lands. Every agent, hosted harness, contract, watcher, and schedule is tracked by the daemon and controllable with `goodvibes ps`:

```sh
goodvibes ps                    # live tree of running agents, schedules, watchers & hosts
goodvibes ps inspect <id>       # status, provenance, project, model & cost
goodvibes ps stop <id>          # stop a running agent or contract cleanly
goodvibes ps clean --dry-run    # preview safe cleanup of stale/orphaned work
```

### 6-Stop Autonomy Slider & Guardrails

Slide live between autonomy stops with `Shift+Tab`, `/autonomy`, `/settings`, or `--autonomy <level>`:

| Autonomy Stop | Permission Mode | Behavior |
| --- | --- | --- |
| `off` | `plan` | Read-only planning & exploration; writes and mutating commands are refused. |
| `low` | `ask` | Prompts before writes, shell execution, network egress, and admin actions. |
| `medium` | `jev-decides` | Optional System One / Jev decision engine settles routine calls across 22 security gate batteries (89 platform batteries total); uncertain or high-stakes calls ask you. Falls back safely to `ask` when no decision model is configured. |
| `high` | `jev-decides` | Broader System One / Jev autonomy with elevated thresholds; high-risk and uncertain actions still ask. |
| `max` | `just-vibes` | High-autonomy execution; keeps OS sandboxing, SSRF guards, and `never-run` hard-deny rails active. |
| `yolo` | `yolo` | Skips interactive confirmations while keeping built-in and owner `never-run` hard-deny rails, OS sandboxing, and payment-card containment strictly enforced. |

### Runs Everywhere You Work

- **35 opt-in modules & MCP:** Lazily loaded `defineModule(...)` extensions with live enable/disable toggles (`/modules`), plus out-of-process MCP servers over stdio/HTTP/SSE with OAuth and SHA-256 tool digest pinning.
- **Chat & mobile:** Pair your phone via QR over LAN, SSH, Tailscale, Cloudflare Tunnel, or E2EE relay (`goodvibes pair`), or connect Telegram, Slack, Discord, Signal, WhatsApp, and Matrix.
- **Editors & scripts:** Run as an ACP agent in editors (`goodvibes acp`), or script headless runs with `goodvibes run "..." --output json` and deterministic [exit codes](docs/exit-codes.md).
- **Multi-machine:** Attach over SSH (`goodvibes --ssh <target>`) or link daemons into a multi-machine Cluster Mesh.

---

## Documentation

| Guide | What It Covers |
| --- | --- |
| [docs/README.md](docs/README.md) | Complete documentation index |
| [docs/installation.md](docs/installation.md) | Installing, upgrading, background service setup, Desktop builds, and uninstalling |
| [docs/migration-v3.md](docs/migration-v3.md) | One-way read-only migration from v3 (`~/.goodvibes/v3/` or `~/.goodvibes/`) to v4 (`~/.goodvibes/v4/`) and `--archive-v3` |
| [docs/terminal-app.md](docs/terminal-app.md) | Interactive TUI guide, workspace modals, keyboard shortcuts, Work Tree, themes, and `:q`/`:wq` |
| [docs/providers-and-models.md](docs/providers-and-models.md) | 53 built-in providers, live `models.dev` refresh, subscription OAuth, synthetic `multi/` pools, and CLI harnesses |
| [docs/autonomy-and-permissions.md](docs/autonomy-and-permissions.md) | 6-stop Autonomy Slider, System One / Jev decision batteries, `never-run` rails, and exposure taint |
| [docs/web-desktop-and-remote.md](docs/web-desktop-and-remote.md) | WebUI, Tauri Desktop app, QR pairing, E2EE remote relay, Cloudflare Tunnel, and Cluster Mesh |
| [docs/modules-and-mcp.md](docs/modules-and-mcp.md) | All 35 opt-in modules, MCP servers/clients, skills, hooks, and plugins |
| [docs/cli-flags.md](docs/cli-flags.md) | Complete CLI subcommands, headless `goodvibes run`, and flag reference |
| [docs/exit-codes.md](docs/exit-codes.md) | Standard process exit codes across all binaries |
| [docs/architecture.md](docs/architecture.md) | Monorepo layout, spine layering, event sourcing, wire protocol, and 12 CI validation gates |
| [docs/security.md](docs/security.md) | Threat model, OS sandboxing, SSRF containment, encrypted secrets, 3-tier redaction, and Antigravity (`agy`) driver safety policy |
| [docs/llms-full.txt](docs/llms-full.txt) | Generated single-file reference index for LLMs (`bun run llms:generate`) |

---

## License

[MIT](LICENSE).
