# Terminal App (TUI) Guide

GoodVibes v4 ships a single unified terminal application (`goodvibes` and `goodvibes-agent`) backed by a 2D cell-grid ANSI compositor, borderless workspace modals, mouse and Kitty keyboard support, and a shared WebSocket daemon connection.

---

## Launching the Terminal App

```sh
goodvibes                    # Full-screen interactive TUI
goodvibes-agent              # Launch directly with the Agent/Autonomy & Fleet cockpit pane open
goodvibes --inline           # Inline scrolling REPL mode (no alternate screen)
goodvibes --accessible       # Screen-reader / accessible TTY mode
goodvibes --ssh user@host    # Remote SSH workspace session
goodvibes --standalone       # Isolated ephemeral in-process daemon (no shared state)
```

---

## Screen Layout & Chat Ergonomics

- **Header**: Single gradient status row showing version, session title, and live daemon connection state.
- **Bottom-aligned Transcript**: User prompts render in a tinted accent card; assistant replies stream live with syntax-highlighted code blocks and optional token usage (`display.showUsage`).
- **On-Demand Work Tree**: Plain chat turns keep the transcript clean with zero duplicate summary boxes. When tools execute or child subagents spawn, a multi-lane git-graph Work Tree renders foldable beads that can be focused with `Alt+Up`.
- **Borderless Composer & Status Footer**: Multi-line input box with `@file` completion, bracketed paste folding, Autonomy Slider pill (`Shift+Tab`), context usage indicator, active model, and Command Palette hint (`Ctrl+K`).

---

## Interactive Workspace Modals

Every management slash command opens a live, borderless two-column modal instead of dumping raw text walls:

| Command | Modal | What You Can Do |
| --- | --- | --- |
| `/settings` | **Settings** | Fixed-height two-pane settings across Autonomy, Models, Appearance, Context, Workspace, Extensions, Automation, and System with inline sliders & toggles |
| `/model`, `/models` | **Model Workspace** | Provider-first browser (`Multi-Provider Synthetic`, configured, and catalog providers), strict separated search, live `Ctrl+R` refresh, and automatic `model.default` persistence |
| `/providers`, `/login` | **Providers & Auth** | Subscription OAuth sign-in (`openai-codex`, `github-copilot`, `claude-code`), encrypted API key entry, local runtime probes, and live refresh |
| `/drivers`, `/driver` | **Agent Drivers & Harnesses** | Switch between GoodVibes Native and external CLI harnesses (`claude-code`, `codex`, `opencode`, `muse`, `acp`) with automatic `drivers.default` persistence |
| `/autonomy`, `/mode` | **Autonomy Slider** | 6-stop Autonomy Slider (`off`, `low`, `medium`, `high`, `max`, `yolo`) with explicit YOLO confirmation |
| `/permissions`, `/rules`, `/exposure` | **Permissions & Safety** | Inspect/revoke durable allow/deny rules, add/remove `never-run` hard-deny patterns, and clear session taint exposure |
| `/diff`, `/changes` | **Changes & Diff Review** | Inspect working/staged/HEAD/session diffs, stage/unstage, revert hunks/files, add inline review comments, and commit |
| `/context`, `/compact` | **Context & Compaction** | Inspect token usage breakdown, trigger compaction, or restore a saved compaction snapshot |
| `/mcp` | **MCP Workspace** | Browse, add (`Ctrl+N`), edit (`Ctrl+E`), remove (`Ctrl+D`), import `.mcp.json` (`Ctrl+O`), and reload (`Ctrl+R`) MCP servers |
| `/modules` | **Opt-In Modules** | Search and live-toggle all 35 opt-in modules |
| `/sessions` | **Sessions** | Search, inspect branch/message metadata, switch sessions, or create a new session (`Ctrl+N`) |
| `/theme` | **Theme Picker** | Live-preview 12+ bundled themes plus `auto` / `system` terminal palette probing |
| `/effort` | **Reasoning Effort** | Set persisted `model.reasoningEffort` (`none`, `low`, `medium`, `high`, `max`) |
| `/help` or `?` | **Keyboard Shortcuts** | Two-column reference of all navigation, Work Tree, and slash shortcuts |
| `/memory`, `/knowledge`, `/skills`, `/hooks`, `/workflows`, `/schedules`, `/channels`, `/templates`, `/browser`, `/ssh`, `/cluster`, `/worktrees`, `/work`, `/checkpoint list` | **Resource Inspectors** | Searchable two-column live inspectors with per-item detail panes and in-place actions (`Enter`, `Ctrl+D`, `Ctrl+R`) |

---

## Keyboard Shortcuts

Keybindings are rebindable via `~/.goodvibes/next/keybindings.json`.

### Global & Composer

| Key | Action |
| --- | --- |
| `Ctrl+K` or `Ctrl+P` | Open Command Palette |
| `Shift+Tab` | Cycle Autonomy Slider / permission mode |
| `Ctrl+R` | Reverse history search |
| `Ctrl+F` | Search transcript |
| `F2` or `Ctrl+O` | Toggle Agent / Fleet cockpit pane |
| `Alt+Up` | Focus Work Tree beads (`↑/↓` move, `←/→/Enter` fold, `y` copy, `s` save, `b` bookmark, `Esc` exit) |
| `Alt+E` or `Ctrl+G E` | Open composer draft in `$VISUAL` / `$EDITOR` |
| `Shift+Enter` or `Ctrl+J` | Insert newline in composer |
| `Ctrl+U` / `Ctrl+W` / `Alt+D` / `Alt+K` / `Ctrl+Y` / `Alt+Y` | Emacs Kill Ring editing (kill-to-start, kill-word, kill-line, yank, yank-pop) |
| `Shift+Arrows` | Keyboard text selection (`y` copy, `Esc` clear) |
| `?` (empty composer) | Open Keyboard Shortcuts modal |
| `y` / `a` / `w` / `n` (pending approval, empty composer) | Approve once / session / workspace / deny |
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
- **MCP Workspace:** `Ctrl+N` add · `Ctrl+E` edit · `Ctrl+D`/`Del` remove · `Ctrl+O` import `.mcp.json` · `Ctrl+R` reload
- **Bookmarks & Resource Inspectors:** `Ctrl+D`/`Del` remove · `Ctrl+R` refresh

---

## Vim Composer Shortcuts (`:q` and `:wq`)

Matching GoodVibes v3, typing bare `:q` or `:wq` in the composer executes editor-style exit handling without sending a prompt to the LLM:

- **`:q`** — Exits the terminal app cleanly.
- **`:wq`** — Checks whether the current working directory is inside a Git repository:
  - In a **non-Git directory** or a **clean Git working tree**: exits immediately.
  - In a **dirty Git repository**: stages all working-tree changes (`git.stage`), generates a scoped descriptive commit message (e.g., `Update src/app.ts`, `Add docs files`, `Rename a.ts to b.ts`), commits via `git.commit`, waits for completion, and exits. If the commit fails (for example, a pre-commit hook error), it prints `[wq] Commit failed: ...` and keeps the session open so no work is lost.

---

## Inline Shell Commands & `@file` Mentions

- **`!<command>`** — Runs `<command>` through the OS sandbox (`runContained`), displays redacted output, and attaches a bounded `<shell_context>` block to your next prompt.
- **`!!<command>`** — Runs `<command>` locally without attaching its output to the next prompt.
- **`@path/to/file`** — Autocompletes workspace paths on `Tab` and expands safe in-workspace file contents into the turn.
