# GoodVibes Desktop (Rust) — Architecture, Design System & Product Proposal

**Status:** Proposal / Engineering RFC  
**Target Product Path:** `products/desktop/` (Cargo workspace integrated into `goodvibes-jev`)  
**Visual Baseline:** 1:1 design-language parity with `products/webui/` (`v3.10.x`)  
**Competitive Targets:** OpenAI **Codex Desktop**, Anthropic **Claude Desktop + Cowork**, Ping Labs **T3 Code**

---

## 1. Executive Thesis & Competitive Positioning

Every leading AI desktop client today (**Codex Desktop**, **Claude Desktop**, **T3 Code**, and **Hermes Desktop**) ships an **Electron + Chromium + Node** shell consuming 450–950 MB of idle RAM, taking 1.5–4 s to cold-start, and inheriting a massive browser/IPC security surface (preload bridges, `<webview>` tags, renderer-resident plugins, GPU `--no-sandbox` fallbacks). Meanwhile, each competitor only owns one slice of the operator workflow:

| Capability | Codex Desktop | Claude Desktop + Cowork | T3 Code | **GoodVibes Desktop (Rust)** |
|---|---|---|---|---|
| **UI Runtime & Footprint** | Electron (~500–800 MB RAM) | Electron (~450–750 MB RAM) | Electron + Node (~400–650 MB RAM) | **Pure Rust + GPUI** (Metal / Vulkan / DX12; **<60 MB idle RSS, <150 ms cold start, 120 FPS**) |
| **Agent Engine & BYOS Subscriptions** | OpenAI Codex only | Anthropic Claude only | Thin wrapper only (no native engine) | **Native GoodVibes Engine + Zero-Setup BYOS Harnesses** (bundled `@anthropic-ai/claude-agent-sdk` for Claude Code, `codex app-server`, Antigravity `agy acp`, OpenCode, ACP) with **mid-thread harness handoff** |
| **Agent Fleets & Parallel Fan-Out** | Manual parallel worktrees | Single interactive sessions | Human-managed flat worktree threads (no orchestrator) | **Autonomous Contract/Fleet Engine + Multi-Harness Fan-Out** (`agents.harness` fans out parallel worktree units directly onto Claude Code, Codex, Antigravity, OpenCode, ACP, or Native; live Fleet Process Tree + observed external tmux agents + `fleet.steer`/`stop`/`clean`) |
| **Multi-Project & Git Worktrees** | First-class worktrees + Handoff | Folder-scoped permissions (no git worktree UI) | Worktrees + Commit/Push/PR | **First-class Worktrees + Handoff + Diff Multibuffer + Inline Hunk Comments + Commit/PR** |
| **Diff Review & Rewind** | Real-time diff + inline comments | Artifacts / file preview | Inline diff + checkpoints + PR button | **Tree-sitter Diff Multibuffer + Inline Review Comments + Hunk Revert + Per-Turn Checkpoints (`UnifiedRewindService`) + `CompactionRestoreCard`** |
| **Embedded Terminal** | Integrated xterm.js | None | Integrated xterm.js | **GPU-native `alacritty_terminal` + `portable-pty` per worktree** (zero DOM jank, 1-click "Send error to agent") |
| **Default Execution Containment** | Cloud sandbox or local prompt | VM/cloud Cowork or local folder | Unsandboxed host CLIs | **Daemon-enforced `bwrap`/Seatbelt + Egress Proxy + `ApprovalBroker` + `never-run` (all modes)** |
| **MCP Ecosystem & Safety** | Shared MCP config | `.mcpb` 1-click Desktop Extensions | Delegated to child CLIs | **Full RFC 9728/8414/9207/8707/CIMD OAuth Workbench + SHA-256 Rug-Pull Diff Viewer + `.mcpb` import + Sandboxed stdio** |
| **Personal Ops & Knowledge** | Coding only | Cowork docs/files | Coding only | **Unified Coding + Personal Agent** (`Work`, `Library` KG/Memory, `Personal` Calendar/Mail/Occasions, `Places`, 17 Channels) |
| **Remote, Cluster & Mobile** | Codex Cloud | Claude web/mobile sync | Web/Mobile over Tailscale/T3 Connect | **Direct LAN/Tailscale ↔ E2EE Relay failover + WebAuthn Step-Up + LAN Cluster + SSH/Tailscale Node Switcher + `PhoneNode`** |
| **Windows Story** | Native Electron | Native Electron | Native Electron | **Native Windows `.exe`/MSIX Rust client** connecting seamlessly to local **WSL2 `goodvibes-daemon`** or any remote/LAN daemon |
| **Judgment & Governance** | None | None | None | **First-class `@goodvibes/judgment` telemetry, decision audit trail, cost caps, OTLP traces** |

**Core Product Pitch:** *One calm, sub-60 MB, 120 FPS native Rust command center that combines Codex Desktop's worktree/diff rigor, Claude Desktop's Cowork/MCP ergonomics, and T3 Code's multi-harness BYOS orchestration — plus GoodVibes's autonomous multi-agent Fleet/Contract engine capable of fanning out parallel worktree workers directly across your Claude Code, Codex, Antigravity, OpenCode, ACP, and native API/local subscriptions.*

---

## 2. Rust UI Framework Architecture Decision Record (ADR-001)

### Candidate Evaluation

| Framework | Rendering | Cold Start / Idle RSS | Text & Code Quality | Embedded PTY & Diff Multibuffer | Linux (Wayland/Hyprland) / macOS / Windows | WebUI Design Fidelity | Verdict |
|---|---|---|---|---|---|---|---|
| **GPUI** (Zed Industries, Apache-2.0) | Custom GPU (Metal / Blade-Vulkan / DirectX 12) | **~80–150 ms / ~45–65 MB** | **Best-in-class** (CoreText / DirectWrite / Fontconfig subpixel shaping, ligatures, Geist Mono perfection) | **Proven in production** (Zed runs `alacritty_terminal` + 100k-line multibuffers at 120 FPS in GPUI) | Tier-1 macOS & Linux Wayland/X11; active Windows DX12 | **100%** (Flexbox/Tailwind-like layout engine, custom shaders, native blur, exact radii/shadows) | **RECOMMENDED** |
| **Iced** (0.13+, MIT) | `wgpu` / tiny-skia | ~120 ms / ~50 MB | Good (`cosmic-text`), weaker rich selection/IME | Must build virtualized diff & PTY grid from scratch | Strong Linux/macOS/Windows | High, but blur/glass/floating popovers & keyboard focus trapping are immature | Runner-up |
| **Slint** (GPLv3 / Commercial) | FemtoVG / Skia / WGPU | ~80 ms / ~35 MB | Good | Poor fit for dynamic code editors, multibuffer diffs, and custom PTY grids | Strong | Medium (`.slint` DSL diverges from dynamic data-driven UI) | Rejected (licensing + editor limits) |
| **Tauri v2 / WebView** | System WebKit / WebView2 | ~300 ms / ~180–350 MB | Browser engine | Still DOM-bound (`xterm.js`), WebKitGTK quirks on Linux/Wayland | Fragmented WebKitGTK vs WebView2 vs WKWebView rendering | 100% (reuses WebUI directly) | **Rejected** (not a true Rust-rendered client; keeps browser memory/DOM/WebKitGTK pain) |
| **egui** (MIT/Apache-2.0) | Immediate-mode OpenGL/wgpu | ~60 ms / ~35 MB | Weak typography & layout aesthetics | Easy widgets, looks like a game debug tool | Strong | Poor — cannot achieve calm WebUI glass/typography craft | Rejected |

### Decision: **Pure Rust + GPUI (`gpui` + `gpui-component` primitives)**
1. **Why GPUI wins for GoodVibes:**
   - **Layout grammar maps cleanly from `products/webui`'s CSS flexbox/grid tokens:** GPUI's declarative builder (`div().flex().w(px(260.)).bg(theme.sidebar).border_r_1().border_color(theme.line)`) translates `tokens.css` and `materials.css` 1:1 without an intermediate DOM or JS garbage collector.
   - **Real native code/diff/terminal performance:** GoodVibes Desktop's killer surfaces — a multi-file Tree-sitter `DiffMultibuffer`, streaming 120 FPS Markdown/code replies, a live Fleet Process Tree, and an embedded `alacritty_terminal` PTY — are literally what GPUI was built for in Zed.
   - **Zero Chromium, zero Node, zero renderer IPC attack surface:** Eliminates the entire class of Electron security bugs (missing CSP, `<webview>` escapes, preload exposure, sticky `--no-sandbox`).
2. **Architectural Decoupling (Insurance Against GPUI Churn):**
   - Strictly separate **headless Rust crates** (`gv-protocol`, `gv-client`, `gv-auth`, `gv-state`, `gv-diff`, `gv-pty`, `gv-theme`) from the GPUI presentation layer (`gv-ui`, `gv-app`).
   - All transport, SSE/WS/E2EE relay, state reducers, optimistic mutations, draft preservation, and daemon supervision live in pure Tokio Rust crates with zero GPUI dependency and 100% headless unit/integration tests.
3. **Candid GPUI Risk Mitigation:**
   - *Pin exact GPUI commit/release* in `Cargo.lock` and wrap GPUI widget primitives behind internal `gv-ui::primitives` (`Button`, `Chip`, `GlassPopover`, `Drawer`, `Modal`, `SplitPane`, `VirtualList`) so upstream GPUI API shifts only touch one crate.
   - *Accessibility & IME:* Use GPUI's AccessKit / native IME hooks and verify Wayland (Hyprland/Sway/GNOME), macOS, and Windows IME composition + screen-reader semantics in Phase 1.
   - *No Electron-style JS plugins in the desktop renderer:* All GoodVibes plugins stay in `goodvibes-daemon` (QuickJS-WASM `limited` sandbox + Ed25519 signing), rendering declaratively via the existing `PluginUIHost` / panel contract over RPC.

---

## 3. Exact Visual Design System Parity (`products/webui` → `gv-theme`)

GoodVibes Desktop MUST look unmistakably like the native sibling of `products/webui` — **calm, quiet, crisp, zero visual noise, status in form not paint**. Every token below is taken directly from `products/webui/src/styles/{tokens,fonts,materials,density}.css` and `src/styles/generated/presentation-tokens.css`.

### 3.1 The Two-Material Rule (Native OS Compositor Mapping)
1. **Page Material (Flat, Zero Shadow):** `--canvas` and `--sidebar` surfaces are completely flat, hairline-separated by `1px solid var(--line)`. Never drop shadows on page panes.
2. **Glass Material (`.glass` — Floating Surfaces Only):** Menus, popovers, `ModelPicker`, `HarnessPicker`, `SlashMenu`, `CommandPalette`, `SettingsDialog`, `PeekPanel`, `AccountMenu`, toasts, and rail hover-peek use translucent frosted glass + `1px solid var(--line-strong)` + elevation shadow:
   - **macOS:** `NSVisualEffectView` (`HUDWindow` / `Popover` material) tinted with `--glass`.
   - **Windows 11:** DWM Acrylic / Backdrop blur tinted with `--glass` (clean fallback to `--glass-solid` on Windows 10 / reduced transparency).
   - **Linux (Wayland/Hyprland/KDE/GNOME):** Transparent surface + compositor blur hint where supported (`--glass`), cleanly falling back to `--glass-solid` with `1px solid var(--line-strong)` when compositor blur is absent.
3. **Scrim Material (`.scrim` — Modals Only, Never Menus):** `rgba(6, 7, 10, 0.55)` (dark) / `rgba(20, 20, 28, 0.25)` (light) dimming behind `CommandPalette`, `SettingsDialog`, `StepUpHost`, and confirmation dialogs.

### 3.2 Exact Color Palettes (`gv_theme::ThemeMode`: `Dark` default, `Light`, `Auto`, `Neon` opt-in)

```rust
pub struct ThemeTokens {
    // Surfaces & Materials
    pub canvas: Hsla,        // Dark #15161b | Light #f7f7f8 | Neon #08080f
    pub sidebar: Hsla,       // Dark #111216 | Light #efeff2 | Neon rgba(8,8,15,0.86)
    pub surface: Hsla,       // Dark #1c1d23 | Light #ffffff | Neon rgba(8,8,15,0.86)
    pub surface_2: Hsla,     // Dark #24252d | Light #f0f0f3 | Neon rgba(0,255,255,0.10)
    pub glass: Hsla,         // Dark rgba(30,31,38,0.78) | Light rgba(255,255,255,0.80) | Neon rgba(12,10,28,0.94)
    pub glass_solid: Hsla,   // Dark #1c1d23 | Light #ffffff | Neon #0c0a1c
    pub scrim: Hsla,         // Dark rgba(6,7,10,0.55) | Light rgba(20,20,28,0.25) | Neon rgba(4,2,12,0.60)
    pub code: Hsla,          // Dark #101115 | Light #f3f3f6 | Neon rgba(0,0,0,0.34)

    // Borders
    pub line: Hsla,          // Dark rgba(255,255,255,0.07) | Light rgba(0,0,0,0.07) | Neon rgba(0,255,255,0.18)
    pub line_strong: Hsla,   // Dark rgba(255,255,255,0.12) | Light rgba(0,0,0,0.12) | Neon rgba(0,255,255,0.38)

    // Text (all >= 4.5:1 contrast)
    pub text: Hsla,          // Dark #ececf1 | Light #1c1d22 | Neon #f8fbff
    pub text_2: Hsla,        // Dark #c3c4cc | Light #45464f | Neon #a7b7d8
    pub text_3: Hsla,        // Dark #9a9ba3 | Light #65656e | Neon #7583a4

    // Brand & Interactive
    pub primary_bg: Hsla,    // Dark #ececf1 | Light #1c1d22 | Neon #00dede
    pub primary_fg: Hsla,    // Dark #15161b | Light #ffffff | Neon #090717
    pub accent: Hsla,        // Dark #5ee0e6 | Light #00717a | Neon #00dede
    pub accent_2: Hsla,      // Dark #d18cf5 | Light #9a32c4 | Neon #ff00ff
    pub accent_soft: Hsla,   // Dark rgba(94,224,230,0.12) | Light rgba(0,122,131,0.10) | Neon rgba(0,255,255,0.10)
    pub on_accent: Hsla,     // Dark #15161b | Light #ffffff | Neon #090717
    pub spark_from: Hsla,    // #5ee0e6 (Neon: #00ffff)
    pub spark_to: Hsla,      // #d18cf5 (Neon: #ff00ff)

    // Semantic Status ("Status in form, not paint": chips, 7px dots, icon tints only)
    pub ok: Hsla,            // Dark #7ddcae | Light #1f7444 | Neon #38ff8b
    pub ok_soft: Hsla,       // Dark rgba(125,220,174,0.12) | Light rgba(34,129,76,0.10)
    pub warn: Hsla,          // Dark #f0b660 | Light #8c5b00 | Neon #ffcc66
    pub warn_soft: Hsla,     // Dark rgba(240,182,96,0.12) | Light rgba(154,100,0,0.10)
    pub bad: Hsla,           // Dark #f2767e | Light #be3039 | Neon #ff6ac8
    pub bad_soft: Hsla,      // Dark rgba(242,118,126,0.12) | Light rgba(200,50,60,0.10)
    pub info: Hsla,          // Dark #7aa7f5 | Light #2e61c6 | Neon #8da2ff
    pub info_soft: Hsla,     // Dark rgba(122,167,245,0.12) | Light rgba(46,98,200,0.10)
}
```

### 3.3 Brand Mark, Typography, Glyphs, Spacing & Motion
- **Brand Mark (`Spark`):** Embedded vector path `M12 1.5l2.6 7.9 7.9 2.6-7.9 2.6L12 22.5l-2.6-7.9L1.5 12l7.9-2.6z` (`viewBox 0 0 24 24`) filled with a 135° linear gradient (`spark_from` → `spark_to`). Rendered at `18px` in the sidebar header and `24px` as the leading mark beside unboxed assistant prose.
- **Bundled Fonts (Zero System Drift, Zero Network):** Embed `GeistSans-{Regular,Medium,SemiBold}.woff2/ttf` and `GeistMono-{Regular,Medium,SemiBold}.woff2/ttf` via `rust-embed` (weights **400, 500, 600 strictly — NEVER 700**). Enable OpenType `tnum` (tabular numerals) on all timestamps, token counts, costs, latencies, and line numbers.
- **Type Scale:** `xs 12.5px`, `meta 13px` (20px lh), `sm 13.5px`, `base 14.5px` (22px lh), `md 16px` (prose 28px lh / user bubble 26px lh), `lg 17px`, `xl 22px`, `2xl 26px`, `3xl 32px` (new-chat greeting).
- **Spacing, Density & Radii:** Strict `4px` grid (`4, 8, 12, 16, 20, 24, 32, 40, 48px`). Supports `Density::Comfortable` (default) and `Density::Compact` (matching `density.css`: nav item `32px → 28px`, list row `56px → 40px`, prose lh `28px → 24px`). Radii: `xs 6`, `item 7`, `sm 8`, `md 12`, `lg 16`, `xl 18` (composer), `sheet 20`, `full 999`.
- **16 Shared Presentation Glyphs (Generated from `packages/engine/platform/src/platform/presentation`):**
  `✓` success · `✕` failure · `•` pending · `●` active · `◌` idle · `○` info · `⚠` warn · `⊘` blocked · `◇` skipped · `◈` review · `↻` retry · `⇢` handoff · `↗` reference · `◐` partial · `◆` dualPane · `★` star.
- **Keyboard Focus & Selection Convention:** Focus ring `2px` `--accent`; every keyboard-active row in popovers, command palette, model picker, slash menu, and list views uses an `inset 2px 0 0 var(--accent)` left bar (never loud solid fill boxes).
- **Motion:** `120ms` fast / `140ms` menu / `180ms` base / `200ms` rail / `240ms` slow, eased by `cubic-bezier(0.2, 0.8, 0.2, 1)`; respects OS reduced-motion preference (`0ms` everywhere).
- **Syntax Highlighting (Tree-sitter, calm token-only):** Keywords/tags `--accent-2`, types/titles/attrs `--accent`, strings/additions `--ok`, numbers/vars `--warn`, comments `--text-3` italic, deletions/regex `--bad`. Never full-line neon highlight bars.

---

## 4. Window Chrome, Shell Layout & Complete Screen-by-Screen UX

### 4.1 Native Desktop Shell Geometry (Exact WebUI Parity + Native Split Panes)

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ [● ● ●]  ✦ GoodVibes  [Pin] [◧] │  Refactor auth middleware  ·  In goodvibes-jev ▾  [worktree: auth-fix ▾]   │ [Asking you] [Fleet •4] [Diff +4/-1] [Term] [⌘K] │
├─────────────────────────┼───────────────────────────────────────────────────────────┼──────────────────────────────────────────────────────────────┤
│ [ + New chat          ] │                                                           │  FLEET / CHANGES (toggle)   [Steer] [Stop] [Clean]           │
│ [ ⌕ Search        ⌘K  ] │               (Centered 720px reading column)             │ ──────────────────────────────────────────────────────────── │
│ [ ⊞ Work & Fleet  •4  ] │                                                           │  ▾ Contract · Refactor auth middleware     (claude-code · 4) │
│ [ 📚 Library          ] │                             ┌───────────────────────────┐ │    ▾ g1 · Parallel implementation units                      │
│ [ 📅 Personal         ] │                             │ Tighten RFC 9207 iss      │ │      ● u1 · oauth-discovery.ts      claude-code  +42 -8    │
│ [ 🧭 Places           ] │                             │ checks on MCP OAuth flow  │ │      ● u2 · callback-verifier.ts    claude-code  +19 -4    │
│                         │                             └───────────────────────────┘ │      ● u3 · integration tests       antigravity  +88 -0    │
│ ── PROJECTS & WORKTREES │                                                           │    ○ g2 · Integration & verification (queued)                │
│ ▾ goodvibes-jev         │  ✦  ▸ Read 3 files, edited 1 · 2.4 s                      │  ▸ Observed tmux · claude (~/Projects/spacegame)             │
│   ● main · RFC 9207     │                                                           │                                                              │
│   ● wt/auth-fix  (run)  │     Updated `exchangeMcpOAuthCode` to fail closed when    │ ──────────────────────────────────────────────────────────── │
│   ○ wt/codex-ui         │     `authorization_response_iss_parameter_supported` is   │  TERMINAL (wt/auth-fix)   [+ New] [✕]                        │
│ ▸ dotfiles              │     advertised and `iss` is omitted...                    │  $ bun run test:one test/mcp-oauth-rfc.test.ts               │
│                         │                                                           │  ✓ 14 passed (0.82s)                                         │
│ ── RECENT CHATS         │  ┌─ ⚠ Approval needed · run shell command ─────────────┐  │  [Send output to agent]                                      │
│   Triage inbox          │  │ bun run test:one test/mcp-oauth-rfc.test.ts         │  │                                                              │
│   Release v3.10.1       │  │ [Yes once (y)] [Always (a)] [No (n)]                │  │                                                              │
│                         │  └─────────────────────────────────────────────────────┘  │                                                              │
│ ─────────────────────── │  ┌─────────────────────────────────────────────────────┐  │                                                              │
│ [●] Mike · Local 2ms  ▴ │  │ Ask anything, @file, /command...                    │  │                                                              │
│                         │  │ [+] [Claude Code ▾] [Fleet: Claude Code ▾] [🎤] [↑] │  │                                                              │
└─────────────────────────┴───────────────────────────────────────────────────────────┴──────────────────────────────────────────────────────────────┘
```

- **Exact Sidebar Auto-Collapse Rule (Ported from `ShellContext.tsx`):**
  - Default sidebar width: `260px` (drag-resizable `220px–360px`).
  - Whenever ANY right-side panel `≥ 400px` opens (Fleet Process Tree, Diff/Changes drawer, Artifacts `PeekPanel` `440px`, Terminal side-split, or ListDetail view), the sidebar **automatically folds to the `56px` icon rail** unless pinned AND window width ≥ `sidebarWidth + 880px`.
  - Hovering the `56px` rail for `300ms` (or pressing `Ctrl/Cmd+B`) floats the full `260px` sidebar over content using `.glass` — zero content reflow.
- **Native Titlebar Integration:**
  - `48px` unified titlebar (`--header-h`) with custom drag region, macOS native traffic lights inset cleanly into the sidebar brand row, Windows DWM snap-layout support + native caption buttons, Linux Wayland/Hyprland CSD/SSD toggle (respects tiling WMs automatically when `HYPRLAND_INSTANCE_SIGNATURE` or `SWAYSOCK` is detected — hides redundant min/max/close buttons in tiling compositors!).
- **Multi-Window & Popout Support:**
  - Tear off any thread, Fleet Process Tree, worktree diff review, embedded terminal, or Live Work board into a secondary native GPUI window sharing the exact same single `gv-client` daemon connection and reactive `gv-state` store (zero duplicate SSE connections!).

### 4.2 Signature Workflows That Beat Codex Desktop, Claude Desktop & T3 Code

#### Workflow A: Project & Isolated Git Worktree Command Center (Beats Codex Desktop & T3 Code)
- **Project-Grouped Threads:** Unlike a flat chat list, the sidebar supports **Projects & Worktrees** (from `workspaces.projects.list` + `worktrees.snapshot`) right above *Recent chats*, tagging every daemon request with `x-goodvibes-project: encodeURIComponent(path)`.
- **1-Click Isolated Worktree per Thread:** Starting a coding thread offers `Current checkout` vs `New isolated worktree` (e.g. `wt/<slug>`). Each worktree thread displays live status (`● running`, `⚠ waiting for you`, `✓ +42/-8`, `◌ idle`) and can run in parallel without touching the user's active working tree.
- **Bidirectional Worktree Handoff:** One-click **"Hand off to main checkout"** (cherry-pick/merge preview via `checkpoints`/git RPC with conflict preflight before applying) or **"Move to isolated worktree"** when a quick chat turns into a multi-file refactor.
- **Local ↔ Remote / SSH / Cluster Handoff:** Switch the thread's execution host from `Local daemon` to any discovered SSH host, Tailscale peer, or LAN cluster node (powered by `discoverRemoteNodes()`), keeping all approvals, credentials, and Jev judgment local.

#### Workflow B: Interactive Diff Multibuffer, Inline Review Comments & Reversible Rewind (Beats Codex Desktop & T3 Code)
- **Tree-sitter `DiffMultibuffer`:** Virtualized multi-file diff pane (right drawer `≥440px` or full-width Review tab) styled directly from `diff-multibuffer.css` (`--code` fill, hairline hunk dividers, `--ok` additions, `--bad` deletions, unified or side-by-side split mode).
- **Inline Line/Hunk Review Comments:** Click any line or hunk gutter to open an inline `--surface` comment box (just like GitHub PR review). Users can batch multiple inline comments across files and hit **"Send 4 comments to agent"** — submitting a structured, file:line-anchored steering turn directly into the active session.
- **Hunk-Level Approve / Revert + Best-of-N Comparison:** Directly wired to `checkpoints.revertHunkPreview` → `checkpoints.revertHunk` (preview-then-confirm, never silent destructive revert) and `AttemptComparison` for multi-candidate runs, plus 1-click **Stage → Commit → Push → Create PR** (gated by `ApprovalBroker`).
- **Visual Rewind Timeline & Inline `CompactionRestoreCard`:** Interactive turn scrubber backed by `UnifiedRewindService` (`conversation` / `files` / `both` with atomic rollback guarantee) and native inline `CompactionRestoreCard` (`session.compactions.restore`) so users can visually inspect and restore pre-compaction context in one click.

#### Workflow C: GPU-Native Embedded Terminal (`alacritty_terminal` + `portable-pty`)
- Zero `xterm.js` DOM overhead: embeds `alacritty_terminal`'s battle-tested VT emulator rendered directly on the GPUI canvas using `Geist Mono` + GoodVibes's `--code` palette.
- Bound per-project / per-worktree (bottom collapsible drawer or right split), supporting tabs, split panes, native copy/paste, validated OSC 8 clickable file:line links (`safeTerminalLink` rules — zero injection!), exit-code status badges, and a **"Send selection / failing command to agent"** button that attaches exact command + exit code + bounded output to the composer.
- Can also attach to remote `--ssh` PTY sessions (`sshClient.openPty`) seamlessly.

#### Workflow D: Unified BYOS Harnesses, Mid-Thread Handoff & Personal Ops (Beats Claude Desktop & T3 Code)
- **Composer Toolbar (1:1 WebUI order):** `[+] Attach` · **`HarnessPicker`** (`Native` | `Claude Code` | `Codex` | `Antigravity` | `OpenCode` | `ACP` via `harnesses.list`/`harnesses.select`) · **`ModelPicker`** (3-step glass popover: Provider → Model → Reasoning Effort) · `MicButton` (native `cpal` audio capture → daemon STT / spoken turn) · `Send now` (interrupt/steer via `Ctrl/Cmd+Enter` or 550ms press-and-hold) · Round `32px` Send/Queue button.
- **Zero-Setup Subscription Harnesses:** `@anthropic-ai/claude-agent-sdk` is bundled directly in `@goodvibes/engine`, `codex app-server`, Antigravity `agy acp`, `opencode serve`/`opencode acp`, and generic ACP CLIs (`cursor-agent`, `kiro-cli`, `pi-acp`, `claude-code-acp`) are discovered automatically across `PATH` and standard install dirs including `~/.local/share/mise/shims`, `~/.asdf/shims`, and `~/.volta/bin`. Every CLI owns its own native login/subscription — zero credential scraping or proxy MITM.
- **Seamless Mid-Thread Harness Handoff:** Switching a thread from GoodVibes Native → Claude Code → Antigravity → Codex → OpenCode automatically hands off bounded prior conversation context (`formatHarnessHandoffPrompt`) into the newly started harness session so work continues without repeating context.
- **Zero-Command Friction:** Every action is exposed through clean visual menus & `Ctrl/Cmd+K` Command Palette (`640px` glass modal with local instant search + on-demand `capabilities.find` form generation) — never forcing users to memorize slash commands.
- **Unified Approvals (`AskCard`) & Work Board:** Inline `AskCard` inside chat AND centralized urgency-sorted **Work** board (*Waiting for you* → *Running now* → *Scheduled* → *Finished*), with keyboard shortcuts (`y`/`a`/`n`/`1..8`), purchase countdown timers, cannot-undo safety borders (`--bad`), hunk checkboxes, and persistent `OwnerApprovalNotices` for `202 OWNER_APPROVAL_PENDING`.
- **Full Personal Ops & Knowledge Surface:** First-class `Library` (`Memory`, `Knowledge` graph explorer, `Review`), `Personal` (`Calendar`, `Mail`, `Occasions`), and `Places` (14 declarative terminal-shell function groups) — matching Claude Cowork for non-coding knowledge work while staying local-first and private.

#### Workflow E: Autonomous Fleet Cockpit, Process Tree & Multi-Harness Fan-Out (Unique to GoodVibes)
Where T3 Code only supervises flat human-driven threads, GoodVibes Desktop surfaces the full daemon **`ProcessRegistry`** as a live, interactive **Fleet Cockpit** (full tab in *Work & Fleet* OR collapsible right drawer):
- **Hierarchical Process Tree (`fleet.snapshot`):** Renders live **Contracts → Dependency Groups → Parallel Units → Child Agents**, alongside **standalone Hosted CLI Sessions** (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`) and **Observed External Agents** (e.g., `claude` / `codex` / `agy` running in external `tmux` panes).
- **Full Subscription Fan-Out on Any Harness (`agents.harness`):**
  - Operators can set `agents.harness` to `'inherit'` (follows `provider.harness`), `'native'`, `'claude-code'`, `'codex'`, `'antigravity'`, `'opencode'`, or `'acp'` — or override per-worker from host compositions.
  - Fanning out a contract spawns parallel workers in **isolated git worktrees**, each driving the user's real unmodified CLI binary (`claude`, `codex`, `agy`, `opencode`, `cursor-agent`) directly on their subscription while streaming live tool activity, file read/change counters, usage, and transcript snapshots into GoodVibes's Fleet tree, contract verification nudge loop, and Jev approval gate.
  - Read-only contract planners and researchers run with strict read-only tool enforcement (`plan` posture + command/file-change denial) even when backed by a hosted CLI harness.
- **Direct Live Fleet Control:** Click any node in the Process Tree to inspect its live transcript + worktree diff, **Steer** (`fleet.steer`), **Interrupt / Stop** (`fleet.stop`), **Judge Best-of-N Attempts** (`fleet.attempts.judge`), or **Clean finished rows** (`fleet.clean`) — with zero child-agent notification spam (only top-level user-facing completions and approvals notify).

#### Workflow F: One-Click MCP Workbench, RFC-Compliant OAuth & `.mcpb` Import (Beats Claude Desktop)
- Visual MCP manager (accessible from `Settings → Tools & Agents` or `Ctrl/Cmd+K → MCP`) wired directly to daemon MCP admin routes:
  - Live server health, transport badge (`stdio [bwrap]`, `Streamable HTTP`, `HTTP+SSE`), negotiated protocol revision (`2026-07-28`..`2024-11-05`), trust posture (`constrained` / `ask-on-risk` / `blocked`).
  - **One-Click OAuth Sign-In:** Launches system default browser with RFC 9728/8414/9207/8707/CIMD PKCE flow, handles loopback callback + `403 insufficient_scope` step-up transparently, and shows token expiry/issuer status.
  - **Visual Rug-Pull Schema Diff Viewer:** When `tool-pinning.ts` quarantines a drifted or newly added MCP tool, shows a side-by-side JSON/description diff highlighting the exact changed fields (`description`, `inputSchema`, `annotations`, `outputSchema`, `_meta`) with an explicit **"Approve updated tools"** (`repinServerTools`) confirmation.
  - **`.mcpb` Bundle Importer:** Unpacks Anthropic `.mcpb` desktop extension bundles cleanly into GoodVibes's sandboxed `mcp.json` configuration (running under `bwrap`/Seatbelt containment rather than unsandboxed host execution).

#### Workflow G: Native OS Integrations (Quick-Entry HUD, Tray, Notifications, Deep Links, Voice)
- **Global Quick-Entry Overlay (`Alt+Space` / `Cmd+Shift+G`):** Chrome-free `640px` floating `.glass` composer window that summons instantly over any app — type a prompt, paste clipboard/screenshot, or dictate via mic, pick a project/worktree and harness, and dispatch straight to `goodvibes-daemon` without switching workspaces.
- **System Tray & Menu Bar (`tray-icon` / D-Bus StatusNotifierItem):** Subtle monochrome `Spark` icon with a tiny `--warn` badge dot whenever `workAttention > 0`. Click opens compact `.glass` summary: running fleet contracts/agents, pending approvals (approve/deny right from tray!), active daemon connection, quick new chat, quit.
- **Native OS Notifications with Actions:** Urgent approvals (`Waiting for you`), top-level completed contracts (child/unit completions suppressed), and scheduled check-ins fire native OS notifications (`notify-rust` / `UNUserNotificationCenter` / WinRT Toast) with interactive `Approve once` / `Open` actions (cannot-undo & payment approvals always open the full `AskCard` — never 1-click from a notification!).
- **Deep Link Handler (`goodvibes://`):** Handles `goodvibes://pair?...`, `goodvibes://session/<id>`, `goodvibes://approval/<id>`, `goodvibes://fleet/<nodeId>`, and `goodvibes://mcp/install?...` with strict confirmation modals before any state mutation.
- **12-Topic Settings Dialog (`880×640px` `.glass`):** Driven dynamically from the daemon's shared `SETTING_TOPICS` + JSON schema metadata (all 12 topics, 24 sections, plain-English labels including `provider.harness` and `agents.harness`, write-only secrets, `TimezonePicker`, `MoneyField`, `ModelPricesEditor`) so desktop settings **never drift** from TUI, Agent, or WebUI!

---

## 5. Rust Workspace & Crate Architecture (`products/desktop/`)

```
products/desktop/
├── Cargo.toml                         # Workspace manifest (edition = "2024", rust-version = "1.86")
├── Cargo.lock
├── assets/
│   ├── fonts/                         # Bundled GeistSans & GeistMono (400, 500, 600)
│   └── icons/                         # Lucide SVG subset + Spark brand mark
├── crates/
│   ├── gv-protocol/                   # Generated typed structs & method table from operator-openapi.json
│   ├── gv-auth/                       # OS Keychain (keyring), WebAuthn/FIDO2 step-up, QR/token pairing, zeroize
│   ├── gv-client/                     # Tokio HTTP/HTTPS (reqwest+rustls), Dual-Lane SSE, WS, E2EE RelayClient,
│   │                                  # Direct↔Relay failover, Idempotency-Key, IntentKey, daemon-lifecycle reader
│   ├── gv-state/                      # UI-agnostic reactive store (sessions, fleet ProcessTree, worktrees,
│   │                                  # approvals, diffs, drafts, streaming text assembler, ClientLifetime)
│   ├── gv-theme/                      # Exact tokens.css / materials.css / density.css / presentation-tokens.css port
│   ├── gv-markdown/                   # Streaming incremental Markdown + Tree-sitter highlighter + ANSI/OSC8 sanitizer
│   ├── gv-diff/                       # Multi-file diff parser, inline comment model, hunk digest tracker, revert preview
│   ├── gv-pty/                        # portable-pty + alacritty_terminal grid state + remote SSH PTY adapter
│   ├── gv-audio/                      # cpal native mic capture, Opus/PCM streaming to daemon STT, audio playback (rodio)
│   ├── gv-ui/                         # GPUI component library (Glass, Scrim, Sidebar, Header, Composer, HarnessPicker,
│   │                                  # MessageList, AskCard, ToolActivityGroup, FleetCockpit, ProcessTree,
│   │                                  # CompactionRestoreCard, DiffMultibuffer, TerminalView, SettingsDialog,
│   │                                  # CommandPalette, McpWorkbench, AccountMenu)
│   └── gv-app/                        # Binary entrypoint (`goodvibes-desktop`): window manager, tray, global hotkey,
│                                      # deep links, daemon auto-discovery/supervision, Ed25519 self-updater
└── tests/
    ├── contract_conformance.rs        # Verifies gv-protocol against packages/engine/contracts/artifacts/operator-openapi.json
    ├── daemon_live_integration.rs     # Runs gv-client + gv-state against a real local goodvibes-daemon process
    └── ui_golden_tests.rs             # Headless GPUI layout, focus-trap, auto-collapse & theme contrast assertions
```

### 5.1 Daemon Connection, Transport & Failover (`gv-client`)
- **Zero Duplicate Server Logic:** `goodvibes-desktop` is a **pure native client** of `goodvibes-daemon` — matching T3 Code's thin-client decoupling while inheriting GoodVibes's full daemon security, autonomous Fleet/Contract runtime, and multi-surface sync (changes in Desktop appear live in TUI, WebUI, and PhoneNode simultaneously).
- **Primary Operator Methods Used by Desktop:**
  - **Sessions & Harnesses:** `sessions.*`, `harnesses.list`, `harnesses.select`, `session.compactions.restore`
  - **Fleet & Contracts:** `fleet.snapshot`, `fleet.steer`, `fleet.stop`, `fleet.clean`, `fleet.attempts.judge`, `work.*`
  - **Worktrees, Diffs & Rewind:** `workspaces.projects.list`, `worktrees.snapshot`, `checkpoints.revertHunkPreview`, `checkpoints.revertHunk`, `rewind.*`
  - **Approvals, Settings & MCP:** `approvals.*`, `config.*`, `mcp.*`, `capabilities.find`
- **Local Daemon Discovery & Lifecycle Supervision:**
  1. Reads `<config-dir>/control-plane/daemon-lifecycle.json` and `daemon-receipts.json` (same files written by `products/daemon/src/daemon/local-daemon-state.ts`).
  2. Connects to `http://127.0.0.1:3421` (or configured LAN/HTTPS/Tailscale URL, or WSL2 bridge `127.0.0.1:3421` on Windows) using `Authorization: Bearer <token>` loaded from OS Keychain (`gv-auth`).
  3. On launch, if no local daemon is running, offers a 1-click **"Start local daemon"** (or optional auto-start preference) spawning `goodvibes-daemon` cleanly as a detached OS service — never embedding a second competing runtime inside the UI process!
  4. Calls `/status?receipts=peek` → surfaces restart / 3-strike crash-loop rollback notices → `?receipts=ack` once acknowledged.
- **Generated Contract Parity (`gv-protocol`):**
  - Build-time generator reads `packages/engine/contracts/artifacts/operator-openapi.json` and `packages/engine/platform/src/platform/presentation/` tokens into typed Rust enums, REST bindings, and generic `POST /api/control-plane/methods/{methodId}/invoke` callers.
  - CI gate (`contracts:check`) guarantees `gv-protocol` never drifts from `@goodvibes/engine/contracts`.
- **Dual-Lane SSE + WebSocket + E2EE Relay Failover:**
  - Uses `reqwest` (`rustls` + HTTP/2 where TLS is active, HTTP/1.1 keep-alive on loopback) with two multiplexed SSE lanes (`app` + `detail`, mirroring `products/webui/src/lib/event-stream.ts`) OR native WebSocket (`tokio-tungstenite`) when supported, plus full Rust implementation of GoodVibes's **E2EE RelayClient** (X25519 + AEAD matching `@goodvibes/engine/transport-realtime`).
  - Automatic Direct ↔ Relay health probe (`GET /api/control-plane/auth`, 5s timeout, 15s interval only while degraded).
  - **Honest Degradation:** Network drop or daemon restart displays the non-destructive `DaemonUnreachableGate` overlay while preserving every open tab, scroll position, unsent composer draft, and staged inline diff comment in `gv-state` (auto-reconnecting with exponential backoff `1s → 30s` and snapshot resync on `StreamGapError`).
- **Required Control-Plane Headers (100% WebUI Parity):**
  - `x-goodvibes-project`: URI-encoded active project root path.
  - `x-goodvibes-explicit-user-request: true`: Attached strictly by interactive GPUI user-gesture handlers (never background timers/polls).
  - `Idempotency-Key: desktop:<uuid>`: Managed via `IntentKey` across retries.
  - `x-goodvibes-stepup-assertion`: Base64url-encoded WebAuthn ES256 assertion when relay returns `401 STEP_UP_REQUIRED` (driven via platform Passkey APIs: `ASAuthorizationController` on macOS, Windows Hello `WebAuthNAuthenticatorGetAssertion` on Windows, CTAP2/libfido2 or loopback browser bridge fallback on Linux).

---

## 6. Security Architecture & Threat Model

Building in Rust + GPUI isn't just a speed play — it is a **category-defining security advantage** over Codex Desktop, Claude Desktop, T3 Code, and Hermes Desktop:

1. **Zero Browser/Renderer Attack Surface:** No Chromium V8 JIT, no `nodeIntegration`, no `<webview>` tag bypasses, no missing main-renderer CSP, no unvalidated `ipcMain` channels, no sticky `--no-sandbox` crash fallback.
2. **Strict UI ↔ Execution Privilege Separation:** `goodvibes-desktop` **never** runs agent shell commands, file writes, codemode scripts, MCP servers, or third-party plugins in-process. Every agent action executes exclusively inside `goodvibes-daemon` under `bwrap`/Seatbelt containment, `egress-proxy`, `ApprovalBroker`, and QuickJS-WASM sandboxes. *(Only the user's explicit interactive terminal pane spawns a user-initiated local shell via `gv-pty`, identical to Ghostty/Alacritty/Zed.)*
3. **Zero Credential Scraping on Hosted Harnesses:** Hosted CLI sessions and fleet workers (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`) run unmodified vendor binaries via official SDK/RPC/ACP protocols (`@anthropic-ai/claude-agent-sdk`, `codex app-server`, `agy acp`, `opencode serve`), letting each vendor CLI own its native login while bridging tool approvals into GoodVibes's `ApprovalBroker` and `never-run` policy checks.
4. **Zero Unsandboxed Desktop Plugins:** GoodVibes Desktop never loads executable plugin code into the UI process. Plugins run inside `goodvibes-daemon`'s signed Ed25519 + QuickJS-WASM `limited` sandbox and render safe declarative panels/widgets/actions over RPC.
5. **Terminal & Markdown Injection Immunity:** `gv-markdown` and `gv-pty` port GoodVibes's exact fixed-point VT500 ANSI sanitizer (`contracts/src/ansi-sanitize.ts`) and strict `safeTerminalLink` URL allowlist (`http:`/`https:`/`file:`/`mailto:`, zero control/C1 bytes) before rendering or invoking OS `open` — completely immune to OSC 8 / C1 / SGR conceal injection.
6. **Memory-Safe Secret Handling:** All bearer tokens, pairing secrets, and E2EE relay session keys are stored in the native OS keychain (`keyring` crate), wrapped in `secrecy::SecretString` + `zeroize::ZeroizeOnDrop` in RAM, never written to logs/crash dumps, and cleared immediately on `ClientLifetime` sign-out or identity rotation.
7. **Signed Releases & Auto-Update Rollback:** Binaries are code-signed (Apple Developer ID + notarization, Windows Authenticode/MSIX, Linux Ed25519 signature manifest verified in-app before staging), with atomic swap and automatic fallback on startup crash-loop — mirroring `goodvibes-daemon`'s 3-strike rollback discipline.

---

## 7. Performance Budgets, Platform Matrix & Packaging

### Hard Measurable Performance Budgets (Enforced in CI Benchmarks)
| Metric | Electron Competitors (Typical) | **GoodVibes Desktop (Rust) Budget** |
|---|---|---|
| **Cold start to first interactive frame** | 1,500 – 4,000 ms | **< 150 ms** (target: 80 ms) |
| **Idle RSS (1 workspace, 5 open threads)** | 450 – 900 MB | **< 60 MB** |
| **Active streaming + Fleet Tree + 2k-line Diff + PTY** | 800 MB – 1.8 GB | **< 140 MB** |
| **Keystroke-to-glass latency (composer & PTY)** | 18 – 45 ms | **< 8 ms** (120 Hz frame budget) |
| **Streaming Markdown + Diff scroll FPS** | 30 – 60 FPS (GC pauses) | **Steady 120 FPS** (zero GC pauses) |
| **Binary installer size (compressed)** | 110 – 260 MB | **< 25 MB** |

### OS & Distribution Matrix
| Platform | Rendering Backend | Daemon Pairing | Packaging Formats |
|---|---|---|---|
| **Linux (`x86_64`, `aarch64`)** | Vulkan (Wayland native + X11 fallback; Hyprland/Sway CSD-aware) | Local `goodvibes-daemon` (`127.0.0.1:3421`) or Remote/Tailscale | `.AppImage`, `.deb`, `.rpm`, Arch `PKGBUILD`, **First-class Nix flake package** (`packages.desktop`) |
| **macOS (`arm64` Tier 1, `x86_64` Tier 2)** | Metal (`NSVisualEffectView` glass, Apple Silicon native) | Local `goodvibes-daemon` or Remote/Tailscale | Signed & notarized universal/arm64 `.dmg` + Homebrew Cask |
| **Windows (`x86_64`, `aarch64`)** | DirectX 12 (Windows 11 Mica/Acrylic) | **Auto-discovered local WSL2 `goodvibes-daemon`** (via localhost forwarding) OR Remote/LAN/Tailscale daemon | Signed `.msix` + `.msi` / WinGet manifest |

> [!TIP]
> **Strategic Windows Unlock:** Shipping `goodvibes-desktop` as a native Windows Rust binary that seamlessly discovers and talks to `goodvibes-daemon` inside WSL2 (or a remote Linux/macOS box) gives Windows developers a **Tier-1 native desktop experience immediately** — without having to rewrite `packages/engine`'s Linux `bwrap`/POSIX containment layer for native Win32 first!

---

## 8. Phased Implementation Roadmap & Exit Criteria

### Phase 0 — Engine Foundation (Complete in `v3.10.x`)
- Bundled `@anthropic-ai/claude-agent-sdk` inside `@goodvibes/engine` with static import for compiled binaries and automatic shim discovery (`~/.local/share/mise/shims`, `~/.asdf/shims`, `~/.volta/bin`).
- First-class fleet/contract worker execution across all 5 hosted CLI harnesses (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`) + `native` via `agents.harness` and `AgentOrchestrator`, with worktree isolation, read-only planner enforcement, live Fleet Process Tree streaming, contract nudge loops, and `fleet.steer`/`stop`/`clean`.
- Mid-thread harness handoff preserving bounded conversation context across harness switches.

### Phase 1 — Core Headless Crates & Connected Skeleton (Weeks 1–3)
- **Deliverables:** Cargo workspace under `products/desktop/`; `gv-protocol` codegen from `operator-openapi.json`; `gv-auth` OS keychain + pairing; `gv-client` HTTP/HTTPS + Dual-Lane SSE + direct health probe + `DaemonUnreachableGate`; `gv-theme` exact 3-theme token registry (`Dark`/`Light`/`Neon`) + bundled Geist fonts; GPUI shell with resizable `260px` sidebar, `56px` auto-collapse rail, `48px` header, `AccountMenu`, and local daemon detection (`daemon-lifecycle.json`).
- **Exit Criteria:** Cold start `<150ms`, idle RSS `<50MB`, `contract_conformance.rs` passes against `operator-openapi.json`, connects to live `goodvibes-daemon` on Linux & macOS.

### Phase 2 — Chat, Harnesses, Fleet Cockpit, Approvals & Command Palette (Weeks 4–6)
- **Deliverables:** Full `ChatView` (`720px` reading column, unboxed assistant prose + `Spark`, user bubbles + branch lineage, streaming `gv-markdown` + Tree-sitter code blocks, `ToolActivityGroup` with per-call Cancel); Composer with `HarnessPicker` (session + fleet harness selection + mid-thread handoff indicator), 3-step `ModelPicker`, attachments, `/` popover, interrupt/steer; live **`FleetCockpit` & `ProcessTree`** (contracts → groups → units → child agents + hosted CLI sessions + observed tmux agents, live `fleet.steer`/`stop`/`clean`); inline `AskCard` (`y`/`a`/`n`/`1..8` shortcuts) + `Work` board; `CompactionRestoreCard`; `Ctrl/Cmd+K` `CommandPalette`; `880×640px` schema-driven **12-Topic `SettingsDialog`**.
- **Exit Criteria:** Full daily-driver chat, multi-harness fleet fan-out, and approval parity with `products/webui`; zero lost drafts across simulated daemon restarts.

### Phase 3 — Coding Command Center: Worktrees, Diff Multibuffer & Embedded PTY (Weeks 7–9)
- **Deliverables:** Project & Git Worktree sidebar hierarchy + 1-click worktree spawn + bidirectional Worktree ↔ Main Handoff; Tree-sitter `DiffMultibuffer` with **inline line/hunk review comments**, hunk-level approve/revert (`checkpoints.revertHunkPreview`/`revertHunk`), `AttemptComparison`, Commit/Push/PR actions; `gv-pty` GPU-native embedded `alacritty_terminal` drawer/split with OSC 8 safety and "Send error to agent"; `UnifiedRewindService` visual timeline; `ArtifactsPanel` `440px` right glass drawer.
- **Exit Criteria:** Surpasses Codex Desktop and T3 Code on multi-worktree coding & parallel fleet workflows at 120 FPS and `<120 MB` RSS.

### Phase 4 — MCP Workbench, Personal Ops, Voice & Native OS Polish (Weeks 10–12)
- **Deliverables:** Visual MCP Workbench (RFC 9728/8414/9207/8707/CIMD OAuth sign-in, SHA-256 rug-pull schema diff viewer + repin, `.mcpb` importer); `Library` (Memory/KG/Review), `Personal` (Calendar/Mail/Occasions), and `Places`; E2EE `RelayClient` + WebAuthn Step-Up (`ASAuthorizationController` / Windows Hello / Linux bridge); `gv-audio` native mic/TTS; Global Quick-Entry HUD (`Alt+Space`/`Cmd+Shift+G`), system tray with attention badge & quick approvals, native OS notifications, `goodvibes://` deep links, multi-window popouts.
- **Exit Criteria:** Feature-complete parity with `products/webui` + native OS superpowers no browser/Electron client can match.

### Phase 5 — Packaging, Security Audit, Windows/WSL2 Polish & GA Release (Weeks 13–14)
- **Deliverables:** Signed installers (macOS notarized `.dmg`, Linux `.AppImage`/`.deb`/`flake.nix` package, Windows signed `.msix` with automatic WSL2 daemon discovery), Ed25519 verified auto-updater with crash-loop rollback, full security & memory-leak audit, CI performance-budget gates (`cold-start`, `idle-rss`, `ui_golden_tests`), and public `v1.0` desktop release alongside `goodvibes` suite releases.
