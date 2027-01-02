# GoodVibes v4

[![CI](https://github.com/mgd34msu/goodvibes/actions/workflows/ci.yml/badge.svg)](https://github.com/mgd34msu/goodvibes/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/mgd34msu/goodvibes)](https://github.com/mgd34msu/goodvibes/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/goodvibes.sh-website-0a7ea4)](https://goodvibes.sh)

GoodVibes v4.7.2 is an autonomous coding agent and personal assistant that runs on your own machine.

Most AI coding tools live inside a single terminal tab: close the tab and work stops; try to let them run and you either drown in `Allow? [y/N]` prompts or turn safety off completely. GoodVibes is built around a persistent local daemon (`127.0.0.1:4878`), a single event-sourced WAL SQLite log, and a two-model architecture — your frontier model does the real work, while an optional fast decision model (**Jev** / System One) handles routine approvals and guardrails inside real OS sandboxing (`bubblewrap` / Landlock on Linux, Seatbelt on macOS).

Start a task in the terminal, spin up parallel agents that keep out of each other's way in git worktrees, and keep moving. Open `http://localhost:4878/` in your local browser (with seamless loopback auto-connect) or launch the native Tauri v2 Desktop app to steer running sessions, inspect diffs, or use xterm terminals. Approve high-stakes calls from your phone with WebAuthn passkey step-up, connect across machines via E2EE Noise-NK relay, Tailscale, Cloudflare Zero Trust, Linked Computers, or Cluster Mesh, or check in from Telegram, Slack, Discord, WhatsApp, or ntfy.

Bring your own models — **54 built-in providers** (Anthropic, OpenAI API or ChatGPT/Codex subscription, Gemini, OpenRouter, GitHub Copilot, AWS Bedrock, Vertex AI, and local servers like Ollama, LM Studio, llama.cpp, vLLM, and SGLang), your own proxies and model servers, automatic same-tier multi-provider failover (`multi/<slug>`), or the programs you already use (Claude Code, Codex, OpenCode, Muse, Antigravity and ACP agents), with your own settings and sign-in. A model on your own computer [gets the tools it has room for](docs/providers-and-models.md#tools-that-fit).

See [CHANGELOG.md](CHANGELOG.md) for the complete v4.7.2 release notes.

---

## Install

Runs on Linux and macOS (`x64` / `arm64`), and on Windows via WSL2. A release needs nothing else to be installed.

### From a Release (SHA-256 Verified)

```sh
curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/install.sh | sh
```

The same command brings an existing installation to the newest release. From then on you update GoodVibes [from within its apps](docs/installation.md#updating), and the [desktop app](docs/web-desktop-and-remote.md#packaged-desktop-install-images) as well.

### From a Git Checkout

Requires [Bun](https://bun.sh) `>= 1.3.14` (and Rust/Cargo only for building the desktop app).

```sh
git clone https://github.com/mgd34msu/goodvibes.git
cd goodvibes
bun install
./scripts/install-from-checkout.sh
```

This installs `goodvibes`, `goodvibes-daemon`, and the `goodvibes-agent` compatibility shim into `~/.local/bin` and stores all v4 runtime state in `~/.goodvibes/v4/`.

```sh
cd ~/code/my-project
goodvibes              # unified terminal app (coding, personal assistant, autonomy & fleet)
```

<details>
<summary>More install options (background service, Web UI, local dev, uninstall)</summary>

- **Background daemon service (`systemd --user` / `launchd`):** `goodvibes service install && goodvibes service start`
- **Local Web UI:** `goodvibes web --port 4878` and open `http://localhost:4878/`
- **Local development:** `bun run validate` (19 automated CI checks), `bun run dev:daemon`, `bun run dev:cli`, `bun run dev:web`
- **Uninstall the programs and the background service (keeps your data in `~/.goodvibes/`):** `curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/uninstall.sh | bash`, or `./scripts/uninstall.sh` in a Git checkout

Full options and Desktop build prerequisites: [docs/installation.md](docs/installation.md).

</details>

---

## What's in the Box

One install ships unified surfaces backed by the same local daemon, settings, memory, and control plane:

| Surface | Role |
| --- | --- |
| **`goodvibes`** | Unified borderless 2D cell-grid terminal app with 73 declarative slash commands, workspace modals, parallel worktree agents, checkpoints/rewind, MCP/ACP, `--ssh` remote mode, `/hosts` switching, and headless `goodvibes run`. ([guide](docs/terminal-app.md)) |
| **`goodvibes-daemon`** | Always-on local control plane (`127.0.0.1:4878`) holding WAL SQLite sessions, versioned migrations, WAL read worker, OS-keychain-backed encrypted secrets, unified MCP Gateway, multi-user OIDC/SSO & shared rooms, Thread Handoff v2, schedules, watchers, workflows, chat channels, QR remote pairing, E2EE Noise-NK relay, Cloudflare Zero Trust, and Cluster Mesh. ([guide](docs/architecture.md)) |
| **Web UI** | Shared React browser app served at `http://localhost:4878/` (`goodvibes web`) with local loopback auto-connect and installable as a mobile PWA (`goodvibes pair`) for live chat, approvals, Fleet DAG, Diff Multibuffer, xterm PTY, and multi-host switching. ([guide](docs/web-desktop-and-remote.md)) |
| **Desktop App** | Native Tauri v2 desktop shell (`apps/desktop`) wrapping the shared Web UI with hardened CSP, deep-link validation, and daemon lifecycle integration. ([guide](docs/web-desktop-and-remote.md)) |

Inside the TUI:
- `/login` or `/providers` — sign in to OpenAI ChatGPT/Codex (PKCE OAuth), GitHub Copilot (Device Flow), Claude Code, or configure any of the 54 built-in providers
- `/model` — provider-first picker with live `models.dev` refresh, separated search (`providers`, `several providers`, `models`), and persisted default selection
- `/settings` — configure Autonomy, Models, Appearance, Context, Workspace, Extensions, Automation, and System
- `Ctrl+K` — the menu with every action · `Shift+Tab` — cycle Autonomy · `Ctrl+O` — Fleet & Agents pane · `/hosts` — switch daemon hosts

---

## Upgrading & Migrating from GoodVibes v3

GoodVibes v4 stores all runtime state under **`~/.goodvibes/v4/`** so major releases stay cleanly separated from v3 (and `~/.goodvibes/next/` stays reserved strictly for unreleased development branches):

```text
~/.goodvibes/
  v3/       Archived GoodVibes v3 configuration (created via --archive-v3)
  v4/       GoodVibes v4 runtime state (goodvibes.db, secrets.enc, daemon.json, cache/, worktrees/)
```

The final v3 codebase (`v3.11.1`) is preserved on the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch.

### Import Your v3 Data into v4

```sh
# One-way, read-only import (auto-detects ~/.goodvibes/v3/ or legacy ~/.goodvibes/)
goodvibes import-v3

# Import AND tidy loose legacy ~/.goodvibes/* v3 files into ~/.goodvibes/v3/
goodvibes import-v3 --archive-v3
```

You can also run the import (with the optional v3 archive toggle) under **Settings → Import and desktop app** in the Web UI or Desktop app.

- **Read-only by default & idempotent:** `goodvibes import-v3` never modifies v3 files and uses `INSERT OR IGNORE`, so it is safe to re-run. Passing `--archive-v3` moves loose legacy v3 files into `~/.goodvibes/v3/` while leaving `v4/` and all other versioned directories untouched.
- **What transfers:** Settings, registered workspaces, companion chat & CLI sessions, memories & knowledge graphs, calendar events, permission rules, owner profile, skills, templates, bookmarks, schedules, workflows, occasions, watchers, notes, and channel profiles (16 store categories).
- **Re-authenticate secrets:** Encrypted v3 `secrets.enc` files are intentionally not auto-decrypted — sign back in with `/login` or `/providers` after importing to populate v4's OS-keychain-backed vault.

Full migration details: [docs/migration-v3.md](docs/migration-v3.md).

---

## How It Works in Practice

### Your Own Assistant

One lasting chat above all others, with an agent that also works between your messages. It looks at new mails, your calendar, dates, the checks of your code, and what schedules and agents have done, writes to you when something is worth it, and sends a briefing once a day. You choose its name, how it looks and talks, and its voice. ([what it does by itself](docs/modules-and-mcp.md#what-your-assistant-does-by-itself))

- **On whichever of your machines is on:** It gives longer work to agents, in any project on any machine of your group, and [wakes the machine](docs/web-desktop-and-remote.md#wake-a-machine) when it is off. When the one it works on goes off, [another one goes on](docs/web-desktop-and-remote.md#when-the-machine-of-your-assistant-goes-off) in the same chat.
- **Talk with it, and with the agent of any chat:** Press **Call** and speak; it answers aloud and falls silent when you speak. What listens, writes down, answers and speaks is [chosen part by part](docs/web-desktop-and-remote.md#talking-with-goodvibes), also from speech servers of your own.
- **Work and talk at the same time:** What you write while a reply runs goes into it. GoodVibes' own agent answers at once, while its command or the agent it has started goes on.
- **See the agent's browser:** The page it is at stands live beside the chat. **Take Over** to sign in or enter a code, and **Hand Back** lets it go on.

### Observable Autonomy & Process Control

Agents run in parallel, with hidden-ref checkpoints, rewind, and review loops before code lands. One that begins while another agent is at work in the same folder gets [a copy of the project](docs/web-desktop-and-remote.md#agents-with-a-copy-of-the-project) as it is at that moment, and its work is brought into the project when it is done. Up to 8 of the replies that begin by themselves (of schedules, triggers, workflow steps and agents of an agent) are at work at a time, and further ones wait for a free place. One that waits for your answer, for an agent or for a workflow takes no place. A message you write, here or in a chat channel, never waits for them. Every agent, hosted harness, contract, watcher, and schedule is tracked by the daemon and controllable with `goodvibes ps`:

```sh
goodvibes ps                    # live tree of running agents, schedules, watchers & hosts
goodvibes ps inspect <id>       # status, provenance, project, model & cost
goodvibes ps stop <id>          # stop a running agent cleanly
goodvibes ps clean              # take the agents that have ended off the list
```

### 6-Stop Autonomy Slider & Guardrails

Slide live between autonomy stops with `Shift+Tab`, `/autonomy`, `/settings`, or `--autonomy <level>`:

| Autonomy Stop | Permission Mode | Behavior |
| --- | --- | --- |
| `off` | `plan` | Read-only planning & exploration; writes and mutating commands are refused. |
| `low` | `ask` | Prompts before writes, shell execution, network egress, and admin actions. |
| `medium` | `jev-decides` | An optional System One / Jev decision model runs what it is sure about and asks you about the rest. Without a model it asks you about everything but reading. |
| `high` | `jev-decides` | The decision model decides alone and asks you only about extremely serious damage that can't be undone. Without a model it acts like `max`. |
| `max` | `just-vibes` | Runs everything but purchases without asking, except what is on the `never-run` list, such as wiping the system, and what your own rules refuse. |
| `yolo` | `yolo` | Like `max`, and it also skips your saved deny rules. |

At every stop the `never-run` list, OS sandboxing (unless you switch it off in the settings), SSRF guards, and payment-card containment stay in force, and a deletion has to name the actual path: no wildcards or variables. You are asked about every purchase. Only at `max` and `yolo` does the agent buy without an answer, after 10 minutes and within your limits.

### Runs Everywhere You Work

- **38 opt-in modules, MCP & QuickJS plugins:** Lazily loaded `ModuleContext` extensions with live enable/disable toggles (`/modules`), out-of-process MCP servers and unified MCP Gateway over stdio/HTTP/SSE with OAuth 2.1, SHA-256 tool schema pinning, and elicitation, plus Ed25519-signed capability bundles and virtual `@goodvibes/plugin-sdk` running inside QuickJS-WASM (`goodvibes plugin`).
- **Chat, mobile & remote access:** Pair your phone via QR (`goodvibes pair`) with WebAuthn passkey step-up, let the agent ask it for a picture or its location, connect over LAN, Tailscale, Cloudflare Zero Trust, or zero-knowledge E2EE Noise-NK relay (`goodvibes relay serve`), or chat via Telegram, Slack, Discord, WhatsApp, and ntfy. GoodVibes also sends messages to Matrix, Microsoft Teams, Mattermost, and IRC.
- **Editors & scripts:** Run as an ACP agent in editors (`goodvibes acp`) or an MCP server (`goodvibes mcp serve`), or script headless runs with `goodvibes run "..." --output json` and deterministic [exit codes](docs/exit-codes.md).
- **Multi-machine:** Attach over SSH (`goodvibes --ssh <target>`), manage multiple hosts concurrently (`MultiEnvironmentConnectionPool` / `/hosts`), or link daemons into a cryptographically authenticated Cluster Mesh.

> [!NOTE]
> **Antigravity (`agy`) driver:** Antigravity runs as Google's `agy` program, with its own sign-in under Providers.

---

## Documentation

| Guide | What It Covers |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | GoodVibes v4.7.2 release notes and highlights |
| [SECURITY.md](SECURITY.md) | Supported versions, vulnerability reporting SLA, and v4 security summary |
| [docs/README.md](docs/README.md) | Complete documentation index |
| [docs/installation.md](docs/installation.md) | Installing, upgrading, background service setup, Desktop builds, and uninstalling |
| [docs/migration-v3.md](docs/migration-v3.md) | One-way read-only migration from v3 (`~/.goodvibes/v3/` or `~/.goodvibes/`) to v4 (`~/.goodvibes/v4/`) and `--archive-v3` |
| [docs/terminal-app.md](docs/terminal-app.md) | Interactive TUI guide, workspace modals, keyboard shortcuts, Work Tree, and themes |
| [docs/providers-and-models.md](docs/providers-and-models.md) | 54 built-in providers, your own proxies and model servers, live `models.dev` refresh, subscription OAuth, synthetic `multi/` pools, and CLI harnesses |
| [docs/autonomy-and-permissions.md](docs/autonomy-and-permissions.md) | 6-stop Autonomy Slider, what the decision model is asked, bounded shell AST walker, `never-run` rails, and exposure taint |
| [docs/web-desktop-and-remote.md](docs/web-desktop-and-remote.md) | Web UI loopback auto-connect, Tauri Desktop app, Multi-Host Pool, QR pairing, Noise-NK E2EE relay, WebAuthn step-up, Cloudflare Zero Trust, Tailscale, Linked Computers, and Cluster Mesh |
| [docs/modules-and-mcp.md](docs/modules-and-mcp.md) | All 38 opt-in modules, MCP pinning/OAuth 2.1/elicitation, skills, hooks, and QuickJS-isolated signed plugins |
| [docs/cli-flags.md](docs/cli-flags.md) | Complete CLI subcommands, headless `goodvibes run`, and flag reference |
| [docs/exit-codes.md](docs/exit-codes.md) | Standard process exit codes across all binaries |
| [docs/architecture.md](docs/architecture.md) | Monorepo layout (28 packages, 38 modules, 4 apps), spine layering, event sourcing, wire protocol, and 19 automated CI checks |
| [docs/security.md](docs/security.md) | Threat model, shell AST walker, OS sandboxing, SSRF containment, OS-keychain vault, passwords and keys kept out of logs, Git hardening, per-principal isolation, and Antigravity safety policy |
| [docs/design-choices.md](docs/design-choices.md) | What looks unusual and is meant that way, why it is so, and what you can set instead |
| [docs/llms-full.txt](docs/llms-full.txt) | Generated single-file reference index for LLMs (`bun run llms:generate`) |

---

## License

[MIT](LICENSE).

What else is built into GoodVibes, under which licenses and where its source is: an installed GoodVibes has the list and all license texts in `~/.goodvibes/v4/runtime/web-dist/licenses`, the desktop packages in their folder `licenses`. The list begins with how to use your own version of the parts under the LGPL ([`licenses/LIST.txt`](licenses/LIST.txt)).
