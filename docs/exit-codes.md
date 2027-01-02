# GoodVibes v4 Exit Codes

Every GoodVibes binary (`goodvibes`, `goodvibes-daemon`) uses one consistent exit code contract for scripts, CI pipelines, and automation:

| Exit Code | Meaning |
| --- | --- |
| `0` | Success (command or turn completed cleanly, with everything allowed that the agent asked for) |
| `1` | Runtime, daemon, provider, or turn failure, a `goodvibes run` whose agent asked for something and was refused (also when the reply was written to its end; `refused` lists what, and `steps` shows where, or the error output without `--json`), a check that failed while `goodvibes ci add` or `ci check` waited with `--wait`, and a command of `goodvibes ssh exec` that failed (its own exit code is said at the end) |
| `2` | Invalid CLI usage, unknown flag, conflicting flags, bad duration/number, missing prompt, or unknown session |
| `3` | Unsettled turn (daemon disconnected before final settlement), a connection lost while waiting for the end of something, a device removed while watching (`ps --watch` only says that a connection is lost, and goes on when it is back), `--max-budget-usd` spend budget exceeded, or `goodvibes service status` when GoodVibes is not running |
| `124` | Turn or wait operation exceeded `--timeout <duration>` deadline |
| `130` | Turn or process cancelled by `SIGINT` / `SIGTERM` or explicit cancellation. For `goodvibes run` also: its waiting message or its chat was deleted, the chat was moved to another computer, or an agent of the chat was stopped or deleted. `error` says which. For `goodvibes ps wait` also: the agent was stopped or removed |

When `--json` or `--output json` / `--output stream-json` is passed, usage and runtime failures emit a structured JSON object (`{ "schemaVersion": 1, "ok": false, "stopReason": "...", "error": "..." }`) alongside the corresponding exit code.
