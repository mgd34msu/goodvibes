# Installation & Setup

GoodVibes v4.7.2 runs on **Linux** and **macOS** (`x64` and `arm64`, plus Windows via **WSL2**) and stores all runtime state under `~/.goodvibes/v4/` (or `$GOODVIBES_HOME`).

```text
~/.goodvibes/
  v3/       Archived v3 configuration (created via --archive-v3)
  v4/       GoodVibes v4 runtime state (goodvibes.db, secrets.enc, daemon.json, cache/, worktrees/)
  next/     Reserved exclusively for unreleased goodvibes-next development branches
```

---

## Option 1: Install from a Release (Recommended)

```sh
curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/install.sh | sh
```

This downloads the newest release, checks it against its SHA-256 checksum, and installs its three commands into `~/.local/bin`.

The same command brings an existing installation to the newest release. If GoodVibes runs, it waits until the running replies are finished, and starts it again with the new version. The version before stays beside the new one, and comes back by itself when the new one doesn't run.

To choose more, download [`scripts/install.sh`](../scripts/install.sh) and start it with options:

```sh
sh install.sh [--version <tag|latest>] [--bin-dir <path>] [--from-dir <local-release-dir>] [--yes]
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

## Updating

A release, a Git checkout and the desktop app are all updated from GoodVibes itself:

- **Terminal app:** `/settings`, part **System**, shows the installed and the newest version. **Update to the Newest Version** installs it, and so does `/update`. `/update check` only looks.
- **Web app and desktop app:** **Settings → Diagnostics → Service and power** shows the version. **Check Updates** looks for a new one, and **Update** installs it.

The update waits until the running replies are finished. Then the service installs the new version and starts again, and each app says how far it is and how it ended. Each open page of the web app then loads its new version by itself as soon as nothing is typed or running on it, and opens at the same place. Until then, **Update** in its top bar does it. What you typed is there again afterwards, however long it is. When the browser can't store it, the page says so, and the new version loads when you press **Update** again. While a terminal, a preview, or a page of an MCP server or a plugin is open, the new version waits, and a notice says what for. **Load Now** in the notice loads it all the same: a terminal comes back as it was, but what is typed in one of the other pages is lost. Keys, passwords and chosen files aren't kept: the page names the ones to enter again. If the new version fails to start three times in a row, or can't start a module that ran before, the previous one comes back. A start has failed when GoodVibes ends with an error, crashes or hangs before it has run for 30 seconds, however long that takes and however far apart the starts are. One that you end yourself, a power cut, a full disk or a port that another program uses doesn't count, and neither does a module that only fails because of something outside GoodVibes, such as a missing network. A start hangs when it hasn't got on for 10 minutes; one that is busy with a large database may take any time. Everything you did since the update is still there then. What the previous version has no place for, such as a setting that only the new one has, stays in a file named `goodvibes.db.from-…` in the data folder. The next version that works takes it over and removes the file. Keys and stored values that only the previous version needs are deleted once the new one has run for 30 seconds.

At its first start the new version keeps a copy of your database for that time. On btrfs, xfs and APFS the copy takes neither time nor space. Elsewhere it takes as much space as the database, and with a large database a while: the apps then say "Keeping a copy of your data before the update…" and go on by themselves. The update and the installation command look before the download whether there is space for the release and the copy, and say how much is needed when there isn't. If the space runs out later, nothing is changed, the previous version comes back, and the message says how much space is missing. When the disk is too full for any start, GoodVibes waits, says why in `goodvibes service status`, the terminal and both apps, and starts by itself as soon as there is room. A disk can take no more files although it has space left: deleting files makes room then, too.

When an update is cut off, by a power cut for example, the next start of GoodVibes finishes it first, or brings the previous version back. A terminal window that is open keeps its own version until you open it again.

An older version can't read data that a newer one has used. GoodVibes leaves the data as it is then, says which version has used it and gives you the command to install the newest one. The installation command looks for that, too, before it changes anything. As long as the new version has not yet run without a failure, you can go back to the data from before the update, with what was done since: `goodvibes service stop`, then `goodvibes db restore`, and then install the older version.

- **A release** is replaced by the newest release, after its checksum was verified and each of its programs was started once with `--version`. If one doesn't run on this computer or is another version, or there isn't enough space on the disk, the installed release stays. The reason stands beside the new version until it is installed, and **Try Again** tries it once more. This works while automatic updates are off, too. Versions 4.2.6 to 4.4.0 can't install a newer release themselves ("Archive decompressed size exceeded maximum limit"): bring them up to date once with the [command that installs a release](#option-1-install-from-a-release-recommended).
- **A Git checkout** gets the newest commit of its branch, as with `git pull --ff-only`, with its packages, its commands and, when you have built it, its web app. If you changed files in the checkout or it has commits of its own, nothing there is touched, and GoodVibes tells you so. The service must have been started with the `goodvibes` command or as a [background service](#background-daemon-service-management).
- **The desktop app** is updated together with the GoodVibes it brings along, and is checked in the same way as a release. Then it starts again with the same windows, and what you have typed in them is still there. Only keys and passwords have to be entered again. After an update that wasn't begun in this app, **Update** at the top of the window does that.
  - The **AppImage** is replaced where it lies, under the name you gave it.
  - The **app on a Mac** is replaced where it lies. It must be in a folder such as Applications, and not run from the disk image.
  - The **`.deb`** is installed by your system, which asks for your password.

  Where that can't be done, for example because the folder belongs to the system or nothing can ask for the password, GoodVibes downloads and checks the new version and shows the command that installs it. When there is another installation beside the desktop app and that one runs, both stand there with their versions, and each is updated by itself. Up to version 4.4.0 the desktop app can't do this: [download the new one](web-desktop-and-remote.md#packaged-desktop-install-images) once.

GoodVibes installs an update when you ask for it. It can also do so by itself once you have told it where to look:

```sh
goodvibes config set update.releasesUrl https://api.github.com/repos/mgd34msu/goodvibes/releases/latest
```

It then looks every hour and installs a new version as soon as nothing runs. That works for a release and for the desktop app, but not for a Git checkout, and not where your system asks for your password, as for the `.deb`. An address of your own can stand there too, if it answers as GitHub does; **Update** then also looks there. `goodvibes config set update.releasesUrl null` switches it off again.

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
   - Run `/login` (or `/providers`) inside the TUI to sign in via **OpenAI ChatGPT / Codex OAuth**, **GitHub Copilot Device Flow**, **Claude Code**, **Codex** or another agent program, or to store an encrypted API key for any of the **54 built-in providers** (or a connection to a proxy or model server of your own).
   - Run `/model` to pick your default model (automatically persisted in `model.default` across restarts).
   - Run `/setup` in the terminal app to go through the setup topic by topic. `goodvibes setup` in the shell asks only who answers, and how much it may do on its own.

---

## Background Daemon Service Management

GoodVibes can generate and manage a user-level background service (`systemd --user` on Linux, `launchd` on macOS):

```sh
goodvibes service print      # Inspect the generated service unit/plist
goodvibes service install    # Install the user service
goodvibes service start      # Start the background daemon
goodvibes service status     # Which GoodVibes runs, and what systemd or launchd says of the service
goodvibes service check      # Verify installed unit/plist health
goodvibes service restart    # Restart the service
goodvibes service refresh    # Once the running replies are finished, restart GoodVibes with the installed version
goodvibes service stop       # Stop the service
goodvibes service uninstall  # Remove the user service
```

On Linux the unit is written to the folder your systemd reads: `~/.config/systemd/user`, or `systemd/user` in your `XDG_CONFIG_HOME`. If there is one already, `install` changes only the program, the data folder when you name one with `GOODVIBES_HOME`, and the lines GoodVibes needs. What you have written into it stays, and `install` names it. The same holds for the plist on macOS.

A data folder has one GoodVibes at a time, and a command or the desktop app may have started one before the service. `install` and `start` then have the service take over: they wait until the running replies are finished, end the other one and start the service. When GoodVibes runs in an open terminal window, the service starts as soon as you close that window. `stop` and `restart` reach whichever GoodVibes runs for the data folder, and don't wait for running replies. `status` says which one runs, and ends with 0 when one does and with 3 otherwise. `uninstall` ends the service and removes its entry. When it can't end it, as without a connection to systemd after `su`, it says what still runs and how to end that, and ends with 1.

Before it ends, GoodVibes stores everything and ends the commands, shells and servers it has started. One that still works then, like a database that writes what it has in memory, gets up to 90 seconds for it. One that does nothing for 5 seconds is ended by force. A program that hangs in the system, for example on a network folder that doesn't answer, can't be ended: it is left behind and does not keep the service from stopping or starting again. `stop`, `restart` and `refresh` say what they wait for when it takes longer than a moment. After a crash, most of what ran in a sandbox has ended with GoodVibes at once. What is left gets the same time before systemd starts GoodVibes again.

When a command of the agent needs more memory than there is, Linux ends that command and not GoodVibes, and the agent is told why it ended.

For this the systemd unit has the lines `TimeoutStopSec=infinity` and `OOMPolicy=continue`, and the lines `KillMode=process` and `ExecStopPost=`, which leave the ending to GoodVibes also after a crash. A unit that lacks them, from an earlier version or written by hand, gets them at the next start. If you have set `TimeoutStopSec=`, `OOMPolicy=` or `KillMode=` yourself, yours stays, and with your own `KillMode=process` the programs GoodVibes has started go on without it. If you put an older version of GoodVibes back by hand, the line `ExecStopPost=` also ends what that one leaves behind.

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
| `GOODVIBES_BROWSER_CDP_URL` | Let the agent use a Chrome or Chromium that you started yourself with `--remote-debugging-port`, in place of the browser GoodVibes starts, such as `http://127.0.0.1:9222`. It is set for the GoodVibes service |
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

When something in GoodVibes goes wrong that it wasn't ready for, it goes on: your other chats, agents and terminals don't notice. What it was doing at that moment may not be done. Each such error stands under **Settings → Diagnostics → Unexpected errors** in the web and desktop app, under **Diagnostics** in the menu of the terminal app, and in `goodvibes doctor`, with how often it came and when, and in the log. The same error many times is one entry. The list is kept over a restart, and an update empties it. GoodVibes only ends when something goes wrong while it starts, or when it can't open its database any more.

On a full disk, a reply that can't be stored ends with a message that says so. What it did until then is kept and stored as soon as there is room, and your next message goes on from there.

---

## Uninstalling

For a release:

```sh
curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/uninstall.sh | bash
```

For a Git checkout, in its folder:

```sh
./scripts/uninstall.sh
```

This ends GoodVibes, waits until it has stored everything, and then removes its commands, its programs and the background service. Your data stays, and so does the folder of the checkout. Run it in a terminal of your system, not in one inside GoodVibes.

To delete your data as well, export the sessions and backups you want to keep, and add `--purge-state` (`| bash -s -- --purge-state` for a release). This deletes the folder with your data and the copies of attached files in `~/.cache/goodvibes/files`. That folder is the one in `$GOODVIBES_HOME`, otherwise the one that the background service uses, otherwise `~/.goodvibes/v4/`. When there is data in another one of these folders too, it stays, and the uninstaller names the folder and the command that deletes it. `~/.goodvibes/v3/` always stays.

The uninstaller finds the folders that you chose when you installed GoodVibes by its commands and its background service. If it doesn't, name them with `--bin-dir <folder of the commands>` and `--install-dir <folder of the programs>`.

The desktop app is removed the way it was installed: with your package manager, or by deleting it, together with the version before that an update keeps beside it under the same name with `.previous` at the end. The GoodVibes it has started runs on after the app is closed. While it runs, the uninstaller names it and doesn't delete your data.
