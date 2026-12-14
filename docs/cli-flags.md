# GoodVibes v4 CLI Subcommands & Flags

GoodVibes v4 ships one unified CLI/TUI binary (`goodvibes`, plus `goodvibes-daemon` and the legacy `goodvibes-agent` alias). Unknown flags or invalid arguments fail immediately with exit code `2`.

---

## Subcommands

### Interactive & Headless Execution

| Command | Description |
| --- | --- |
| `goodvibes [tui] ["<prompt>"]` | Launch the unified interactive 2D cell-grid TUI (connects to local daemon over WebSocket, or starts an embedded daemon if none is running) |
| `goodvibes --agent` | Opens the integrated Agent/Autonomy & Fleet cockpit pane on startup (legacy `goodvibes-agent` shim aliases to this) |
| `goodvibes run\|exec "<prompt>"` | Scriptable headless turn runner (also triggered by `-p` / `--prompt` / `--print`) |
| `goodvibes daemon\|serve [--port 4878]` | Start the standalone local GoodVibes v4 daemon |
| `goodvibes web [--port 4878]` | Start the daemon serving the built React WebUI |
| `goodvibes acp` | Run GoodVibes as an ACP JSON-RPC 2.0 stdio host for Zed and compatible IDEs |

### Setup, Diagnostics & Daemon Service

| Command | Description |
| --- | --- |
| `goodvibes setup` | Launch the guided multi-topic Onboarding & Setup Wizard |
| `goodvibes auth` | Manage provider authentication and OAuth subscriptions |
| `goodvibes status` | Show live daemon connectivity, cursor, mode, default driver, sessions, and active Fleet count |
| `goodvibes doctor [explain\|routing\|hooks] [--strict]` | Run workspace, daemon, routing, and security diagnostics |
| `goodvibes service <print\|status\|check\|install\|start\|stop\|restart\|uninstall>` | Manage the OS user background daemon service (`systemd --user` / `launchd`) |
| `goodvibes support-bundle <export [path]\|inspect <path>>` | Create or inspect a tier-2 (`export`) redacted diagnostic support bundle |

### Providers, Sessions, Fleet, MCP & Resources

| Command | Description |
| --- | --- |
| `goodvibes providers\|models [list\|current\|use <model>\|discover <provider>]` | List providers, show/set `model.default`, or run live `/models` discovery |
| `goodvibes drivers` | Probe status of all 7 unified `AgentDriver` harnesses |
| `goodvibes sessions [list\|show\|export\|resume]` | Inspect, export, or resume daemon sessions |
| `goodvibes ps\|fleet [list\|inspect\|stop\|clean\|wait]` | Inspect and control active Fleet / subagent nodes (`-w`/`--wide`, `--flat`, `--sort <k>`, `-q`, `--all`) |
| `goodvibes mcp [list\|serve\|import\|remove]` | Manage external MCP servers or run GoodVibes as an MCP stdio server |
| `goodvibes modules` | List or toggle the 35 opt-in modules |
| `goodvibes secrets [list\|set [--stdin]\|delete]` | Manage encrypted AES-256-GCM secrets in `~/.goodvibes/v4/secrets.enc` |
| `goodvibes config` | Read or update daemon settings |
| `goodvibes work [list\|show\|create]` | Manage workspaces and tasks |
| `goodvibes plugin` / `goodvibes bundles` / `goodvibes trust` | Scaffold, install, inspect, and trust-gate local plugins and bundles |
| `goodvibes remote [discover\|pair]` / `goodvibes pair` | Discover remote daemons and generate scoped pairing codes |
| `goodvibes open goodvibes://...` | Handle validated `goodvibes://` deep links |
| `goodvibes memory\|knowledge\|skills\|hooks\|schedules\|workflows\|channels\|tailscale\|ssh\|cluster\|browser\|ci` | Inspect and manage opt-in module resources from the CLI |
| `goodvibes import-v3 [--source <dir>] [--archive-v3]` | One-way read-only migration from GoodVibes v3 (pass `--archive-v3` to tidy loose legacy files into `~/.goodvibes/v3/`) |
| `goodvibes completion <bash\|zsh\|fish>` | Print shell completion scripts |

---

## Flags Reference

### Execution, Output & Budget

| Flag | Description |
| --- | --- |
| `--output`, `-o <text\|json\|stream-json>` | Output format (`json` and `stream-json` include `schemaVersion: 1` and `stopReason`) |
| `--json` | Shorthand for `--output json` |
| `-p`, `--prompt`, `--print <text>` | Run headless with the given prompt |
| `--prompt-file <path\|->` | Read prompt text from a file or `-` (stdin) |
| `--schema <json\|file>` | Enforce structured JSON output schema in headless mode |
| `--timeout <duration>` | Turn deadline (`500ms`, `30s`, `2m`, `1h`; bare number = seconds; exit `124` on expiry) |
| `--max-turns <1..500>` | Maximum turns per headless invocation |
| `--max-budget-usd <num>` | Maximum spend budget for headless run (exit `3` if exceeded) |
| `--system-prompt <text>` | Transient per-session system prompt override (never mutates global daemon settings) |
| `-c`, `--config <key=value>` | Apply transient configuration override for the invocation |

### Model, Driver & Autonomy

| Flag | Description |
| --- | --- |
| `--driver <id>` | Driver override (`native`, `claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`) |
| `--model`, `-m <provider/model>` | Per-invocation model override (does not overwrite persisted `model.default`) |
| `--effort <none\|low\|medium\|high\|max>` | Per-session reasoning effort override |
| `--autonomy <off\|low\|medium\|high\|max\|yolo>` | Per-session Autonomy Slider stop (cannot be combined with `--mode`/`--just-vibes`/`--yolo`) |
| `--mode <ask\|jev-decides\|plan\|just-vibes\|yolo>` | Per-session permission mode override |
| `--just-vibes` / `--yolo` | Shorthand permission mode flags |
| `--answer-permissions[=allow\|deny\|stdin]` | Headless policy approval behavior (default: `deny`) |
| `--allowed-tools <csv>` / `--disallowed-tools <csv>` | Transient session-scoped tool allow/deny rules |

### Sessions, Workspace, Intake & TUI

| Flag | Description |
| --- | --- |
| `--cwd`, `-C <dir>` | Target workspace directory |
| `--continue` | Continue the most recent daemon session (fails with exit `2` if none exists) |
| `-r`, `--resume <id>`, `--session <id>` | Resume a specific daemon session |
| `--fork` | Fork the target session when combined with `--continue` or `--resume` |
| `--standalone` | Run against an isolated ephemeral in-process daemon (ideal for CI and scripts) |
| `--agent` | Open the integrated Agent/Autonomy & Fleet cockpit pane on startup |
| `--inline` | Run interactive mode in inline scrolling REPL instead of alternate-screen TUI |
| `--accessible` | Run interactive mode in screen-reader / accessible TTY mode |
| `--ssh <destination>` | Attach session tools to a remote SSH host |
| `--theme <id>` | Terminal ANSI theme (12+ bundled themes, `auto`, or `system`) |
| `--no-color` | Disable ANSI colors |
| `--quiet` / `--verbose` | Reduce or increase diagnostic output |
| `--port`, `-p <0..65535>` | Port for `goodvibes daemon` or `goodvibes web` |
| `--intake-status` / `--intake-retry` / `--intake-resume` / `--intake-cancel` | Inspect or recover durable headless intake journal runs |
