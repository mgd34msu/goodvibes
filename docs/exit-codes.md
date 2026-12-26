# GoodVibes v4 Exit Codes

Every GoodVibes binary (`goodvibes`, `goodvibes-daemon`) uses one consistent exit code contract for scripts, CI pipelines, and automation:

| Exit Code | Meaning |
| --- | --- |
| `0` | Success (command or turn completed cleanly) |
| `1` | Runtime, daemon, provider, policy denial, or turn failure, and a command of `goodvibes ssh exec` that failed (its own exit code is said at the end) |
| `2` | Invalid CLI usage, unknown flag, conflicting flags, bad duration/number, missing prompt, or unknown session |
| `3` | Unsettled turn (daemon disconnected before final settlement) or `--max-budget-usd` spend budget exceeded |
| `124` | Turn or wait operation exceeded `--timeout <duration>` deadline |
| `130` | Turn or process cancelled by `SIGINT` / `SIGTERM` or explicit cancellation |

When `--json` or `--output json` / `--output stream-json` is passed, usage and runtime failures emit a structured JSON object (`{ "schemaVersion": 1, "ok": false, "stopReason": "...", "error": "..." }`) alongside the corresponding exit code.
