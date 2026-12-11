# GoodVibes v4 CLI & Headless Flags

## Entry Points

- `goodvibes` — Unified interactive ANSI TUI (connects to local daemon over WebSocket by default; starts an embedded daemon if none is running)
- `goodvibes-agent` — Alias for `goodvibes --agent` opening the integrated Agent/Autonomy & Fleet cockpit pane immediately
- `goodvibes run|exec "<prompt>"` — Scriptable headless runner
- `goodvibes daemon|serve [--port 4878]` — Standalone local daemon server
- `goodvibes web [--port 4878]` — Daemon serving the built React WebUI
- `goodvibes acp` — ACP JSON-RPC 2.0 stdio host for Zed / IDE clients
- `goodvibes import-v3 [--source ~/.goodvibes]` — One-way read-only migration from GoodVibes v3

## Flags

| Flag | Description |
| --- | --- |
| `--output`, `-o <text\|json\|stream-json>` | Output format (`json` and `stream-json` include `schemaVersion: 1` and `stopReason`) |
| `--timeout <duration>` | Turn deadline with optional suffix (`500ms`, `30s`, `2m`, `1h`; bare number = seconds) |
| `--max-turns <1..500>` | Maximum turns per headless invocation |
| `--prompt-file <path\|->` | Read prompt text from a file or `-` (stdin) |
| `--driver <id>` | Driver override (`native`, `claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`) |
| `--model`, `-m <provider/model>` | Model override |
| `--effort <none\|low\|medium\|high\|max>` | Reasoning effort |
| `--mode <ask\|jev-decides\|plan\|just-vibes\|yolo>` | Active permission mode |
| `--just-vibes` / `--yolo` | Shorthand permission mode flags |
| `--answer-permissions <allow\|deny>` | Headless policy approval behavior (default: `deny`) |
| `--cwd`, `-C <dir>` | Target workspace directory |
| `--continue` / `--resume <id>` / `--session <id>` / `--fork` | Continue, resume, or fork an existing daemon session |
| `--standalone` | Run against an isolated ephemeral in-process daemon (ideal for CI) |
| `--agent` | Open the integrated Agent/Autonomy cockpit pane on startup |
| `--theme <id>` | Terminal ANSI theme (12 bundled themes + `system`) |
| `--port`, `-p <0..65535>` | Port for `goodvibes daemon` or `goodvibes web` |

Unknown flags fail immediately with exit code `2`.
