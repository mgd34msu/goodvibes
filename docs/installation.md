# Installation & Setup

GoodVibes v4.4.0 runs on **Linux** and **macOS** (`x64` and `arm64`, plus Windows via **WSL2**) and stores all runtime state under `~/.goodvibes/v4/` (or `$GOODVIBES_HOME`).

```text
~/.goodvibes/
  v3/       Archived v3 configuration (created via --archive-v3)
  v4/       GoodVibes v4 runtime state (goodvibes.db, secrets.enc, daemon.json, cache/, worktrees/)
  next/     Reserved exclusively for unreleased goodvibes-next development branches
```

---

## Option 1: Install from a Release (Recommended)

`scripts/install.sh` is POSIX `sh`-compatible with mandatory SHA-256 checksum verification and atomic binary swaps:

```sh
sh scripts/install.sh [--version <tag|latest>] [--bin-dir <path>] [--from-dir <local-release-dir>] [--yes]
```

---

## Option 2: Install from a Git Checkout

### Prerequisites

- [Bun](https://bun.sh) `>= 1.3.14`
- Git
- **Linux OS sandbox (recommended):** `bubblewrap` (`bwrap`), with automatic Linux Landlock fallback on Landlock-enabled kernels
- **Desktop shell only (optional):** Rust toolchain (`stable` + `clippy`), plus on Linux: `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `pkg-config`

### Install Shims

```sh
git clone https://github.com/mgd34msu/goodvibes.git
cd goodvibes
bun install
./scripts/install-from-checkout.sh
```

This creates executable shims in `~/.local/bin` (override with `GOODVIBES_BIN_DIR`):

- `goodvibes` — Unified interactive TUI & CLI (`apps/cli/src/index.ts`)
- `goodvibes-agent` — Compatibility alias for `goodvibes --agent` (`apps/cli/src/agent-alias.ts`)
- `goodvibes-daemon` — Local background daemon server (`apps/daemon/src/index.ts`)

Ensure `~/.local/bin` is on your `PATH`.

---

## First-Time Launch & Onboarding

1. **Start the daemon** (or let `goodvibes` auto-start a local daemon):
   ```sh
   goodvibes daemon
   ```
   Or during development:
   ```sh
   bun run dev:daemon
   ```
2. **Launch the Terminal TUI:**
   ```sh
   goodvibes
   ```
3. **Or open the Local Web UI:**
   ```sh
   goodvibes web --port 4878 --open
   ```
   Opening `http://localhost:4878/` from a local browser connects automatically via loopback same-origin bootstrap without manually copying bearer tokens.
4. **Authenticate a provider or subscription:**
   - Run `/login` (or `/providers`) inside the TUI to sign in via **OpenAI ChatGPT / Codex OAuth**, **GitHub Copilot Device Flow**, **Claude Code**, **Codex** or another agent program, or to store an encrypted API key for any of the **54 built-in providers** (or custom providers in `~/.goodvibes/v4/providers.json`).
   - Run `/model` to pick your default model (automatically persisted in `model.default` across restarts).
   - Run `/setup` (or `goodvibes setup`) for the guided multi-topic Onboarding Wizard.

---

## Background Daemon Service Management

GoodVibes can generate and manage a user-level background service (`systemd --user` on Linux, `launchd` on macOS):

```sh
goodvibes service print      # Inspect the generated service unit/plist
goodvibes service install    # Install the user service
goodvibes service start      # Start the background daemon
goodvibes service status     # Check daemon reachability and service status
goodvibes service check      # Verify installed unit/plist health
goodvibes service restart    # Restart after an upgrade
goodvibes service stop       # Stop the service
goodvibes service uninstall  # Remove the user service
```

---

## Building the WebUI & Desktop App

```sh
# Production React WebUI bundle (served by `goodvibes web`)
bun run build:web

# Run React WebUI in development
bun run dev:web

# Rust / Tauri desktop tests and lints
(cd apps/desktop/src-tauri && cargo test)
(cd apps/desktop/src-tauri && cargo clippy --all-targets -- -D warnings)
```

---

## Shell Completions

Generate completions for Bash, Zsh, or Fish:

```sh
goodvibes completion bash
goodvibes completion zsh
goodvibes completion fish
```

---

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `GOODVIBES_HOME` | Override v4 state directory (default: `~/.goodvibes/v4`) |
| `GOODVIBES_BIN_DIR` | Override shim installation directory (default: `~/.local/bin`) |
| `EDITOR` / `VISUAL` | External editor launched by `Alt+E` / `Ctrl+G E` for drafting prompts |
| `NO_COLOR` | Disable ANSI color output (`NO_COLOR=1`) |
| `GOODVIBES_REQUIRE_LIVE_BWRAP` | Require live Linux `bwrap` execution in sandbox tests (`1`) |

---

## Health Checks & Diagnostics

```sh
goodvibes status
goodvibes doctor
goodvibes doctor routing
goodvibes doctor hooks
goodvibes doctor explain "rm -rf build"
goodvibes doctor --strict
```

---

## Uninstalling

Remove installed shims and binaries without touching your v3 or v4 user data:

```sh
./scripts/uninstall.sh
```

To also remove v4 state, delete `~/.goodvibes/v4/` (or your custom `$GOODVIBES_HOME`) after exporting any sessions or backups you want to keep.
