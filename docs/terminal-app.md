# Terminal App (TUI) Guide

GoodVibes v4.4.0 ships a single unified terminal application (`goodvibes`) backed by a 2D cell-grid ANSI compositor with frame coalescing, borderless workspace modals, **73 declarative slash commands**, mouse and Kitty keyboard support, and a shared WebSocket daemon connection.

---

## Launching the Terminal App

```sh
goodvibes                    # Full-screen interactive TUI
goodvibes --agent            # Launch directly with the Agent/Autonomy & Fleet cockpit pane open
goodvibes --inline           # Inline scrolling REPL mode (no alternate screen; alias: --no-alt-screen)
goodvibes --accessible       # Screen-reader / accessible TTY mode (implies --inline and --no-color)
goodvibes --ssh user@host    # Remote SSH workspace session (native driver, remote-only isolation)
goodvibes --standalone       # Isolated ephemeral in-process daemon (no shared state)
```

The folder you start in becomes a project. In a folder below a project you already have, GoodVibes uses that project (the nearest one above) and works in the folder you are in. A project in your home folder counts only for the home folder itself.

---

## Screen Layout & Chat Ergonomics

- **Header**: Single gradient status row showing version, session title, active host, and live daemon connection state.
- **Bottom-Aligned Transcript**: User prompts render in a tinted accent card; assistant replies stream live with syntax-highlighted code blocks, Mermaid diagrams, inline images, and optional token usage (`display.showUsage`).
- **On-Demand Work Tree**: Plain chat turns keep the transcript clean with zero duplicate summary boxes. When a turn uses tools or spawns subagents, it is drawn as one connected Work Tree in its place in the transcript: a header with the model, tool count and time, the calls and what the assistant wrote between them along a single line, and the answer closing it. Each call shows what it did, its result and its time in columns; a running call has a turning circle and a live time, and reads or searches that succeed one after another share a row (`Read 6 files`), while anything that failed keeps its own. It scrolls with the conversation. Click a row or press `Alt+Up` to select it, and click it again or press `Enter` to open it.
- **Agents & Workflows**: Every agent and workflow step has its own branch, drawn inside the one that started it, with columns for its result, tool calls, cost and time. Steps that run at the same time run side by side and join again where a later step waits for them; steps still to come say what they wait for, and steps that never ran say `not run`. `←` and `→` fold and unfold a selected branch, `Enter` opens that agent or step full screen and `Esc` goes back, and agents that finished without a problem fold by themselves once you send your next message. An agent or workflow you start in a new session, before any reply, stands under `started by you`. With Show Thinking on, thinking is a row in its place in the reply; otherwise it stays closed.
- **Messages from Other Devices**: A message sent to the open session from the web app, a phone or a channel shows here as it starts, in the same card as your own. One that has to wait is in the queue above the composer until then.
- **Replies Nobody Asked For**: When another agent program goes on by itself, one muted line in place of a card says why, and the reply stands below it. See [Working With Another Agent Program](providers-and-models.md#working-with-another-agent-program).
- **Reopened Sessions**: A session looks the same when you open it again as it did when you left it: the order of each reply, its agents and workflows, tool results, and the notices and `!` command output shown between messages.
- **Search**: `Ctrl+F` also finds text inside closed rows, folded agents and the ends of long output. `Enter` opens the row the search is at, then goes to the next match.
- **Links**: A web or mail link in a reply opens when you click it.
- **Tables**: Drawn as boxes up to the full width of the terminal, with long text wrapped inside its cells. When a table has more columns than fit, the last column says how many are missing (`+3`), and `Open full table` under it opens the whole table as a temporary Markdown file, or inside the app over SSH. Copying a selection leaves out borders and copies each table row once, with every column.
- **Code & Changes**: An edit shows what it changed right under its row: the file's own line numbers, removed and added lines on red and green, and the exact words that changed picked out brighter. The first 12 lines are shown, and `→` or a click on `show all` opens the rest. Reads and command output stay closed until opened, unless the call failed. Code in replies has line numbers and its language on a light tint, and long blocks fold. Copying gives only the code, without numbers or marks. Tool output is kept with the session up to a size limit.
- **Borderless Composer & Status Footer**: Multi-line input box with `@file` completion, text and image paste (`Ctrl+V`), bracketed paste folding, Autonomy Slider pill (`Shift+Tab`), context usage indicator, what the conversation cost so far (a click opens the usage history), active model, and Command Palette hint (`Ctrl+K`).

---

## Interactive Workspace Modals & Slash Commands

Every management slash command opens a live, borderless two-column modal instead of dumping raw text walls. Press `Ctrl+K` (or `/menu`) to fuzzy-search all **73 declarative slash commands** or run `/help all` to list them.

### Workspace Modals

| Command | Modal | What You Can Do |
| --- | --- | --- |
| `/settings` (`/config`) | **Settings** | Fixed-height two-pane settings across Autonomy, Models, Appearance, Context, Workspace, Extensions, Automation, and System with inline sliders & toggles. **Decision Model** under Autonomy opens [the model that decides at `medium` and `high`](autonomy-and-permissions.md#system-one--jev-decision-engine-goodvibesjudgment--goodvibespolicy), with its key and fallbacks. **Background Schedules & Watchers** under Automation turns all schedules and file watchers off and on |
| `/model` (`/models`) | **Model Workspace** | Provider-first browser (`Multi-Provider Synthetic`, configured, and catalog providers), strict separated search, live `Ctrl+R` refresh, and automatic `model.default` persistence. With another agent program, the models that program lists for your account, and under **Model options…** what can be set for the one in use |
| `/providers`, `/login` | **Providers & Auth** | Subscription OAuth sign-in (`openai-codex`, `github-copilot`), the sign-ins of other agent programs (`claude-code`, `antigravity`, `codex`, ACP agents), encrypted API key entry for all 54 built-in providers, connections to your own proxies and model servers, local runtime probes, and live refresh |
| `/drivers`, `/driver` | **Agent Drivers & Harnesses** | Switch between GoodVibes Native and external CLI harnesses (`claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`) with automatic `drivers.default` persistence; install (`i`) and update (`u`) Claude Code and Antigravity; open the [accounts and settings](providers-and-models.md#accounts-and-settings-of-a-program) of a program (`a`), which are also under `/settings`; import a program's conversations (`o`) |
| `/autonomy`, `/mode` | **Autonomy Slider** | 6-stop Autonomy Slider (`off`, `low`, `medium`, `high`, `max`, `yolo`) with explicit YOLO confirmation |
| `/permissions`, `/rules`, `/exposure` | **Permissions & Safety** | Inspect/revoke durable allow/deny rules, add/remove `never-run` hard-deny patterns, and clear session taint exposure |
| `/diff`, `/changes` | **Changes & Diff Review** | Inspect working/staged/HEAD/session diffs, stage/unstage, revert hunks/files, add inline review comments, and commit. In a folder you trust (`t`) Git hooks run on your commits; the window shows which one runs and stops it (`x`). See [Git hooks](security.md#git-execution-hardening-goodvibesvcs-git) |
| `/context`, `/compact` | **Context & Compaction** | Inspect token usage breakdown, trigger compaction, or restore a saved compaction snapshot. With another agent program, `/compact` lets that program shorten its own conversation |
| `/usage` (`/cost`) | **Usage** | Cost and tokens of the past 24 hours, 7, 30 or 90 days by program, model, day, project and conversation; own prices (`p`); leave a program out (`Space`) or a model (`x`). See [Usage History](providers-and-models.md#usage-history) |
| `/mcp` | **MCP Workspace** | Browse, add (`Ctrl+N`), edit (`Ctrl+E`), remove (`Ctrl+D`), import `.mcp.json` (`Ctrl+O`), and reload (`Ctrl+R`) MCP servers; sign in to a server or give it a key when it asks for it (`Enter`), and sign out (`Ctrl+X`) |
| `/modules` | **Opt-In Modules** | Search and live-toggle all 37 opt-in modules |
| `/sessions` (`/ls`) | **Sessions** | Search by title, model, branch and what was written (each session shows how many of its messages match; `/search <words>` opens the list with these words), inspect branch/message metadata, switch sessions, create a new session (`Ctrl+N`), or import conversations of another agent program (`Ctrl+O`) |
| `/theme` (`/themes`) | **Theme Picker** | Live-preview 14 bundled themes (`goodvibes-dark`, `goodvibes-neon`, `dracula`, `nord`, `catppuccin`, `tokyo-night`, `gruvbox`, `solarized-dark`, `solarized-light`, `one-dark`, `monokai`, `rosepine`, `github-dark`, `github-light`) plus `auto` / `system` terminal palette probing |
| `/effort` | **Reasoning Effort** | Set persisted `model.reasoningEffort` (`none`, `low`, `medium`, `high`, `max`). With another agent program, the levels its model has, kept for this conversation and as the last choice for that model |
| `/setup` (`/onboarding`) | **Onboarding & Setup Wizard** | Guided first-run provider, model, and workspace setup |
| `/bookmarks` | **Bookmarks & Saved Blocks** | Browse, copy, and manage saved transcript snippets |
| `/help` (`/?`) | **Keyboard Shortcuts** | Two-column reference of all navigation, Work Tree, and slash shortcuts |
| `/memory`, `/knowledge`, `/skills`, `/hooks`, `/workflows`, `/schedules`, `/channels`, `/templates`, `/browser`, `/ssh`, `/cluster`, `/worktrees`, `/work`, `/checkpoint list` | **Resource Inspectors** | Searchable two-column live inspectors with per-item detail panes and in-place actions (`Enter`, `Ctrl+D`, `Ctrl+R`). `→` opens an item with its whole text, which scrolls. In `/memory` the text you type filters the list, and the row below it searches the memories for any of the words and for similar ones. In `/knowledge` an entry stands with its text, its other names, its links to other entries and when it was changed. In `/work`, `Enter` opens the contract. There you reword, drop and add criteria, which gives it new rounds, choose the candidates and run it, and see how far its attempts are. In `/channels`, `Enter` opens the channel, where you choose its project, add your account and send a message. In `/schedules`, `Enter` opens the schedule with its switch and the history of its runs, which says why one failed. The last row makes a new one that runs once at a date and time, every so many minutes, hours or days, or by a cron line. In `/hooks`, those that run right now stand at the top, where `Enter` stops one. On a hook, `Enter` shows when it is ended and changes that, and the last row makes a new one. In `/ssh`, `Enter` on a host opens it, where you run a command, change the host or remove it, and the row below the hosts adds one. A host that shows a key GoodVibes doesn't know yet, or another one than before, stands there with its fingerprint, and nothing runs there until you trust it. Below that stand the commands that run or have ended, each with its output as it comes, where you stop it or save all of its output. In `/worktrees`, `Ctrl+D` shows which files, commits and submodule work are only in a worktree, and a second `Ctrl+D` removes it |

The menu also opens **Purchases**, which shows [what the agent buys](autonomy-and-permissions.md#purchases) and lets you confirm, decline or cancel it.

### Additional Daily-Driver & Power Slash Commands

- **Session & Turn Control**: `/new`, `/clear`, `/switch` (`/resume`), `/rename`, `/delete`, `/fork`, `/tree`, `/undo`, `/redo`, `/retry`, `/rewind`, `/steer`, `/queue`, `/copy`, `/export`, `/search`
- **Fleet & Multi-Host**: `/fleet`, `/agent`, `/delegate`, `/hosts` (`/host` — list discovered cluster hosts or switch the active daemon host)
- **Workspace & Checkpoints**: `/checkpoint [create|list|restore <id>]`, `/rollback <checkpointId>`, `/worktrees`
- **Permissions & Secrets**: `/approve <id>`, `/deny <id>`, `/secret` (sensitive arguments are automatically redacted from command history)
- **Plugins & System**: `/panels` (`/panel` — list, render, or invoke actions on plugin UI panels), `/reload` (hot-reload plugins and refresh daemon state), `/tailscale`, `/bug`, `/status`, `/update` ([update GoodVibes](installation.md#updating); `/update check` only shows the installed and the newest version), `/quit` (`/exit`)

---

## Keyboard Shortcuts

Keybindings are rebindable via `~/.goodvibes/v4/keybindings.json` with conflict detection and leader-chord support.

### Global & Composer

| Key | Action |
| --- | --- |
| `Ctrl+K` or `Ctrl+P` | Open Command Palette |
| `Esc` or `Ctrl+C` (while a reply runs) | Stop the reply; again ends another program at once |
| `Esc` (after the reply) | Stop what another program still does in the background, or what GoodVibes works on for more than a few seconds, such as an MCP server that starts slowly. The line above the message box says what that is |
| `Esc` or `Ctrl+C` (while a command typed with `!` runs) | Stop the command. While a reply runs too, `Esc` stops the command and `Ctrl+C` the reply |
| `Shift+Tab` | Cycle Autonomy Slider / permission mode |
| `Ctrl+R` | Reverse history search |
| `Ctrl+F` | Search transcript |
| `F2` or `Ctrl+O` | Toggle Agent / Fleet cockpit pane |
| `Alt+Up` or click | Select a Work Tree row (`↑/↓` move, `Enter` or a second click opens, `←/→` fold and unfold, `n` next problem, `y` copy, `s` save, `b` bookmark, `Esc` back) |
| `Alt+E` or `Ctrl+G E` | Open composer draft in `$VISUAL` / `$EDITOR` |
| `Shift+Enter` or `Ctrl+J` | Insert newline in composer |
| `Ctrl+V`, `Ctrl+Shift+V` or `Shift+Insert` | Paste text or an image (of any size, with every program; Linux needs `wl-clipboard` or `xclip`; over SSH use your terminal's own paste, text only). With `--inline` and `--accessible`, paste with your terminal too: several lines stay one message and go out with `Enter`. With `--accessible`, `Ctrl+C` throws them away |
| `Ctrl+U` / `Ctrl+W` / `Alt+D` / `Alt+K` / `Ctrl+Y` / `Alt+Y` | Emacs Kill Ring editing (kill-to-start, kill-word, kill-line, yank, yank-pop) |
| `Shift+Arrows` | Keyboard text selection (`y` copy, `Esc` clear) |
| `?` (empty composer) | Open Keyboard Shortcuts modal |
| `y` / `a` / `w` / `A` / `n` (pending approval, empty composer) | Approve once / session / workspace / always / deny |
| A number or an answer, then `Enter` (while a question is open) | Answer it. An answer goes out as you typed it, also when it begins with `/`; `n` alone declines. `Esc` stops the reply, or `Ctrl+C` with `--inline` and `--accessible` |
| `Ctrl+S` or click (while the agent asks for a secret) | Go to the hidden field for the secret, and back to your message. With `--inline` and `--accessible`, `Enter` on an empty line does this. With `--accessible` it does so too when another program asks a question whose answer is a secret; `--inline` shows dots for that answer |
| `Ctrl+D` (empty composer) | Exit TUI |

### Leader Chords (`Ctrl+G`)

| Chord | Opens |
| --- | --- |
| `Ctrl+G M` | Model Workspace |
| `Ctrl+G D` | Changes & Diff Review |
| `Ctrl+G C` | Context Inspector |
| `Ctrl+G B` | Bookmarks & Saved Blocks |
| `Ctrl+G P` | MCP Workspace |
| `Ctrl+G S` | Onboarding & Setup Wizard |
| `Ctrl+G E` | External `$EDITOR` |

### Search-Bar Modal Shortcuts (Zero Bare-Letter Hijacks)

Every modal with a live search box routes **all printable characters directly into the search bar** and avoids terminal control-byte collisions (`Ctrl+H` = Backspace, `Ctrl+I` = Tab, `Ctrl+M` = Enter):

- **All search modals:** `Ctrl+U` clears search · `Esc` clears/steps back/closes · `↑/↓` / `PgUp/PgDn` / `Home/End` navigate · `Enter` activates
- **Model Workspace:** `Tab` / `Shift+Tab` cycle tier (`all`/`free`/`paid`/`subscription`) · `Ctrl+G` cycle grouping · `Ctrl+A` toggle ready-only · `Ctrl+R` force live refresh · `Ctrl+P` jump to Providers & Auth
- **Providers & Auth:** `Tab` cycle tabs (`all`/`subscriptions`/`ready`/`off`) · `Ctrl+O` jump to Model Workspace · `Ctrl+R` refresh · `Ctrl+X` sign out / remove key · `Ctrl+Y` copy OAuth URL or device code
- **MCP Workspace:** `Enter` sign in to the server, give it the key it needs, reconnect it, or try again to start it · `Ctrl+X` sign out · `Ctrl+Y` copy the link of a sign-in · `Ctrl+N` add · `Ctrl+E` edit, with its key or variables · `Ctrl+D`/`Del` remove, also a key or variable in the form · `Ctrl+O` import `.mcp.json` · `Ctrl+R` reload · `Ctrl+T` use new or changed tools of a server
- **Bookmarks & Resource Inspectors:** `Ctrl+D`/`Del` remove · `Ctrl+R` refresh

---

## Inline Shell Commands, `@file` Mentions & `--ssh` Isolation

- **`!<command>`** — Runs `<command>` directly, as your own shell would (on the remote host with `--ssh`), and shows its output as it comes. It runs until it ends. A line says what runs and for how long, and `Esc` stops it with everything it started (`Ctrl+C` with `--inline` and `--accessible`). Leaving GoodVibes stops it too. A message or another command that you enter meanwhile waits for it.
  - The output goes along with your next message in the same chat, also when you leave that chat or GoodVibes before you write it. The agent gets a short output whole. Of a long one it gets the beginning and the end, with how much is left out and the file that holds all of it. When several long outputs go with one message, each is shortened further, and GoodVibes says so.
  - The screen shows up to 256 KB of an output, with the beginning and the end of a longer one.
- **`!!<command>`** — The same, but the output doesn't go to the agent.
- **`@path/to/file`** — Autocompletes workspace paths on `Tab` and expands safe in-workspace file contents into the turn.
- **`--ssh <destination>` Remote-Only Isolation** — Restricts sessions to the `native` driver so all tools run remotely over SSH and disables local-only actions (`/diff`, `/checkpoint`, `/worktrees`, `/delegate`, `/mcp`, `/modules`, `/hosts`, `/reload`) that would otherwise touch the local machine. A command there runs until it is done, however long that takes. When you stop it, it ends there with everything it started, and you are told if that could not be made sure. An output that is too long to be shown is kept on that machine until you leave GoodVibes, and the agent can read all of it.
