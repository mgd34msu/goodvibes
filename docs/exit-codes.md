# GoodVibes v4 Exit Codes

Every GoodVibes binary (`goodvibes`, `goodvibes-agent`, `goodvibes-daemon`) uses one consistent exit code contract:

| Exit Code | Meaning |
| --- | --- |
| `0` | Success (command or turn completed cleanly) |
| `1` | Runtime, daemon, provider, or turn failure |
| `2` | Invalid CLI usage, unknown flag, conflicting flags, bad duration/number, missing prompt, or unknown session |
| `3` | Unsettled turn (daemon disconnected before final settlement) or `--max-budget-usd` budget exceeded |
| `124` | Turn exceeded `--timeout <duration>` deadline |
| `130` | Turn or process cancelled by `SIGINT` / `SIGTERM` or explicit cancellation |
