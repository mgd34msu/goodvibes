# GoodVibes Desktop — Master Plan v2 (Full Parity, Craft & Live Verification)

**Status:** Active Implementation Plan
**Target Crate Workspace:** `products/desktop/` (`goodvibes-desktop`, Rust + GPUI `gpui-ce 0.3.0`)
**Daemon Target:** `goodvibes-daemon` (HTTP/JSON-RPC + SSE on local loopback or paired remote)
**Primary Driving Model:** OpenAI subscription OAuth → **Sol 6.2 (`openai:gpt-6.2-sol`)**

---

## 1. Mission & Non-Negotiable Bar

`goodvibes-desktop` must be a **complete, native, genuinely pleasant daily driver** for GoodVibes — zero dead pills, zero unclickable controls, zero read-only stubs for wired RPCs, zero click-through/bubbling glitches, and visual fidelity to GoodVibes WebUI (`docs/assets/webui-overview.png`) at both full-screen (`1410×940`) and narrow tiled (`~686px`) sizes.

Every wired daemon capability must be reachable and actionable through clean, discoverable UI, and **every single view, popover, drawer, modal, and live Sol 6.2 chat turn must be driven interactively on Hyprland Workspace 5** until a full drive cycle produces zero defects.

---

## 2. Critical Defects & Parity Gaps Found in v1 Audit

1. **Click Propagation / Event Bubbling (`cx.stop_propagation()`):**
   - Modal backdrops (`settings-scrim`, `command-palette-scrim`) wrap their dialog cards as children, and dialog cards had `.on_click(|_, _, _, _| {})` without `cx.stop_propagation()` or `on_mouse_down` blocking. Clicking inside Settings or Command Palette can bubble to the backdrop and dismiss the dialog!
   - Nested action buttons (`Rename`, `Delete`, `Steer`, `Stop`, `Approve`, `Reject`, `Copy`, `Reload`, `Run`) inside clickable list rows lacked `cx.stop_propagation()`, causing parent row selection and child actions to collide.
   - **Fix:** Separate backdrop scrims as siblings behind floating cards (just like `render_popovers`) AND call `cx.stop_propagation()` on every nested action button + card surface!

2. **Model Picker, Subscription Route & Reasoning Effort (1,800+ Models):**
   - Live daemon exposes ~1,800+ models across 13 configured providers (alphabetically starting with `aihubmix`).
   - Current Model Picker and Settings → Models (`.take(20)`) bury `openai:gpt-6.2-sol` and active providers under hundreds of `aihubmix` entries, lack reasoning effort controls (`low`/`medium`/`high`/`xhigh`/`max`), lack `models.refresh`, and lack keyboard Up/Down + Enter navigation.
   - **Fix:**
     - Rank models intelligently: (1) Current active model pinned at top, (2) Active/primary configured providers (`openai`, `anthropic`, `google`, `openrouter`, etc.) prioritized before aggregator catalogs when query is empty, (3) Substring match on `id`, `name`, `provider`, and `registry_key` (`openai:gpt-6.2-sol` / `sol` / `6.2`), (4) Provider quick-filter pills (`All`, `OpenAI`, `Anthropic`, `Google`, `Active`), (5) Up/Down arrow + Enter selection, (6) Reasoning Effort chips wired to `models.current.set { registryKey, effort }` + live subscription route badge (`subscription · healthy`), (7) Full searchable catalog + `Refresh catalog` (`models.refresh`) in Settings → Models.

3. **Chat View & Composer Depth:**
   - **Live Tool Activity Rows:** Render incoming SSE `tool.started` / `tool.completed` events live in the active turn (e.g. `Running <tool>…` → `✓ <tool>`) matching WebUI's active tool card.
   - **Copy & Retry Actions:** Add working `Copy` button on every Markdown fenced code block (`cx.write_to_clipboard`) with visual `Copied ✓` feedback, `Copy` + `Retry` (`companion.chat.messages.retry`) actions on assistant turns, and clickable `safe_terminal_link` badges.
   - **Slash Command Menu:** Typing `/` at start of composer opens an inline clickable slash command menu (`/new`, `/fleet`, `/diff`, `/terminal`, `/approvals`, `/model`, `/harness`, `/settings`, `/theme`, `/clear`, `/refresh`).
   - **Rich Text Editing (`TextBuffer`):** Add `Ctrl+A` (select-all / clear-on-type or quick copy), `Ctrl+Backspace` / `Ctrl+W` (delete previous word), `Ctrl+C` (copy focused buffer), `Ctrl+V` (sanitized paste), and Up/Down command history in Terminal + Composer.
   - **Queued Messages & Thread Search:** Show queued messages (`companion.chat.queuedMessages.list`), inline sidebar session filter/search (`companion.chat.messages.search`).
   - **Auto-scroll / Clean Scroll UX:** Keep `ScrollHandle` on chat transcript so sending a message or streaming tokens smoothly scrolls to bottom (`scroll_to_bottom()`).

4. **Interactive Feature Parity Across All 5 Destinations (Zero Read-Only Stubs):**
   - **Work (6 tabs: All, Sessions, Agents, Processes, Approvals, Checkpoints):**
     - Inline **Steer** input + **Stop** + **Interrupt** directly inside the Agents detail pane (no forced jump to right drawer).
     - `Archive finished` button (`fleet.archiveFinished`) alongside `Clean finished`.
     - Work item plan `Approve plan` (`work.plan.approve`) & `Discard plan` (`work.plan.discard`) buttons when a work item has a plan.
     - CI Watches `Run now` (`ci.watches.run`) button on Processes tab.
     - Checkpoints tab: `+ Create checkpoint` (`checkpoints.create`), `Diff` preview (`checkpoints.diff`), and two-step `Restore preview → Confirm restore` (`checkpoints.restorePreview` → `checkpoints.restore`)!
   - **Library (Memory, Knowledge, Review):**
     - Memory: Category/class selector chips (`fact`, `decision`, `constraint`, `architecture`, `pattern`, `runbook`, `risk`), search, `+ Add memory` with class, inspect detail, and `Delete` with `stop_propagation`.
     - Knowledge: Interactive search (`knowledge.search`), ask (`knowledge.ask`), and ingest URL (`knowledge.ingest.url`) right in the Knowledge tab alongside graph status & nodes.
     - Review: Actionable links directly into Diff, Work, or Approvals from review metrics.
   - **Personal (Calendar, Mail, Occasions, Check-ins):**
     - Calendar: Inline `+ Add event` form (`calendar.events.create`) + event detail pane.
     - Mail: Clicking any inbox message fetches and displays the full sanitized body (`email.inbox.read`) instead of only showing the 1-line snippet!
     - Occasions: `Acknowledge` (`occasions.acknowledge`) action button on pending occasions.
     - Check-ins: `Run check-in now` + full receipt body inspection.
   - **Places (MCP Workbench, Capabilities, Worktrees, Devices & Remote):**
     - MCP Workbench: Server inspection, `Reload` (`mcp.servers.reload`), `Repin tools` (`mcp.servers.tools.repin`), per-tool `Block` / `Unblock` (`mcp.servers.tools.block` / `mcp.servers.tools.unblock`), and drifted tool indicators.
     - Capabilities: Live search (`capabilities.find`), parameter preview, and `Run in chat` / `Run now` (`capabilities.run`).
     - Worktrees: Switch active workspace, open Diff/Terminal in worktree, and `Run setup` (`worktrees.setup.run`).
     - Devices & Remote: Pending pair `Approve` / `Reject`, paired peer inspection, and `Disconnect peer` (`remote.peers.disconnect`).

5. **Right Drawers (Fleet, Diff, Approvals, Terminal):**
   - **Diff Multibuffer:** Per-hunk `Revert hunk…` preview → confirm (`checkpoints.revertHunkPreview` → `checkpoints.revertHunk`), individual inline comment `×` delete before sending, file collapse toggle, clean scroll container.
   - **Embedded PTY Terminal:** True interactive keyboard handling (`Ctrl+C` sends `\x03`, `Ctrl+D` sends `\x04`, `Ctrl+L` clears screen, Up/Down cycles command history), live cwd badge, `Clear`, `Copy output`, and `Send to agent`.
   - **Command Palette (`Ctrl+K`):** Arrow Up/Down selection highlight + `Enter` executes highlighted command (not always index 0!).

6. **12-Topic Settings Dialog Parity:**
   - Topic search/filter input at top of left Settings rail.
   - Every single one of the 12 topics renders real live daemon data and interactive actions:
     - `Models`: Searchable catalog (1,800+ models), active model + subscription route + effort selector, `Refresh catalog` (`models.refresh`).
     - `Daemon & Runtime`: Live `runtime.metrics.get` telemetry, uptime, active sessions, SSE lane status, `Keep Awake` toggle (`power.keepAwake.set`), and `Refresh all`.
     - `Config Editor`: Quick preset chips (`agents.harness`, `model`, `permissions.mode`, `power.keepAwake`) + `Read` / `Write` (`config.get` / `config.set`) with instant feedback.

---

## 3. Protocol Contract Additions (`DESKTOP_CONTRACT_METHODS`)

All new RPCs are added to `DESKTOP_CONTRACT_METHODS` in `products/desktop/crates/gv-protocol/src/lib.rs` and verified automatically against `packages/engine/contracts/artifacts/operator-openapi.json` by `contract_conformance.rs`:

- `models.refresh`
- `companion.chat.messages.retry`
- `companion.chat.messages.search`
- `companion.chat.queuedMessages.list`
- `checkpoints.create`
- `checkpoints.diff`
- `checkpoints.restorePreview`
- `checkpoints.restore`
- `checkpoints.revertHunkPreview`
- `checkpoints.revertHunk`
- `fleet.archiveFinished`
- `ci.watches.run`
- `work.plan.approve`
- `work.plan.discard`
- `knowledge.search`
- `knowledge.ask`
- `knowledge.ingest.url`
- `email.inbox.read`
- `calendar.events.create`
- `occasions.acknowledge`
- `mcp.servers.tools.repin`
- `mcp.servers.tools.block`
- `mcp.servers.tools.unblock`
- `worktrees.setup.run`
- `remote.peers.disconnect`
- `runtime.metrics.get`
- `capabilities.run`

*(Total verified daemon RPCs: **93**.)*

---

## 4. Workspace 5 Live Driving & Burn-Down Protocol

After implementing Master Plan v2 and running a parallel Rust bug-bounty audit + burn-down:

1. **Workspace Isolation:** Switch Hyprland to **Workspace 5** (`desktop_switch_workspace(5)`), launch `goodvibes-desktop` full-screen on Workspace 5 (never disturbing Workspace 1).
2. **Model Verification:** Open the Model Picker, search `sol`, confirm **OpenAI subscription (`openai:gpt-6.2-sol`)** and reasoning effort chips work and select `openai:gpt-6.2-sol`.
3. **Full Surface Interactive Drive Checklist:**
   - [ ] Sidebar collapse/expand rail, `+ New chat`, session select, inline Rename, Delete, session search
   - [ ] Header: Project/Worktree picker, Permission mode picker, Attention badge, Fleet/Diff/Terminal drawer toggles, Search (`Ctrl+K`), Refresh
   - [ ] Live **Sol 6.2** Chat Turn: send a real prompt asking for a short Rust snippet + explanation → observe live streaming + Stop button → verify rendered Markdown + syntax-highlighted code block + `Copy` button + `Retry` button
   - [ ] Harness & Fleet Popover: inspect active harness, `agents.harness` worker override chips, click outside to dismiss
   - [ ] Composer `+` menu & Slash Command menu (`/`)
   - [ ] Right Drawers: Fleet tree + Steer; Diff multibuffer + line comment + delete/send + Hunk revert preview + Rewind preview/cancel; Approvals drawer; Embedded PTY Terminal (`echo gv-ok && pwd` + Up history + Clear + Send to agent)
   - [ ] Work: all 6 tabs (`All`, `Sessions`, `Agents`, `Processes`, `Approvals`, `Checkpoints`), select items, inline detail actions, Create checkpoint / Diff preview
   - [ ] Library: Memory search + `+ Add memory` + inspect + Delete; Knowledge search; Review metrics
   - [ ] Personal: Calendar + event detail; Mail + full message body read; Occasions; Check-ins
   - [ ] Places: MCP Workbench server tools + Reload; Capabilities search; Worktrees; Devices & Remote
   - [ ] `Ctrl+K` Command Palette: filter + Down arrow + Enter
   - [ ] Operator Account Menu + all 12 Settings Topics + Theme cycle (`Dark → Light → Neon → Dark`) + Models search (`sol`) + Live Config Editor (`Read agents.harness`) + `Keep Awake` toggle
4. **Batch-Fix Loop:** Record **every** visual, alignment, click, scroll, focus, or RPC defect observed across the entire drive into one numbered defect list; fix **all** items in a single batch; run tests/clippy/build; re-drive Workspace 5 from scratch; repeat until a full drive cycle has **0 defects**.
5. **Final Gates:**
   - `cargo test --manifest-path products/desktop/Cargo.toml`
   - `cargo clippy --manifest-path products/desktop/Cargo.toml --all-targets -- -D warnings`
   - `cargo build --manifest-path products/desktop/Cargo.toml --release --bin goodvibes-desktop`
   - `bun run validate --job gates`
   - Return Hyprland cleanly to Workspace 1.
