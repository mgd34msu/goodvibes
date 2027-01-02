# GoodVibes v4 CLI Subcommands & Flags

GoodVibes v4.7.1 ships one unified CLI/TUI binary (`goodvibes`, plus `goodvibes-daemon` and the `goodvibes-agent` compatibility shim for `goodvibes --agent`). Unknown flags, conflicting flags, or invalid arguments fail immediately with exit code `2` (and emit structured JSON errors when `--json` / `--output json|stream-json` is set). A command waits for its answer as long as GoodVibes works on it. After some seconds it says so on stderr. `Ctrl+C` ends the command at any moment and stops the work too, where it can be stopped; otherwise the command says that the work goes on. A second `Ctrl+C` waits for nothing.

---

## Subcommands

### Interactive, Headless & Host Modes

| Command | Description |
| --- | --- |
| `goodvibes [tui] ["<prompt>"]` | Launch the unified interactive 2D cell-grid TUI (connects to local daemon over WebSocket, or starts an embedded daemon if none is running). When one of your [hosts](web-desktop-and-remote.md#other-computers-hosts) is the default, it opens there instead, and on this computer while that one can't be reached |
| `goodvibes --agent` | Opens with the pane that shows your agents and what they do (`goodvibes-agent` does the same) |
| `goodvibes run\|exec "<prompt>"` | Scriptable headless turn runner (also triggered by `-p` / `--prompt` / `--print`). When the agent was refused something, the output lists each of these actions and the [exit code](exit-codes.md) is `1` |
| `goodvibes daemon\|serve [--hostname <host>] [--port 4878]` | Start the local GoodVibes v4 daemon |
| `goodvibes web [--hostname <host>] [--port 4878] [--open]` | Start the daemon serving the built React WebUI (optionally open browser). When GoodVibes already runs, this uses the running one at its own address |
| `goodvibes acp` | Run GoodVibes as an ACP JSON-RPC 2.0 stdio host for Zed and compatible IDEs |
| `goodvibes relay serve [--hostname 127.0.0.1] [--port 4880]` | Run a standalone zero-knowledge E2EE Noise-NK WebSocket relay server. It needs a web server with a public name and a certificate in front of it, because GoodVibes connects only to relays on the internet at `wss://` |

### Setup, Auth, Diagnostics & Daemon Service

| Command | Description |
| --- | --- |
| `goodvibes setup` | Open the setup: which program answers, and how much it may do on its own |
| `goodvibes auth [status\|set <provider> [--stdin]\|set <KEY> [--stdin]\|delete <provider> [--yes]\|delete <KEY> [--yes]\|login github-copilot\|poll github-copilot <codeId>]` | Manage encrypted credentials and OAuth device-code sign-in (reads secrets via `--stdin` or hidden TTY prompt rather than argv). `set openai` stores the key of that provider, as `set OPENAI_API_KEY` does, and `delete openai` deletes it |
| `goodvibes trust [<folder>]` / `goodvibes untrust [<folder>]` | Trust a folder, or trust it no more; without a folder, the one you are in. In a folder you trust, GoodVibes' own agent follows its [`AGENTS.md` or `CLAUDE.md`](modules-and-mcp.md#instructions-of-a-project), its skills are on, and its Git hooks run when you commit |
| `goodvibes status` | Show whether the service runs, without starting it, and its autonomy level, the program for new chats, the chats and the agents at work, and the version of GoodVibes with the reason why a newer one could not be installed |
| `goodvibes doctor [explain <tool\|cmd>\|routing\|hooks] [--strict] [--json]` | Run workspace, daemon, routing, hook, and live policy diagnostics, and show the [unexpected errors](installation.md#health-checks--diagnostics) GoodVibes went on after |
| `goodvibes service <print\|status\|check\|install\|start\|stop\|restart\|uninstall> [systemd\|launchd]` | Manage the OS user background daemon service (`systemd --user` / `launchd`) |
| `goodvibes service refresh` | Once the running replies are finished, restart GoodVibes with the installed version |
| `goodvibes support-bundle [export <file>\|inspect <file>]` | Show a report for help with a fault or write it to a file, with passwords, keys and who you are taken out, or check whether a file is such a report and which version of GoodVibes wrote it |

### Providers, Sessions, Fleet, MCP, Plugins & Resources

| Command | Description |
| --- | --- |
| `goodvibes providers\|models [list\|current\|use <model>\|discover <provider>]` | List built-in & custom providers, show or set the model for new chats, or run live `/models` discovery |
| `goodvibes drivers [status\|models <program>\|install <program>\|update <program>]` | Probe status and versions of all 7 unified `AgentDriver` harnesses, list the models a program (`claude-code`, `acp:<agent>`, …) has for your account, or install and update `claude-code` and `antigravity` |
| `goodvibes sessions [list\|show <id>\|export <id> [markdown\|json]\|resume <id>] [--json]` | Inspect, export (without your home folder, user name and profile), or resume persisted WAL SQLite sessions |
| `goodvibes sessions import [<program> [<id>...]] [--all] [--json]` | List the conversations Claude Code, Codex, OpenCode, Muse and ACP agents have in this folder, or with `--all` in all folders, newest first; with a program and ids from the list, import those |
| `goodvibes ps\|fleet [list\|inspect <id>\|stop <id>\|clean\|wait <id>\|bring <id> [project\|agent]]` | List the agents at work, with `--all` also those that have ended and the background services, and inspect, stop or wait for one. `bring` brings what an agent has done in its copy of the project into the project, with `project` or `agent` for whose files count where both have changed the same (`-w`/`--wide`, `--flat`, `--sort status\|label\|kind`, `-q`, `--all`, `--timeout`) |
| `goodvibes mcp [list\|serve\|import\|reconnect <id>\|remove <id>\|repin <server>\|oauth <server>]` | Manage external MCP servers, SHA-256 tool schema pins, OAuth 2.1 login, or run GoodVibes as an MCP stdio server. `oauth` takes `--client-id <ID>` and `--client-secret` for a sign-in service that doesn't let apps register by themselves, and `--allow-http` or `--allow-private-host` for a server on this computer or in your own network. `oauth complete <state> <code>` finishes a sign-in whose browser can't get back to GoodVibes; the address the browser ended on works in place of both |
| `goodvibes mcp <add\|change> <id> [options] <url \| command...>` | Add an MCP server or change one: `--key[=<key>]` with `--header <name>`, `--no-key`, `--secret <NAME[=value]>`, `--env <NAME=value>`, `--unset <NAME>`, `--stdin`, `--sse`, `--all-projects`, `--this-project`. Options stand before the command of a local program; a key or secret without its value is asked for |
| `goodvibes plugin\|plugins <status\|reload\|panel\|run\|unload\|bundles\|init\|build\|validate\|sign\|verify\|trust>` | Manage live plugins, panels, SHA-256 pinned capability bundles, Ed25519 signing/verification, and trust tiers (`untrusted\|limited\|trusted`) |
| `goodvibes modules` | List or toggle the 38 opt-in modules |
| `goodvibes secrets [list\|set <KEY> [--stdin]\|delete <KEY> [--yes]\|reset [--yes]]` | Manage AES-256-GCM encrypted secrets in `~/.goodvibes/v4/secrets.enc`. `reset`: when they can't be opened any more, start without them; the files with the old ones are kept |
| `goodvibes config <get\|set> <name> [<value>]` | Read or update daemon settings. A name that doesn't exist is refused, with the one you probably meant, and a value the setting doesn't understand with what it expects. Switches take `on` and `off`, `yes` and `no`, or `true` and `false` |
| `goodvibes work\|tasks [list\|show\|create]` | Manage workspaces and autonomous work contracts |
| `goodvibes remote [discover\|pair]` / `goodvibes pair [--origin <url>]` | Discover remote daemons and generate single-use QR pairing codes, with an address the other device can open if there is one |
| `goodvibes open goodvibes://...` | Handle validated `goodvibes://` deep links |
| `goodvibes memory\|knowledge\|skills\|hooks\|schedules\|workflows\|channels\|tailscale\|ssh\|cluster\|browser\|ci` | Inspect and manage opt-in module resources from the CLI. On a terminal they print lines to read, into a file or another program JSON, and with `--json` always JSON. `goodvibes skills list` prints lines there too. `goodvibes workflows runs` shows what a run asks you; `goodvibes workflows approve <run> <step> [<choice>]` and `reject <run> <step>` answer it, `cancel <run>` stops the run. `goodvibes workflows run <id>` starts a workflow, and with `--wait` it stays until the run has ended (`0` when it is done, `1` when it failed, `130` when it was stopped) or, with `--timeout`, until that time is over. `goodvibes ci add <owner> <repository> <branch>` has the checks of a branch watched, at GitHub, GitLab or Forgejo, and `goodvibes ci check <id>` looks at them now. With `--wait` both stay until the checks are over: `0` when all have passed and the next look, about a minute later, finds no more, `1` when one failed, `130` when they were canceled, and `124` when the time of `--timeout` is over. `goodvibes ssh exec <hostId> <command>` sends everything after the host to the other computer as it is, so GoodVibes' own flags go before `ssh`. It writes the output as it comes and says how the command ended. `Ctrl+C` ends it there with everything it started, and a second `Ctrl+C` doesn't wait for that. With `--output json` you get one value at the end. When the host shows a key that isn't known yet, you see its fingerprint and are asked whether to trust it. Without a terminal nothing runs there until you trust it in an app |
| `goodvibes db <check\|restore\|salvage>` / `goodvibes backup` | `check` says whether the data is damaged or a newer version has used it, `restore` puts the data back as it was before the last update as long as the new version has not yet run without a failure, `salvage` repairs a damaged database offline. `backup` is an encrypted portable `~/.goodvibes/v4/` backup/restore of any size. A backup holds what you and your agents have made in the folder, such as changes in worktrees that are not committed and the files you opened from mails, and the sign-ins of the agent's browser. It names what it does not hold, with the reason. What was at work, due or still to be sent when the backup was made may have been done since, so it does not go on by itself after an import: each reply, run, schedule, purchase and message says so where you see it. `backup import --mode clone` makes a copy beside an installation that goes on. The assistant, schedules, watches and chat listeners that came with it then run on both computers. The web app and the terminal app say so until you choose: stop them on this computer, or let both run. You change that later in the web app in **Settings** → **Diagnostics** and in the terminal app in the menu under **Copied Installation** |
| `goodvibes import-v3 [--source <dir>] [--archive-v3]` | One-way read-only migration from GoodVibes v3 (pass `--archive-v3` to tidy loose legacy `~/.goodvibes/*` files into `~/.goodvibes/v3/`) |
| `goodvibes completion <bash\|zsh\|fish>` | Print shell completion scripts |
| `goodvibes version` / `--version` / `-V` / `-v` | Print CLI version |
| `goodvibes help [subcommand]` / `--help` / `-h` | Print general or subcommand-specific help |

---

## Flags Reference

### Execution, Output & Budget

| Flag | Description |
| --- | --- |
| `--output`, `-o <text\|json\|stream-json>` | Output format (`json` and `stream-json` include `schemaVersion: 1` and `stopReason`). `json` also has `steps`, each thing the agent and the agents it started did, with its `status` (`done`, `failed`, `refused`, `cancelled` or `unfinished`) and, where it changed something, its `files` with the number of lines `added` and `removed`, and `changedFiles` with all of them. Both have `warnings` when something you asked for with a flag can't be kept to in full. When the model's answer breaks off and begins anew, `text` has the whole new one below what came of the first, and the error output says so; `json` has only the new one, and in `stream-json` it follows another `turn.started` |
| `--json` | Shorthand for `--output json` |
| `--omit-accumulated` | Omit accumulated text field from `stream-json` delta frames (`goodvibes run` only) |
| `-p`, `--prompt <text>` / `--print` | Run headless with the given prompt (cannot be combined with a positional prompt or `--prompt-file`) |
| `--prompt-file <path\|->` | Read prompt text from a file or `-` (stdin) (`goodvibes run` only) |
| `--schema <json\|file>` | The JSON schema the answer has to fit (`goodvibes run` only). The model is given it, and the answer is checked against all of it. One that doesn't fit ends the run with `schema_error` and exit `1`, and `error` names the field that is wrong. What in the schema can't be checked, such as an address outside it, is named at the start and in `warnings` |
| `--timeout <duration>` | Turn or wait deadline (`500ms`, `30s`, `2m`, `1h`; bare number = seconds; exit `124` on expiry) |
| `--max-turns <number>` | End after this many steps (`goodvibes run` only) |
| `--max-budget-usd <num>` | Maximum spend budget for headless run (exit `3` if exceeded; `goodvibes run` only). It can only count a model whose price is known. For any other, such as one on a server of your own, the run says so on the error output and in `warnings`, and [you can enter a price](providers-and-models.md#usage-history) |
| `--system-prompt <text>` | Transient per-session system prompt override (never mutates global daemon settings) |
| `-c`, `--config <key=value>` | Another setting for this run alone, or for as long as this window of the terminal app is open (read as JSON when it is valid). It counts for the chats of the run and the agents they start. Your own setting stays as it is, and other chats don't notice. What GoodVibes does by itself, such as keeping the computer awake (`power.*`) or running schedules (`automation.enabled`), goes by it while the run lasts. Settings of the service itself, such as `permissions.*`, `remote.*` or `modules.*`, are refused while GoodVibes runs as a service |

What you set with `-c`, `--autonomy`, `--mode`, `--effort`, `--system-prompt` and the two lists of tools goes back to what it was when the command ends, also when it is killed or the computer goes off. What you change meanwhile in an app stays.

### Model, Driver & Autonomy

| Flag | Description |
| --- | --- |
| `--driver <id>` | Driver override (`native`, `claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`) |
| `--model`, `-m <provider/model>` | Model for this session, new or continued (does not overwrite the saved model) |
| `--effort <none\|low\|medium\|high\|max>` | Per-session reasoning effort override, until you pick another level in the chat |
| `--autonomy <off\|low\|medium\|high\|max\|yolo>` | Per-session Autonomy Slider stop (cannot be combined with `--mode`, `--just-vibes`, or `--yolo`) |
| `--mode <ask\|jev-decides\|plan\|just-vibes\|yolo>` | Per-session permission mode override |
| `--just-vibes` / `--yolo` | Shorthand permission mode flags. In a folder you have said you don't trust, a chat opens at your saved level instead of `yolo` and says so; `--trust --yolo` trusts the folder and uses it |
| `--answer-permissions[=allow\|deny\|stdin]` | Headless policy approval behavior (`goodvibes run` only; bare `--answer-permissions` selects `stdin` NDJSON approval protocol and requires `--output stream-json`). `allow` doesn't confirm purchases: the run waits until you answer them in GoodVibes, see [Purchases](autonomy-and-permissions.md#purchases). Nor does it open a lock or run a scene in [Home Assistant](modules-and-mcp.md#personal-channels--smart-home-9): that takes your answer to its card |
| `--allowed-tools <csv>` / `--disallowed-tools <csv>` | Tools that run without asking, and tools that never run, for this run and the helpers it starts (`goodvibes run` only; repeatable). `--disallowed-tools` counts at every autonomy level, `yolo` included, and wins when a tool is in both lists. `--allowed-tools` doesn't lift the `never-run` list, your deny rules or `off`. Both lists are for GoodVibes' own agent, with the names its tools have: commands run with `exec`. You are told when it has no tool of a name you give |

### Sessions, Workspace, Intake, Daemon & TUI

| Flag | Description |
| --- | --- |
| `--cwd`, `--working-dir`, `--cd`, `-C <dir>` | Target workspace directory (exit `2` if it doesn't exist) |
| `--trust` | Trust the folder this command works in, before it starts |
| `--continue` | Continue the most recent daemon session, on the default host when you have one and it can be reached (cannot be combined with `--resume`/`--session`). A window that was only opened, with nothing written in it, leaves no session behind |
| `-r`, `--resume <id>`, `-s`, `--session <id>` | Resume a specific daemon session. One that isn't on this computer is looked for on the default host |
| `--fork` | Fork the target session when combined with `--continue` or `--resume` |
| `--standalone` | Run against an isolated ephemeral in-process daemon (ideal for CI and scripts) |
| `--agent` | Open with the pane that shows your agents and what they do |
| `--no-alt-screen`, `--inline` | Run interactive mode in an inline scrolling REPL instead of alternate-screen TUI |
| `--accessible` | Run interactive mode in screen-reader / accessible TTY mode (implies `--inline` and `--no-color`) |
| `--ssh <destination>` | Attach interactive TUI session tools to a remote SSH host, which needs Python 3.6 or later (`native` driver only; remote-only isolation enforced) |
| `--theme <id>` | Terminal ANSI theme (14 bundled themes, `auto`, or `system`) |
| `--no-color` | Disable ANSI colors |
| `--hostname`, `--host <host>` | Bind host for `goodvibes daemon`, `goodvibes web`, or `goodvibes relay serve`. With an address in your network, the service listens at `127.0.0.1` as well, for the apps on this computer |
| `--port <0..65535>` | Bind port for `goodvibes daemon`, `goodvibes web`, or `goodvibes relay serve` |
| `--open` | Automatically open the browser URL (e.g. `goodvibes web --open`) |
| `--watch` | Enable continuous watch mode where supported |
| `--source <dir>` / `--archive-v3` | Specify custom v3 source directory or archive loose legacy `~/.goodvibes/*` files into `~/.goodvibes/v3/` (`goodvibes import-v3`) |
| `--all`, `-a` / `--wide`, `-w` / `--flat` / `--sort <status\|label\|kind>` | Output layout and sorting flags for `goodvibes ps` / `fleet` |
| `--strict` | Fail with non-zero exit on warnings (`goodvibes doctor --strict`) |
| `--stdin` | Read secret value from stdin (`goodvibes auth set` / `goodvibes secrets set` / `goodvibes mcp add`, `change` and `oauth`) |
| `--yes`, `-y` | Confirm non-interactive destructive or install operations (`secrets delete`, `secrets reset`, `auth delete`, `plugin bundles install`) |
| `--quiet`, `-q` / `--verbose` | Reduce or increase diagnostic output |
| `--intake-status` / `--intake-retry` / `--intake-resume` / `--intake-cancel` | For the newest `goodvibes run` of this folder that was cut off before it had its answer: say how far it came, send its message if it was not sent yet, go on with it, or forget it. Give one of them at a time, without another message. Runs that still work are left out |

---

## Plugin CLI Reference (`goodvibes plugin`)

```sh
goodvibes plugin status [--json]
goodvibes plugin reload [<id>] [--json]
goodvibes plugin unload <id> | --all [--json]
goodvibes plugin run <command> [words...] [--json]
goodvibes plugin panel [<panelId> [actionId]] [--width <n>] [--height <n>] [--json]
goodvibes plugin bundles browse <index-url-or-file> [--require-signed] [--trusted-publisher <fingerprint>] [--min-sequence <n>]
goodvibes plugin bundles install <address-or-file> --sha256 <pin> [--source git|url|file] [--ref <git-ref>] [--yes]
goodvibes plugin bundles list | uninstall <id>
goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]
goodvibes plugin build <dir> [--out <dir>] [--bundle-npm]
goodvibes plugin validate <dir> | --manifest <path> | --index <path>
goodvibes plugin sign --dir <dir> --key <ed25519.pem>
goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]
goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>] [--pubkey <ed25519.pub.pem>] [--yes]
goodvibes plugin trust list | revoke <id>
```

## Backup & Database CLI Reference (`goodvibes backup`, `goodvibes db`)

```sh
goodvibes backup export <file.gvbackup> [--include-code-indexes]
goodvibes backup import <file.gvbackup> [--target <folder>] [--mode migrate|clone] [--force]
goodvibes backup transfer <address> [--out <file.gvbackup>] [--mode migrate|clone] [--force] [--include-code-indexes] [--token-file <file>|--token-stdin]
goodvibes db check [--quick]
goodvibes db restore
goodvibes db salvage [--db goodvibes|decisions] [--allow-foreign-key-violations]
```

- `transfer` fetches the backup from the GoodVibes at this address and reads it in here. With `--out` alone, it only writes the file. Where that GoodVibes asks for a passkey from every other device (`remote.stepUpScope` is `all-remote`), make the backup there with `export` and bring the file here.
- `--mode migrate` is for a move: this computer takes the place of the other one, and devices stay paired. With `--mode clone` both go on.
- `--force` replaces the data that is here already. `--include-code-indexes` also takes along what GoodVibes could make again from your files.
- The passphrase comes from `--passphrase-file <file>` or `GOODVIBES_BACKUP_PASSPHRASE`, and without either you are asked for it.
- `--data-dir <folder>` names the folder with the data when it is not the usual one.
- `check` reads all of the data. With `--quick` it only opens it, so damage can go unnoticed, and says whether a newer version has used it.
