# GoodVibes

[![CI](https://github.com/mgd34msu/goodvibes/actions/workflows/ci.yml/badge.svg)](https://github.com/mgd34msu/goodvibes/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/mgd34msu/goodvibes)](https://github.com/mgd34msu/goodvibes/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/goodvibes.sh-website-0a7ea4)](https://goodvibes.sh)

GoodVibes is an autonomous coding agent and personal assistant that runs on your own machine.

Most AI coding tools live inside a single terminal tab: close the tab and work stops; try to let them run and you either drown in `Allow? [y/N]` prompts or turn safety off completely. GoodVibes is built around a persistent local daemon and a two-model architecture — your frontier model does the real work, while an optional fast decision model (**Jev**) handles routine approvals and guardrails inside real OS sandboxing (`bubblewrap` on Linux, Seatbelt on macOS).

Start a task in the terminal, spin up parallel agents in isolated git worktrees, and keep moving. Steer running sessions from the web UI, approve high-stakes calls from your phone, or check in from Telegram and Slack. Bring your own models — Anthropic, OpenAI (API key or ChatGPT subscription), Gemini, OpenRouter, GitHub Copilot, Bedrock, or local servers like Ollama and LM Studio.

![GoodVibes terminal cockpit auditing a codebase with live tool calls](docs/assets/tui-cockpit.png)

## Install

Linux or macOS (`x64` / `arm64`; on Windows, use [WSL2](docs/windows.md)):

```sh
curl -fsSL https://goodvibes.sh/install.sh | sh
```

No Bun, Node, Git, or compiler required. The installer verifies checksums, drops prebuilt binaries into `~/.local/bin`, starts `goodvibes-daemon` as a user service (`systemd` / `launchd`), and prints the local Web UI address (`http://127.0.0.1:3421` by default).

```sh
cd ~/code/my-project
goodvibes              # coding terminal app
goodvibes-agent        # personal assistant (mail, calendar, research, reminders)
```

If a provider key is already in your environment, GoodVibes starts immediately; otherwise a 3-step setup connects your provider or local model server.

<details>
<summary>More install options (pin version, Nix flake, build from source, uninstall)</summary>

- **Pin a version:** `curl -fsSL https://goodvibes.sh/install.sh | GOODVIBES_VERSION=v3.10.0 sh`
- **Skip the background service:** add `GOODVIBES_DAEMON_SERVICE=0`
- **Nix flake:** `nix develop` (pinned dev shell) or `nix build .#goodvibes` ([details](docs/installation.md#installing-with-nix-flakenix))
- **From source checkout (Linux glibc):** `./scripts/install-from-checkout.sh`
- **Uninstall:** `curl -fsSL https://goodvibes.sh/install.sh | GOODVIBES_UNINSTALL=1 sh` (keeps `~/.goodvibes`)

Full options and troubleshooting: [docs/installation.md](docs/installation.md).

</details>

## What's in the box

One install ships four programs backed by the same local engine, settings, memory, and control plane:

| Program | Role |
| --- | --- |
| **`goodvibes`** | Terminal coding app (`--inline` supported) with parallel worktree agents, checkpoints/rewind, review loops, and MCP/ACP support. ([guide](products/tui/README.md)) |
| **`goodvibes-agent`** | Terminal personal assistant for research, Gmail/IMAP, Google Calendar, reminders, notes, and shared knowledge. ([guide](products/agent/README.md)) |
| **`goodvibes-daemon`** | Always-on control plane holding schedules, triggers, CI watches, chat channels, hosted sessions, remote pairing, and multi-machine clusters. ([guide](products/daemon/README.md)) |
| **Web UI** | Browser app served by the daemon and installable on your phone (`goodvibes pair`) for live chat, approvals, fleet steering, mail, and knowledge. ([guide](products/webui/README.md)) |

## How it works in practice

### Observable autonomy & process control

Agents run in parallel — in isolated git worktrees when needed — with real checkpoints, rewind, and review loops before code lands. Every agent, hosted harness, contract, watcher, and schedule is tracked by the daemon and controllable with Unix-style `ps`:

```sh
goodvibes ps                    # live tree of running agents, schedules, watchers & hosts
goodvibes ps --orphaned         # work whose originating terminal exited
goodvibes ps inspect <id>       # status, origin provenance, project, model & cost
goodvibes ps stop <id>          # stop a running agent or contract cleanly
goodvibes ps clean --dry-run    # preview safe cleanup of stale/orphaned work
```

### Guardrails without prompt fatigue
<a id="how-much-it-asks-you"></a>

Every action falls into one of three buckets:

- **Routine local work runs immediately:** reading, searching, editing files inside your project, and commands you already allowed.
- **High-stakes calls always come to you:** destructive commands (`rm`, `git reset --hard`), messaging a new contact as you, changing security or spending limits, or trusting a new folder.
- **Everything in between** is settled by the optional **Jev** decision model (or prompted to you if no decision model is active).

Switch modes anytime with `Shift+Tab`, `--just-vibes` / `--yolo`, or `/settings`:

| Mode | What happens |
| --- | --- |
| `plan` | Read-only. Reads and searches run; writes and mutating commands are refused. |
| `ask-me` | Prompts on risky in-between actions (or all in-between actions without a decision model). |
| `jev-decides` *(default)* | Jev settles routine in-between calls; you only answer high-stakes decisions. Falls back to `ask-me` when no decision model is active. |
| `just-vibes` | Never stops mid-run; actions that need you are held for review at the end. |
| `yolo` | Skips routine prompts while keeping workspace boundaries, spending limits, auth, and channel/hook/MCP checks intact. |

Decision models are optional — everything works without one. Details: [docs/decision-model-policy.md](docs/decision-model-policy.md) and [packages/engine/docs/security.md](packages/engine/docs/security.md).

![GoodVibes Web UI showing a live session in acme-api with an inline command approval card](docs/assets/webui-overview.png)

### Runs everywhere you work

- **Chat & mobile:** pair your phone over LAN, SSH, or zero-knowledge relay (`goodvibes pair`), or connect Telegram, Slack, Discord, Signal, WhatsApp, and Matrix.
- **Background automation:** schedules, triggers, CI watches, and check-ins keep running when no terminal is open.
- **Editors & scripts:** run as an ACP agent in editors like Zed (`goodvibes acp`), connect local/remote MCP servers (OAuth 2.1 + tool pinning), or script headless runs with `goodvibes run "..." --output json` and deterministic [exit codes](docs/exit-codes.md).
- **Multi-machine:** attach over SSH (`goodvibes --ssh <target>`), pair remote hosts (`goodvibes host pair`), or link daemons into a [cluster](packages/engine/docs/cluster-operations.md).
- **Optional guarded purchases:** disabled by default; supports hard per-purchase, daily item, and tax/fee caps with a 10-minute cancel window ([details](packages/engine/docs/payments.md)).

## Documentation

| Topic | Link |
| --- | --- |
| Architecture & how the four programs fit together | [How GoodVibes works](docs/how-goodvibes-works.md) |
| Complete documentation index | [docs/README.md](docs/README.md) |
| Providers, models & routing | [providers-and-routing.md](products/tui/docs/providers-and-routing.md) |
| Permission modes & Jev decision model | [decision-model-policy.md](docs/decision-model-policy.md) |
| Slash commands (25) & Places menu (14) | [commands-reference.md](products/tui/docs/commands-reference.md) |
| Headless CLI flags & exit codes | [cli-flags.md](products/tui/docs/cli-flags.md) · [headless-run.md](products/agent/docs/headless-run.md) · [exit-codes.md](docs/exit-codes.md) |
| Channels, pairing & remote access | [channels-remote-and-api.md](products/tui/docs/channels-remote-and-api.md) · [pairing.md](packages/engine/docs/pairing.md) · [remote-access.md](products/tui/docs/remote-access.md) |
| Security model & policy | [security.md](packages/engine/docs/security.md) · [SECURITY.md](SECURITY.md) |
| Building on `@goodvibes/engine` / `@goodvibes/judgment` | [packages/engine/README.md](packages/engine/README.md) · [packages/judgment/README.md](packages/judgment/README.md) |
| Release notes (`v3.10.0`) | [docs/releases/3.10.0.md](docs/releases/3.10.0.md) |
| LLM / agent reference (all settings, tools & 689 API methods) | [docs/llms.txt](docs/llms.txt) · [docs/llms-full.txt](docs/llms-full.txt) |

## License

[MIT](LICENSE). Each program and package also carries its own copy.
