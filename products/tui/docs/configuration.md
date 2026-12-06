# Configuration reference

Settings are layered, not stored in a single working-directory file. Four layers apply in order, and each later layer wins over the ones before it:

| Layer | Source |
| --- | --- |
| 1. Defaults | Built into the platform config schema |
| 2. Global TUI settings | `~/.goodvibes/tui/settings.json` |
| 3. Project settings | `.goodvibes/settings.json` at the project's root: one file every program and the daemon read for the project (a 3.5.0 project's `.goodvibes/tui/`, `.goodvibes/agent/` and `.goodvibes/daemon-host/settings.json` are carried into it once and left as they were) |
| 4. CLI/runtime overrides | Flags at launch and live changes made during the session |

The shared file `~/.goodvibes/goodvibes.json` is reserved for future
cross-app state; TUI settings do not live there.

A project settings file travels with a repository, so whoever wrote the
repository wrote it. It can set only what is safe to take from a repository:
`display.*`, `ui.*`, `behavior.*`, `contract.*` (except `contract.gates`, which
runs commands), `worktree.setup.carryOverGlobs`, the checkpoint settings other
than `checkpoints.allowBroadRoot`, `agents.passiveInjection.*` and the context
window settings, and `permissions.mode`, `permissions.tools.*`,
`behavior.autoApprove` and `sandbox.enabled` only in the stricter direction.
Every other key in a project file, including `statusline.*`, provider and model
choices, judgment settings, destinations and the update feed, is skipped with a
notice naming it; set those in your own `~/.goodvibes/tui/settings.json`.

The same file decides the daemon's turns in the project: a web chat, a schedule's
run, a trigger's turn, a runner, a hosted session, a channel conversation and a
step of Work there run under its permission settings, as this program opened
there does. Where it sets nothing, the daemon's own settings apply; where both
set a protection, the stricter wins.

`storage.automaticProjectsFolder` ("Auto projects folder", kept in the
daemon's settings; System, Workspaces, `f`): where the daemon makes a project for
a chat that has none, the first time your own message there needs somewhere to
work. Empty (the default) means `~/goodvibes-projects`; a folder inside the
daemon's home is refused.

Most settings live under the schema owned by the platform config system and
are editable live from the fullscreen settings workspace (`/settings open`) or `/settings set`. See
[Key settings](#key-settings) below for a curated reference table of the most
commonly used ones. This page also documents the additional TUI-owned
namespaces you can add by hand to your settings file (further down). Those are
read directly from the settings file, and a missing or malformed value falls
back to the built-in default rather than erroring.

Settings sit next to several other stores that follow the same global-versus-project split:

| Path | What it holds |
| --- | --- |
| `~/.goodvibes/tui/secrets.enc` and the project's `.goodvibes/tui/secrets.enc` | Secure encrypted secrets; a key in the project's store is used once you stored it there or confirmed it with "Use a secret from this project's store" (Permissions and safety, Secrets) |
| `~/.goodvibes/goodvibes.secrets.json` and the project's `.goodvibes/goodvibes.secrets.json` | Plaintext compatibility secrets, with the same confirmation rule for the project's file |
| `~/.goodvibes/tui/services.json` | The service registry, backing auth/account surfaces in the TUI and daemon; a project's `.goodvibes/tui/services.json` adds only services whose credentials are keys in your store, and each one only after you confirm it with "Use a service this project defines" (Models and providers, Services) (an edit of its keys, header or host needs a new confirmation). A service's credential is sent by name only to its own `baseUrl` origin |
| `~/.goodvibes/tui/providers/*.json` | Custom provider JSON |
| `~/.goodvibes/tui/keybindings.json` | Keybinding overrides |
| `~/.goodvibes/tui/input-history.json` | Composer input history (REPL runs use unlinked per-run journals under `~/.goodvibes/repl-history/`) |
| `~/.goodvibes/tui/automation-jobs.json` | Scheduled and automation jobs (daemon-owned in the home tree) |

## Key settings

These settings live in the platform-owned config schema, not in the
TUI-extension namespaces documented further down this page. Edit them from the
fullscreen settings workspace (`/settings open`) or `/settings set`; the table below is listed here
for reference.

Settings the daemon acts on (`surfaces.*`, `controlPlane.*`, `watchers.*`,
`automation.*`, `device.*` and the rest of its domains) have one writer, the
daemon. While a daemon is reachable, changing one from the terminal sends it to
the daemon: the settings row shows "Saving to the daemon…" until it answers, a
value it refuses is written nowhere, and `/settings set` waits for the answer.
With no daemon running, the change is written to the daemon's settings file
for it to read when it starts.

| Key | Default | Description |
|-----|---------|-------------|
| `display.stream` | `true` | Stream responses token by token |
| `display.lineNumbers` | `off` | Line-number mode: `off`, `code`, or `all` |
| `display.collapseThreshold` | `30` | Lines before a block auto-collapses |
| `display.theme` | `goodvibes` | Terminal palette: `goodvibes`, `goodvibes-neon`, `catppuccin`, `tokyonight`, `dracula`, `nord`, `gruvbox`, `one-dark`, `rosepine`, `solarized`, `github` or `system` |
| `display.themeMode` | `auto` | Light/dark appearance: `auto` probes the terminal background once at startup, `dark`/`light` force a fixed appearance. A change applies at once however it is made (settings screen, `/settings set`, a settings-sync pull); `auto` applies at once when the terminal reported its background, else at the next launch. Independent of `display.theme` |
| `display.showThinking` | `false` | Show model thinking traces |
| `display.showTokenSpeed` | `false` | Show tokens/sec in status bar |
| `display.reduceMotion` | `false` | Reduce motion: the working spinner is one still mark with no colour sweep, and running rows in the conversation stop spinning (their times still count). Answers still appear as they are written; turn `display.stream` off to have each one appear whole |
| `display.mouseCapture` | `true` | Use the mouse in the terminal programs: on, clicks and the wheel reach the program; off, the terminal keeps the mouse, so you select and copy text the terminal's own way. Read when the program starts |
| `provider.model` | `openrouter:openrouter/free` | Active model ID, provider-qualified as `<provider>:<model>` |
| `provider.reasoningEffort` | `medium` | Reasoning depth for supported models |
| `provider.systemPromptFile` | `` | Path to a custom system prompt file |
| `behavior.autoApprove` | `false` | Deprecated alias for the `yolo` execution mode |
| `behavior.autoCompactThreshold` | `80` | Context % before auto-compact triggers |
| `behavior.saveHistory` | `true` | Persist conversation history |
| `behavior.returnContextMode` | `off` | Session return-context mode: `off`, `local`, `assisted` |
| `behavior.notifyOnComplete` | `true` | Emit terminal bell and desktop notification when a long turn completes or fails (not when you cancel it) |
| `behavior.guidanceMode` | `minimal` | Operational guidance mode: `off`, `minimal`, `guided` |
| `storage.secretPolicy` | `preferred_secure` | Secret storage policy: prefer secure backing store, fall back when allowed |
| `permissions.mode` | `jev-decides` | Approval mode: `ask-me`, `jev-decides`, `just-vibes`, `yolo`, or `plan` |
| `ui.systemMessages` | `conversation` (TUI override; `CONFIG_SCHEMA` default `panel`) | Where general system messages go: `conversation` or `both` shows them in the transcript (each is also kept in Notifications); `panel` sends them to Notifications only. Errors and warnings always show in the transcript |
| `ui.operationalMessages` | `conversation` (TUI override; `CONFIG_SCHEMA` default `panel`) | Where operational runtime notices (tools, agents, MCP, plugins) go: `conversation` or `both` shows them in the transcript (each is also kept in Notifications); `panel` sends them to Notifications only. Errors and warnings always show in the transcript |
| `ui.contractMessages` | `both` | Routing target for contract lifecycle updates: status, checks, corrections, owner questions and the outcome `conversation` or `both` shows them in the transcript (each is also kept in Notifications); `panel` sends them to Notifications only |
| `service.enabled` | `true` | Enable service-install and daemon-management verbs, including the standalone daemon's self-promotion to a supervised service at its first idle moment |
| `service.autostart` | `false` | Install/enable or disable/remove the OS autostart service |
| `service.restartOnFailure` | `true` | Restart managed daemon services after failure |
| `controlPlane.hostMode` | `local` | Control-plane bind mode: `local`, `network`, or `custom` |
| `controlPlane.port` | `3421` | Control-plane daemon/API port |
| `httpListener.port` | `3422` | Webhook/event listener port |
| `web.enabled` | `true` | Switch the web channel on; the web UI is served on the control-plane port after `goodvibes-daemon webui enable` |
| `web.hostMode` | `local` | Bind mode of the web UI's development server: `local`, `network`, or `custom` |
| `web.port` | `3423` | Port of the web UI's development server; the daemon never binds it and no link uses it |
| `orchestration.recursionEnabled` | `false` | Allow recursive agent orchestration under bounded policy controls |
| `orchestration.maxDepth` | `0` | Maximum recursive orchestration depth: `0` disables, higher values (up to `5`) allow deeper bounded recursion |
| `daemon.enabled` | `true` | Retired no-op kept only for 3.5.0 rollback compatibility (every program uses the daemon). Use `daemon.connectedHost.enabled: false` to stop dialing any daemon, and `service.autostart: false` to stop starting the daemon service at login; see [deployment-and-services.md](deployment-and-services.md) |
| `danger.httpListener` | `false` | Enable HTTP webhook listener |
| `tools.autoHeal` | `false` | Auto-fix syntax errors on write/edit |
| `tools.hooksFile` | `hooks.json` | Hook configuration file name, relative to the project working directory (the default is `<project>/hooks.json`) |
| `cache.enabled` | `true` | Enable provider-aware prompt caching |
| `cache.stableTtl` | `5m` | TTL for stable content (system prompt + tools; `5m` default at 1.25× write cost, `1h` selectable) |
| `cache.monitorHitRate` | `true` | Track and warn on low cache hit rates |
| `helper.enabled` | `false` | Send supporting work (compaction and resume summaries, session titles) to a cheaper helper model; off, it stays on the main model (titles on the tool LLM) |
| `helper.globalProvider` | `` | Helper model provider (e.g., `ollama`); empty means the tool LLM when it is enabled, else the main model |
| `helper.globalModel` | `` | Helper model ID (e.g., `llama3.2:3b`); empty means the tool LLM when it is enabled, else the main model |

## Permission modes

`permissions.mode` takes five values:

| Value | Behavior |
| --- | --- |
| `ask-me` | Reads, edits inside the workspace and calls a saved rule or `permissions.tools.*` allows run without asking. Jev reads each other call's risk: calls it reads as critical, irreversible or security-weakening, and owner-only decisions, wait for your reply, bound to the exact action, and the rest run. With no decision model in use, every such call your tool settings do not allow asks you |
| `jev-decides` (default) | Jev, the decision model, decides judgment calls: it permits ordinary work and justified risk and refuses genuinely harmful actions; owner-only decisions (granting access, loosening a security, judgment or payment setting, a call your own "always ask me" rule covers, a change asked for from a channel, a deletion nothing keeps a copy of, sending to a new recipient, sending content derived from untrusted text, and changing what a contract requires) still ask you, and Jev never answers them. With no working decision model it behaves as `ask-me`. While `jev-decides` is only the default (you have not chosen a mode), it also behaves as `ask-me` unless the endpoint, the model and every fallback target a decision can reach match the shipped calibration record (the hosted endpoint and `jev-latest`); choosing `jev-decides` yourself, in `/settings`, with Shift+Tab, for a hosted session or in a channel profile, applies it on any working decision model |
| `just-vibes` | Does as much as it can without interrupting you: Jev decides judgment calls when a decision model works; an owner-only decision, or a judgment with no decision model, is not run and is held, and the end of each run lists what was held (a headless run reports it as `heldForOwner`); Waiting for you, Held calls, approves one for the session and the work carries on with it when you ask; a call held in a daemon-hosted session (web UI) is also posted to the owner inbox, answerable with `approve` or `dismiss` in Waiting for you (the menu) or the web UI |
| `yolo` | Runs actions without safety decisions or prompts, except that a change asked for from a channel still goes to you and an act only you perform (answering an approval, granting access) is refused to the model; host containment, secret storage and payment limits still apply |
| `plan` | Allows read-only tools and refuses every mutating or exec tool with a structured plan-mode denial |

Older settings files keep working: `safe-owner`, `prompt`, `normal`,
`accept-edits` and `custom` are read as `ask-me`, `safe-jev` and `auto` as
`jev-decides`, `just-work` as `just-vibes` and `allow-all` as `yolo`; the file
is not rewritten, and `prompt`, `normal`, `accept-edits` and `custom` print a
one-line notice. How much each mode asks is in
[decision models](../../../docs/decision-model-policy.md#how-much-you-are-asked).
"Jev fallback policy" (`judgment.policy`, in the
decision model settings) says what happens to a call the decision model would
read or decide while a set model fails, or turns decision models off: `Hybrid`
(the default) decides it as `ask-me` does (held to the end of the run in
`just-vibes`); `Decision Model Only` refuses it with the reason; `No Decision
Model` asks no decision model, as with none set, so every decision takes its
fallback (a permission call comes to you, or is held in `just-vibes`). With no
decision model set, `jev-decides` behaves as `ask-me` whatever this setting.
`--just-vibes` and `--yolo` select those modes for one launch. `behavior.autoApprove` is a deprecated alias for `yolo`;
selecting an execution mode clears it. Per-tool overrides are the separate
`permissions.tools.<name>` keys, each `allow`, `prompt` or `deny`; an explicit
`deny` blocks that tool in the safe modes.

`Shift+Tab` cycles the execution modes of the current session in this order:
`ask-me` → `jev-decides` → `just-vibes` → `yolo` → `ask-me`. The change lasts for the session and
asks before entering `yolo` (declining moves on to `ask-me`); the saved `permissions.mode` changes only in
`/settings` (`/permissions` shows it). The key is `cycle-permission-mode` in the keybindings file. The Plan mode row of This conversation in
Permissions and safety toggles plan mode directly, and turning it off returns to the mode you were in when
you turned it on; `plan` is outside the cycle, and cycling from it, or leaving a plan mode that was not
entered there, starts again at `ask-me`.

Background and subagent tool calls follow the mode of the session that
started them, and their asks reach the owner through the same approval prompt
with the subagent named. A saved `permissions.backgroundAgents` is reported as
an unknown key and has no effect.

Changing `service.autostart` or `service.enabled` from `/settings` reconciles
the OS service where supported. On Linux this installs/enables, disables, or
rewrites the user `systemd` service so the daemon state matches the setting
instead of only changing JSON.

## Policy, permissions, and trust

The permission system is more than a prompt toggle. Policy evaluation is layered, matching prefix rules, arg-shape rules, path scope, network scope, and mode constraints, and every decision lands in a log for audit and review. Policy changes travel as bundles: a preflight review runs before a bundle applies, candidate bundles can be simulated with a divergence report before promotion, bundles are signed and their signatures verified, and the policy runtime tracks bundle lifecycle with promote, rollback, and diff support. The system can also generate rule suggestions from your actual approval decisions.

An adjacent trust layer grades plugins into trust tiers, can quarantine a plugin or degrade its posture, subjects marketplace entries and MCP servers to trust review, and exposes security and policy control-room surfaces for review and remediation. The result is that approvals, policy rollout, trust posture, and plugin degradation are inspectable product behavior.

## `checkpoints.*`: workspace checkpoint root guard

The workspace checkpoint manager takes whole-workspace snapshots at turn and
agent boundaries so a session can rewind. These keys tune the root guard that
decides where and how much it snapshots. All keys are optional; an omitted key
uses the manager's own default. They are listed in Settings under Sessions & History. A
value of the wrong type or out of range is reported at start and the default
applies.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `checkpoints.preferGitRoot` | boolean | `true` | Prefer the enclosing git repository's top level over the raw workspace root when the working directory is inside one. Keeps a session started in a subdirectory snapshotting the whole repo. Set `false` to snapshot exactly the working directory. |
| `checkpoints.allowBroadRoot` | boolean | `false` | Opt in to snapshotting a broad root (the filesystem root, your home directory, or `~/.goodvibes`). Such roots are refused by default to avoid an unbounded store. Set `true` only when a broad root is genuinely intended. |
| `checkpoints.allowLargeFirstSnapshot` | boolean | `false` | Opt in to a first snapshot whose full file sweep exceeds `maxFirstSnapshotFiles`. Refused by default with a message stating the count. |
| `checkpoints.maxFirstSnapshotFiles` | number | `50000` | Ceiling for the first-ever snapshot's file sweep, a whole number from 1 to 10000000. |
| `checkpoints.autoRetention` | boolean | `true` | Run a retention sweep automatically after each snapshot and once at startup. Set `false` to drive retention only via manual garbage collection. Retention keeps checkpoints by age and count (turn and agent-run: 24 h, 20; manual: 7 days, 100) and never removes the newest one; `/checkpoint list` and `checkpoints.list` say what the last sweep removed and why. |

Example (`.goodvibes/settings.json`; `checkpoints.allowBroadRoot` is taken only from your own settings file):

```json
{
  "checkpoints": {
    "preferGitRoot": true,
    "maxFirstSnapshotFiles": 20000
  }
}
```

## `statusline.*`: scriptable status line

Point `statusline.command` at any command and its output renders as a dim line
in the status area (just above the prompt). The command runs as a POSIX shell
command (`/bin/sh -c <command>`) in your working directory at each turn
boundary, when a turn completes, errors, or is cancelled, and once at
startup. Both keys are listed in Settings under Look & Feel and can be set with
`/settings set statusline.command <command>`.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `statusline.command` | string | *(empty)* | Shell command to run. Its first stdout line is shown. Empty disables the feature. |
| `statusline.timeoutMs` | number | `2000` | Per-run timeout in milliseconds, a whole number from 100 to 15000; a value outside that range is reported at start and the default applies. A command that exceeds it is killed and the line is cleared. |

Behavior notes:

- Only the **first line** of stdout is used. ANSI colors and control characters
  are stripped; the result is trimmed and capped at 512 characters.
- Each run is bounded by the timeout, and runs never overlap. Refreshes that
  arrive while a run is in flight coalesce into a single trailing run, so a slow
  command cannot stall the UI or pile up.
- If the command exits non-zero, times out, or fails to start, the line is
  cleared rather than left showing stale text.

The status line runs a command, so it is read only from your own settings file
(`~/.goodvibes/tui/settings.json`); a project settings file cannot set it.

Example (`~/.goodvibes/tui/settings.json`):

```json
{
  "statusline": {
    "command": "git rev-parse --abbrev-ref HEAD 2>/dev/null | sed 's/^/branch: /'",
    "timeoutMs": 1500
  }
}
```

## `behavior.*`: TUI-local notification keys

These keys are read directly by the TUI's notifier modules rather than by
the platform schema, so they do not appear in the Key Settings table above.
They are still editable from `/settings open behavior`, which injects them under
Look & Feel alongside the schema-owned `behavior.*` keys.

`behavior.notifyAfterSeconds` gates the long-running-turn notification, and
four separate boolean keys gate point-in-time alert classes covering a budget
breach, an agent failure, a contract failure or cancellation, and a tool call blocked on
your approval. `behavior.notifyOnlyWhenUnfocused` is the master gate over all
of them.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `behavior.notifyAfterSeconds` | number | `60` | Seconds a turn must run before a push notification fires; `0` turns it off. Delivers to the desktop (`notify-send` / `osascript`) and to any configured ntfy/webhook URLs. Notification text is metadata only: task kind, elapsed time, ok/fail, session id. Never conversation content. |
| `behavior.notifyOnBudgetBreach` | boolean | `true` | Alert when this conversation's cost passes the spending alert (`behavior.budgetAlertUsd`, the daemon's setting, set in Money, Spending, with `w`). `GOODVIBES_COST_BUDGET_USD=<usd>` seeds the budget on first run when no budget has been set yet; it never overrides one you set. |
| `behavior.notifyOnAgentFailure` | boolean | `true` | Alert when a delegated or background agent fails. |
| `behavior.notifyOnChainFailure` | boolean | `true` | Alert when a contract fails or is cancelled. |
| `behavior.notifyOnApprovalPending` | boolean | `true` | Alert the moment a tool call becomes a real, user-blocking permission prompt. Message text is tool name and permission category only, never the call's arguments. |
| `behavior.notifyOnlyWhenUnfocused` | boolean | `true` | Master gate over the four alert-class keys above and over `notifyAfterSeconds`: alerts fire only when the terminal is unfocused, or when focus state was never observed. Set `false` to fire regardless of focus. |

## `session.*`: session behavior

Listed in Settings under Sessions & History.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `session.autoTitle` | boolean | `false` | Auto-title an untitled session using the helper model when `helper.enabled` is on and a helper route is set, otherwise the configured tool LLM (`/settings` → Tools & Agents), after the first turn completes. Off by default because it spends a small model call. Only ever sets a system title (a title you set yourself is never overwritten), and it runs at most once per session. |

```json
{
  "session": { "autoTitle": true }
}
```

## `update.*`: launch-time self-update

Binary installs (the `curl … | sh` installer) check for a newer release at
every TUI launch and, when one exists, install it through the same
checksum-verified download/verify/swap path as `/update apply`, then restart
onto the new binary with a receipt line naming both versions. When the check
cannot complete quickly (offline, slow network) the current version starts
with a single line reading `update check skipped: offline`. Every swap keeps the outgoing
file at `<path>.previous`; `/update rollback` restores it in one command.
Package-manager and from-source runs never self-update at launch.

The daemon keeps itself current on its own schedule. `/update daemon` shows
what the connected daemon says about that: whether its update loop is on (and
why not), checks that keep failing, a release that is downloaded and waiting
(since when, and behind which work), and a release it rejected after a crash
loop. `/update daemon --check` runs one check now; it never forces an install.
The same view is in the Agent, in `goodvibes-daemon update`, and in the web
UI under Settings, Daemon & Telemetry.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `update.autoUpdateAtLaunch` | boolean | `true` | Check for and install a newer release at TUI launch. Set `false` to only update when you run `/update apply` yourself. |
| `update.launchCheckTimeoutMs` | number | `2500` | Budget for the launch-time version check, a whole number from 250 to 30000; a value outside that range is reported at start and the default applies. A check that outlives it is skipped and the current version starts. |
| `update.applyTimeoutMs` | number | `45000` | How long a launch waits for the download, verify, and swap before starting the installed version, a whole number from 5000 to 300000; a value outside that range is reported at start and the default applies. An update that outlives it is not cancelled: it keeps running in the background and says when it is done. |

```json
{
  "update": { "autoUpdateAtLaunch": false }
}
```
