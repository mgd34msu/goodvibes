//! GoodVibes Desktop — Native Rust + GPUI command center for `goodvibes-daemon`.
//!
//! Full daily-driver shell matching `products/webui` design language:
//! - Unified 48px Header (Project/Worktree pill, Daemon + SSE live status,
//!   Fleet / Diff / Approvals / Terminal drawers, Settings, Command Palette `Ctrl+K`)
//! - 260px Sidebar with exact 56px auto-collapse rule, Navigation (`Chat`,
//!   `MCP`, `Library`), Projects & Git Worktrees, Recent Chats + `+ New chat`,
//!   and live Hosted CLI Harness availability
//! - Centered 720px Chat canvas with sanitized Markdown + syntax-highlighted
//!   code blocks, live SSE streaming deltas, inline `AskCard` approvals, and
//!   interactive keyboard Composer (`HarnessPicker`, `ModelPicker`, `Fleet Harness`)
//! - Collapsible 440px Right Drawers:
//!   - Fleet Cockpit / Process Tree (inline `fleet.steer`, `fleet.stop`, `fleet.clean`)
//!   - Diff Multibuffer (live `git diff`, inline file:line review comments,
//!     batched "Send N comments to agent")
//!   - Approvals (`approvals.approve` / `approvals.deny`)
//!   - Embedded Native PTY Terminal (`portable-pty` + `vte` + "Send output to agent")

mod daemon_worker;
mod text_input;
mod views;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use daemon_worker::{DaemonCommand, DaemonUpdate, spawn_daemon_worker};
use gpui::prelude::FluentBuilder;
use gpui::{
    App, AppContext, Bounds, ClipboardItem, Context, Div, FocusHandle, FontWeight,
    InteractiveElement, IntoElement, KeyDownEvent, ParentElement, Render, SharedString,
    StatefulInteractiveElement, Styled, Window, WindowBounds, WindowOptions, div, px, size,
};
use gv_auth::discover_local_daemon;
use gv_client::DaemonClient;
use gv_diff::{DiffLineKind, InlineReviewComment, format_review_comments_prompt};
use gv_protocol::{ChatMessage, ChatRole};
use gv_pty::EmbeddedPty;
use gv_state::{DaemonConnectionState, DesktopState, NavSection, RightPanel, SseLaneStatus};
use gv_theme::{ThemeTokens, glyphs, layout};
use text_input::{KeyAction, TextBuffer};
use tokio::sync::mpsc;
use views::{c, render_markdown_content};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActiveInput {
    Composer,
    FleetSteer,
    DiffComment,
    Terminal,
    CommandPalette,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PaletteCommandId {
    NewChat,
    Fleet,
    Diff,
    Terminal,
    Approvals,
    Mcp,
    Library,
    Settings,
    CycleTheme,
}

const PALETTE_COMMANDS: &[(PaletteCommandId, &str, &str)] = &[
    (PaletteCommandId::NewChat, "New chat", "Start a new companion thread"),
    (
        PaletteCommandId::Fleet,
        "Fleet Process Tree",
        "Open live contracts, units, and hosted CLI sessions",
    ),
    (
        PaletteCommandId::Diff,
        "Diff Multibuffer",
        "Review uncommitted git diff and add inline comments",
    ),
    (
        PaletteCommandId::Terminal,
        "Embedded Terminal",
        "Open native PTY shell in active project/worktree",
    ),
    (
        PaletteCommandId::Approvals,
        "Approvals",
        "Review pending approval requests",
    ),
    (
        PaletteCommandId::Mcp,
        "MCP Workbench",
        "Inspect MCP servers and drifted tool schemas",
    ),
    (
        PaletteCommandId::Library,
        "Library & Memory",
        "Browse daemon memory spine",
    ),
    (
        PaletteCommandId::Settings,
        "Settings",
        "Configure theme, permission mode, and harnesses",
    ),
    (
        PaletteCommandId::CycleTheme,
        "Cycle Theme",
        "Switch Dark / Light / Neon",
    ),
];

fn filtered_palette_commands(query: &str) -> Vec<(PaletteCommandId, &'static str, &'static str)> {
    let q = query.trim().to_lowercase();
    PALETTE_COMMANDS
        .iter()
        .copied()
        .filter(|(_, title, desc)| {
            q.is_empty()
                || title.to_lowercase().contains(&q)
                || desc.to_lowercase().contains(&q)
        })
        .collect()
}

struct GoodVibesDesktop {
    state: DesktopState,
    cmd_tx: mpsc::UnboundedSender<DaemonCommand>,
    focus_handle: FocusHandle,
    active_input: ActiveInput,

    composer_buf: TextBuffer,
    steer_buf: TextBuffer,
    steer_target_id: Option<String>,
    diff_comment_buf: TextBuffer,
    terminal_buf: TextBuffer,
    palette_buf: TextBuffer,

    pty: Option<EmbeddedPty>,
    pty_lines: Vec<String>,
    pty_error: Option<String>,
}

impl GoodVibesDesktop {
    fn new(
        cx: &mut Context<Self>,
        mut initial_state: DesktopState,
        mut update_rx: mpsc::UnboundedReceiver<DaemonUpdate>,
        cmd_tx: mpsc::UnboundedSender<DaemonCommand>,
    ) -> Self {
        let focus_handle = cx.focus_handle();
        initial_state.status_notice = Some("Connecting to local goodvibes-daemon…".into());

        // Async task receiving live daemon snapshots & SSE deltas
        cx.spawn(async move |this, cx| {
            while let Some(update) = update_rx.recv().await {
                let updated = this.update(cx, |view, cx| {
                    view.apply_update(update);
                    cx.notify();
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();

        // Lightweight PTY screen refresher while the terminal drawer is open
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(120))
                    .await;
                let ok = this.update(cx, |view, cx| {
                    if view.state.right_panel == RightPanel::Terminal
                        && let Some(pty) = &view.pty
                    {
                        let next_lines = pty.snapshot_lines(40);
                        if next_lines != view.pty_lines {
                            view.pty_lines = next_lines;
                            cx.notify();
                        }
                    }
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();

        Self {
            state: initial_state,
            cmd_tx,
            focus_handle,
            active_input: ActiveInput::Composer,
            composer_buf: TextBuffer::new(),
            steer_buf: TextBuffer::new(),
            steer_target_id: None,
            diff_comment_buf: TextBuffer::new(),
            terminal_buf: TextBuffer::new(),
            palette_buf: TextBuffer::new(),
            pty: None,
            pty_lines: Vec::new(),
            pty_error: None,
        }
    }

    fn apply_update(&mut self, update: DaemonUpdate) {
        match update {
            DaemonUpdate::Snapshot {
                status,
                harnesses,
                active_harness,
                fleet,
                approvals,
                projects,
                sessions,
                models,
                current_model,
                mcp_servers,
                mcp_drifted,
                memory_records,
                checkpoints,
            } => {
                self.state.daemon_connection = DaemonConnectionState::Connected;
                self.state.daemon_status = Some(status);
                self.state.daemon_error = None;
                if let Some(list) = harnesses {
                    self.state.harnesses = list;
                }
                if let Some(active) = active_harness {
                    self.state.session_harness = active;
                }
                if let Some(nodes) = fleet {
                    self.state.fleet_nodes = nodes;
                }
                if let Some(items) = approvals {
                    self.state.approvals = items;
                }
                if let Some(list) = projects {
                    if self.state.active_project.is_none() {
                        self.state.active_project = list.first().map(|p| p.path.clone());
                    }
                    self.state.projects = list;
                }
                if let Some(list) = sessions {
                    self.state.sessions = list;
                }
                if let Some(list) = models {
                    self.state.models = list;
                }
                if let Some(model) = current_model {
                    self.state.current_model = Some(model);
                }
                if let Some(servers) = mcp_servers {
                    self.state.mcp_servers = servers;
                }
                if let Some(drifted) = mcp_drifted {
                    self.state.mcp_drifted = drifted;
                }
                if let Some(records) = memory_records {
                    self.state.memory_records = records;
                }
                if let Some(cps) = checkpoints {
                    self.state.checkpoints = cps;
                }
                if self.state.status_notice.as_deref()
                    == Some("Connecting to local goodvibes-daemon…")
                {
                    self.state.status_notice = None;
                }
            }
            DaemonUpdate::RewindPlanned(plan) => {
                self.state.pending_rewind_plan = Some(plan);
            }
            DaemonUpdate::SessionCreated {
                session_id,
                harness,
            } => {
                self.state.active_session_id = Some(session_id);
                self.state.session_harness = harness;
                self.state.pending_rewind_plan = None;
            }
            DaemonUpdate::SessionLoaded {
                session_id,
                messages,
                harness,
            } => {
                self.state.active_session_id = Some(session_id);
                self.state.messages = messages;
                if let Some(h) = harness {
                    self.state.session_harness = h;
                }
                self.state.streaming_assistant = None;
                self.state.is_turn_in_flight = false;
                self.state.pending_rewind_plan = None;
            }
            DaemonUpdate::LocalGitUpdated {
                diff_files,
                worktrees,
            } => {
                self.state.diff_files = diff_files;
                self.state.local_worktrees = worktrees;
            }
            DaemonUpdate::SseStatus(s) => {
                self.state.sse_status = s;
            }
            DaemonUpdate::StreamDelta { session_id, delta } => {
                let matches_session = session_id.is_none()
                    || self.state.active_session_id.is_none()
                    || session_id == self.state.active_session_id;
                if matches_session {
                    self.state.is_turn_in_flight = true;
                    let buf = self.state.streaming_assistant.get_or_insert_with(String::new);
                    buf.push_str(&delta);
                }
            }
            DaemonUpdate::StreamReset {
                session_id,
                accumulated,
            } => {
                let matches_session = session_id.is_none()
                    || self.state.active_session_id.is_none()
                    || session_id == self.state.active_session_id;
                if matches_session {
                    match accumulated {
                        Some(acc) => {
                            self.state.is_turn_in_flight = true;
                            self.state.streaming_assistant = Some(acc);
                        }
                        None => {
                            self.state.streaming_assistant = Some(String::new());
                        }
                    }
                }
            }
            DaemonUpdate::TurnFinished { session_id, error } => {
                let matches_session = session_id.is_none()
                    || self.state.active_session_id.is_none()
                    || session_id == self.state.active_session_id;
                if matches_session {
                    if let Some(streamed) = self.state.streaming_assistant.take()
                        && !streamed.trim().is_empty()
                    {
                        self.state.messages.push(ChatMessage {
                            id: format!("assistant-{}", self.state.messages.len() + 1),
                            role: ChatRole::Assistant,
                            content: streamed,
                            harness: Some(self.state.session_harness),
                            tool_summary: None,
                        });
                    }
                    self.state.is_turn_in_flight = false;
                    if self.state.active_session_id.is_none()
                        && let Some(sid) = session_id
                    {
                        self.state.active_session_id = Some(sid);
                    }
                    if let Some(err) = error {
                        self.state.status_notice = Some(err);
                    }
                }
            }
            DaemonUpdate::Unreachable(err) => {
                self.state.daemon_connection = DaemonConnectionState::Unreachable;
                self.state.daemon_error = Some(err);
            }
            DaemonUpdate::Notice(msg) => {
                self.state.status_notice = Some(msg);
            }
        }
    }

    fn ensure_pty(&mut self) {
        let cwd = self
            .state
            .active_project
            .as_deref()
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from("."));

        let needs_spawn = match &self.pty {
            Some(existing) => !existing.is_alive() || existing.cwd() != cwd.as_path(),
            None => true,
        };

        if needs_spawn {
            match EmbeddedPty::spawn(&cwd, 28, 100) {
                Ok(pty) => {
                    self.pty_lines = pty.snapshot_lines(40);
                    self.pty = Some(pty);
                    self.pty_error = None;
                }
                Err(err) => {
                    self.pty_error = Some(err);
                }
            }
        }
    }

    fn switch_active_project(&mut self, path: String, cx: &mut Context<Self>) {
        self.state.active_project = Some(path.clone());
        self.state.commenting_target = None;
        self.diff_comment_buf.clear();
        self.state.review_comments.clear();
        self.state.pending_rewind_plan = None;
        if self.active_input == ActiveInput::DiffComment {
            self.active_input = ActiveInput::Composer;
        }
        if self.state.right_panel == RightPanel::Terminal {
            self.ensure_pty();
        }
        let _ = self.cmd_tx.send(DaemonCommand::RefreshLocalGit(path));
        cx.notify();
    }

    fn toggle_panel(&mut self, panel: RightPanel, cx: &mut Context<Self>) {
        self.state.right_panel = if self.state.right_panel == panel {
            RightPanel::None
        } else {
            panel
        };
        if self.state.right_panel == RightPanel::Terminal {
            self.ensure_pty();
            self.active_input = ActiveInput::Terminal;
        } else {
            if self.state.right_panel == RightPanel::Diff
                && let Some(project) = self.state.active_project.clone()
            {
                let _ = self.cmd_tx.send(DaemonCommand::RefreshLocalGit(project));
            }
            let input_still_visible = match self.active_input {
                ActiveInput::Terminal => self.state.right_panel == RightPanel::Terminal,
                ActiveInput::FleetSteer => self.state.right_panel == RightPanel::Fleet,
                ActiveInput::DiffComment => self.state.right_panel == RightPanel::Diff,
                ActiveInput::Composer | ActiveInput::CommandPalette => true,
            };
            if !input_still_visible {
                self.active_input = ActiveInput::Composer;
            }
        }
        cx.notify();
    }

    fn submit_chat_prompt(&mut self, text: String, cx: &mut Context<Self>) {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        self.state.messages.push(ChatMessage {
            id: format!("user-{}", self.state.messages.len() + 1),
            role: ChatRole::User,
            content: trimmed.clone(),
            harness: Some(self.state.session_harness),
            tool_summary: None,
        });
        self.state.is_turn_in_flight = true;
        self.state.streaming_assistant = Some(String::new());
        let _ = self.cmd_tx.send(DaemonCommand::SendMessage {
            session_id: self.state.active_session_id.clone(),
            project: self.state.active_project.clone(),
            harness: self.state.session_harness,
            content: trimmed,
        });
        cx.notify();
    }

    fn handle_key_down(&mut self, event: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        let mods = &event.keystroke.modifiers;

        // Modal intercept: block keystrokes behind Settings modal; Esc closes it.
        if self.state.settings_open {
            if key == "escape" {
                self.state.settings_open = false;
                cx.notify();
            }
            return;
        }

        // Global shortcuts
        if (mods.control || mods.platform) && key == "k" {
            self.state.command_palette_open = !self.state.command_palette_open;
            if self.state.command_palette_open {
                self.palette_buf.clear();
                self.active_input = ActiveInput::CommandPalette;
            } else {
                self.active_input = ActiveInput::Composer;
            }
            cx.notify();
            return;
        }
        if (mods.control || mods.platform) && key == "b" {
            self.state.sidebar_pinned = !self.state.sidebar_pinned;
            cx.notify();
            return;
        }
        if (mods.control || mods.platform) && mods.shift && key == "t" {
            self.toggle_panel(RightPanel::Terminal, cx);
            return;
        }
        // Clipboard paste / copy for active text buffer (sanitized)
        if (mods.control || mods.platform) && !mods.shift && key == "v" {
            if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                let changed = match self.active_input {
                    ActiveInput::Composer => self.composer_buf.push_sanitized(&text, true),
                    ActiveInput::FleetSteer => self.steer_buf.push_sanitized(&text, false),
                    ActiveInput::DiffComment => self.diff_comment_buf.push_sanitized(&text, false),
                    ActiveInput::Terminal => self.terminal_buf.push_sanitized(&text, false),
                    ActiveInput::CommandPalette => self.palette_buf.push_sanitized(&text, false),
                };
                if changed {
                    cx.notify();
                }
            }
            return;
        }
        if (mods.control || mods.platform) && !mods.shift && key == "c" {
            let current = match self.active_input {
                ActiveInput::Composer => &self.composer_buf.value,
                ActiveInput::FleetSteer => &self.steer_buf.value,
                ActiveInput::DiffComment => &self.diff_comment_buf.value,
                ActiveInput::Terminal => &self.terminal_buf.value,
                ActiveInput::CommandPalette => &self.palette_buf.value,
            };
            if !current.is_empty() {
                cx.write_to_clipboard(ClipboardItem::new_string(current.clone()));
            }
            return;
        }

        match self.active_input {
            ActiveInput::CommandPalette => match self.palette_buf.handle_key_down(event, false) {
                KeyAction::Escape => {
                    self.state.command_palette_open = false;
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
                KeyAction::Submit => {
                    self.execute_top_palette_command(cx);
                }
                KeyAction::Changed => cx.notify(),
                KeyAction::Ignored => {}
            },
            ActiveInput::Composer => match self.composer_buf.handle_key_down(event, true) {
                KeyAction::Submit => {
                    let prompt = std::mem::take(&mut self.composer_buf.value);
                    self.composer_buf.cursor = 0;
                    self.submit_chat_prompt(prompt, cx);
                }
                KeyAction::Escape => {
                    self.state.model_picker_open = false;
                    self.state.settings_open = false;
                    cx.notify();
                }
                KeyAction::Changed => cx.notify(),
                KeyAction::Ignored => {}
            },
            ActiveInput::FleetSteer => match self.steer_buf.handle_key_down(event, false) {
                KeyAction::Submit => {
                    if let Some(node_id) = self.steer_target_id.take() {
                        let text = std::mem::take(&mut self.steer_buf.value);
                        self.steer_buf.cursor = 0;
                        if !text.trim().is_empty() {
                            let _ = self.cmd_tx.send(DaemonCommand::SteerFleetNode {
                                id: node_id,
                                text: text.trim().to_string(),
                            });
                        }
                    }
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
                KeyAction::Escape => {
                    self.steer_target_id = None;
                    self.steer_buf.clear();
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
                KeyAction::Changed => cx.notify(),
                KeyAction::Ignored => {}
            },
            ActiveInput::DiffComment => match self.diff_comment_buf.handle_key_down(event, false) {
                KeyAction::Submit => {
                    if let Some((file_path, line_number)) = self.state.commenting_target.take() {
                        let body = std::mem::take(&mut self.diff_comment_buf.value);
                        self.diff_comment_buf.cursor = 0;
                        if !body.trim().is_empty() {
                            self.state.review_comments.push(InlineReviewComment::new(
                                file_path,
                                line_number,
                                body.trim(),
                            ));
                        }
                    }
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
                KeyAction::Escape => {
                    self.state.commenting_target = None;
                    self.diff_comment_buf.clear();
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
                KeyAction::Changed => cx.notify(),
                KeyAction::Ignored => {}
            },
            ActiveInput::Terminal => match self.terminal_buf.handle_key_down(event, false) {
                KeyAction::Submit => {
                    let cmd = std::mem::take(&mut self.terminal_buf.value);
                    self.terminal_buf.cursor = 0;
                    self.ensure_pty();
                    if let Some(pty) = &self.pty
                        && let Err(err) = pty.write_command(&cmd)
                    {
                        self.pty_error = Some(err);
                    }
                    cx.notify();
                }
                KeyAction::Escape => {
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
                KeyAction::Changed => cx.notify(),
                KeyAction::Ignored => {}
            },
        }
    }

    fn execute_palette_command(&mut self, cmd: PaletteCommandId, cx: &mut Context<Self>) {
        self.state.command_palette_open = false;
        self.active_input = ActiveInput::Composer;
        match cmd {
            PaletteCommandId::NewChat => {
                self.state.active_section = NavSection::Chat;
                self.state.pending_rewind_plan = None;
                let _ = self.cmd_tx.send(DaemonCommand::NewChat {
                    project: self.state.active_project.clone(),
                    harness: self.state.session_harness,
                });
            }
            PaletteCommandId::Fleet => self.toggle_panel(RightPanel::Fleet, cx),
            PaletteCommandId::Diff => self.toggle_panel(RightPanel::Diff, cx),
            PaletteCommandId::Terminal => self.toggle_panel(RightPanel::Terminal, cx),
            PaletteCommandId::Approvals => self.toggle_panel(RightPanel::Approvals, cx),
            PaletteCommandId::Mcp => self.state.active_section = NavSection::Mcp,
            PaletteCommandId::Library => self.state.active_section = NavSection::Library,
            PaletteCommandId::Settings => self.state.settings_open = true,
            PaletteCommandId::CycleTheme => self.state.theme_mode = self.state.theme_mode.next(),
        }
        cx.notify();
    }

    fn execute_top_palette_command(&mut self, cx: &mut Context<Self>) {
        if let Some((cmd, _, _)) = filtered_palette_commands(&self.palette_buf.value).first() {
            self.execute_palette_command(*cmd, cx);
        } else {
            self.state.command_palette_open = false;
            self.active_input = ActiveInput::Composer;
            cx.notify();
        }
    }

    fn render_header(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let active_fleet = self.state.active_fleet_count();
        let attn = self.state.attention_count();
        let (adds, dels) = self.state.total_diff_stats();
        let project_label = self
            .state
            .active_project
            .as_deref()
            .and_then(|p| p.rsplit('/').next())
            .unwrap_or("No project");

        let (conn_glyph, conn_color, conn_text) = match self.state.daemon_connection {
            DaemonConnectionState::Connected => {
                let ver = self
                    .state
                    .daemon_status
                    .as_ref()
                    .and_then(|s| s.version.as_deref())
                    .unwrap_or("live");
                let sse_tag = match self.state.sse_status {
                    SseLaneStatus::Live => "SSE",
                    SseLaneStatus::Connecting => "…",
                    SseLaneStatus::Reconnecting => "reconn",
                };
                (glyphs::ACTIVE, t.ok, format!("Daemon {ver} · {sse_tag}"))
            }
            DaemonConnectionState::Connecting => {
                (glyphs::PENDING, t.warn, "Connecting…".to_string())
            }
            DaemonConnectionState::Unreachable => {
                (glyphs::FAILURE, t.bad, "Daemon offline".to_string())
            }
        };

        div()
            .h(px(layout::HEADER_HEIGHT_PX))
            .w_full()
            .bg(c(t.sidebar))
            .border_b_1()
            .border_color(c(t.line))
            .px_4()
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.accent))
                            .child(format!("{} GoodVibes", glyphs::SPARK)),
                    )
                    .child(
                        div()
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(t.text_2))
                            .child(format!("In {project_label}")),
                    )
                    .child(
                        div()
                            .id("pin-sidebar")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if self.state.sidebar_pinned {
                                t.accent_soft
                            } else {
                                t.surface
                            }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(if self.state.sidebar_pinned {
                                t.accent
                            } else {
                                t.text_3
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.sidebar_pinned = !this.state.sidebar_pinned;
                                cx.notify();
                            }))
                            .child(if self.state.sidebar_pinned { "Pinned" } else { "Pin" }),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .px_2()
                            .py_1()
                            .rounded(px(999.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(conn_color))
                            .child(format!("{conn_glyph} {conn_text}")),
                    )
                    .child(
                        div()
                            .id("toggle-fleet")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Fleet {
                                t.accent_soft
                            } else {
                                t.surface
                            }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(if self.state.right_panel == RightPanel::Fleet {
                                t.accent
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_panel(RightPanel::Fleet, cx)
                            }))
                            .child(format!("Fleet ({active_fleet})")),
                    )
                    .child(
                        div()
                            .id("toggle-diff")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Diff {
                                t.accent_soft
                            } else {
                                t.surface
                            }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(if self.state.right_panel == RightPanel::Diff {
                                t.accent
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_panel(RightPanel::Diff, cx)
                            }))
                            .child(format!("Diff +{adds}/-{dels}")),
                    )
                    .child(
                        div()
                            .id("toggle-terminal")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Terminal {
                                t.accent_soft
                            } else {
                                t.surface
                            }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(if self.state.right_panel == RightPanel::Terminal {
                                t.accent
                            } else {
                                t.text_2
                            }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_panel(RightPanel::Terminal, cx)
                            }))
                            .child("Term"),
                    )
                    .child(
                        div()
                            .id("toggle-approvals")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if self.state.right_panel == RightPanel::Approvals {
                                t.warn_soft
                            } else {
                                t.surface
                            }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(if attn > 0 { t.warn } else { t.text_2 }))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.toggle_panel(RightPanel::Approvals, cx)
                            }))
                            .child(format!("Approvals ({attn})")),
                    )
                    .child(
                        div()
                            .id("open-settings")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(if self.state.settings_open {
                                t.accent_soft
                            } else {
                                t.surface
                            }))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.settings_open = !this.state.settings_open;
                                cx.notify();
                            }))
                            .child("Settings"),
                    )
                    .child(
                        div()
                            .id("open-palette")
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(t.text_3))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.state.command_palette_open = true;
                                this.palette_buf.clear();
                                this.active_input = ActiveInput::CommandPalette;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child("Ctrl+K"),
                    ),
            )
    }

    fn render_sidebar(&self, t: ThemeTokens, collapsed: bool, cx: &mut Context<Self>) -> Div {
        if collapsed {
            return div()
                .w(px(layout::SIDEBAR_RAIL_WIDTH_PX))
                .h_full()
                .bg(c(t.sidebar))
                .border_r_1()
                .border_color(c(t.line))
                .py_3()
                .flex()
                .flex_col()
                .items_center()
                .gap_3()
                .child(
                    div()
                        .id("rail-chat")
                        .text_sm()
                        .text_color(c(if self.state.active_section == NavSection::Chat {
                            t.accent
                        } else {
                            t.text_3
                        }))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.active_section = NavSection::Chat;
                            cx.notify();
                        }))
                        .child(glyphs::SPARK),
                )
                .child(
                    div()
                        .id("rail-mcp")
                        .text_xs()
                        .text_color(c(if self.state.active_section == NavSection::Mcp {
                            t.accent
                        } else {
                            t.text_3
                        }))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.active_section = NavSection::Mcp;
                            cx.notify();
                        }))
                        .child("MCP"),
                )
                .child(
                    div()
                        .id("rail-lib")
                        .text_xs()
                        .text_color(c(if self.state.active_section == NavSection::Library {
                            t.accent
                        } else {
                            t.text_3
                        }))
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.active_section = NavSection::Library;
                            cx.notify();
                        }))
                        .child("Lib"),
                );
        }

        // Primary nav buttons
        let nav_row = |id: &'static str, label: &'static str, section: NavSection| {
            let active = self.state.active_section == section;
            div()
                .id(id)
                .px_2()
                .py_1()
                .rounded(px(7.0))
                .bg(c(if active { t.surface_2 } else { t.sidebar }))
                .text_xs()
                .text_color(c(if active { t.text } else { t.text_2 }))
                .cursor_pointer()
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.state.active_section = section;
                    cx.notify();
                }))
                .child(label)
        };

        // Projects & local git worktrees
        let mut projects_box = div().flex().flex_col().gap_1();
        if self.state.projects.is_empty() && self.state.local_worktrees.is_empty() {
            projects_box = projects_box.child(
                div()
                    .px_2()
                    .py_1()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No projects reported yet"),
            );
        } else {
            for (idx, project) in self.state.projects.iter().take(5).enumerate() {
                let name = project
                    .name
                    .clone()
                    .or_else(|| project.path.rsplit('/').next().map(str::to_string))
                    .unwrap_or_else(|| project.path.clone());
                let is_active = self.state.active_project.as_deref() == Some(project.path.as_str());
                let path_clone = project.path.clone();
                projects_box = projects_box.child(
                    div()
                        .id(("project-row", idx))
                        .px_2()
                        .py_1()
                        .rounded(px(7.0))
                        .bg(c(if is_active { t.surface_2 } else { t.sidebar }))
                        .text_xs()
                        .text_color(c(if is_active { t.text } else { t.text_2 }))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.switch_active_project(path_clone.clone(), cx);
                        }))
                        .child(format!(
                            "{} {}",
                            if is_active { glyphs::ACTIVE } else { glyphs::IDLE },
                            name
                        )),
                );
            }
            for (idx, wt) in self.state.local_worktrees.iter().take(5).enumerate() {
                let branch = wt
                    .branch
                    .clone()
                    .unwrap_or_else(|| wt.path.rsplit('/').next().unwrap_or("wt").to_string());
                let is_active = self.state.active_project.as_deref() == Some(wt.path.as_str());
                let path_clone = wt.path.clone();
                projects_box = projects_box.child(
                    div()
                        .id(("wt-row", idx))
                        .pl_4()
                        .pr_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(if is_active { t.accent_soft } else { t.sidebar }))
                        .text_xs()
                        .text_color(c(if is_active { t.accent } else { t.text_3 }))
                        .cursor_pointer()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.switch_active_project(path_clone.clone(), cx);
                        }))
                        .child(format!("{} wt/{branch}", glyphs::HANDOFF)),
                );
            }
        }

        // Recent chats
        let mut sessions_box = div().flex().flex_col().gap_1();
        for (idx, sess) in self.state.sessions.iter().take(6).enumerate() {
            let is_active = self.state.active_session_id.as_deref() == Some(sess.id.as_str());
            let title = sess
                .title
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| sess.id.clone());
            let sid = sess.id.clone();
            sessions_box = sessions_box.child(
                div()
                    .id(("sess-row", idx))
                    .px_2()
                    .py_1()
                    .rounded(px(7.0))
                    .bg(c(if is_active { t.surface_2 } else { t.sidebar }))
                    .text_xs()
                    .text_color(c(if is_active { t.text } else { t.text_2 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.active_section = NavSection::Chat;
                        this.state.pending_rewind_plan = None;
                        let _ = this.cmd_tx.send(DaemonCommand::SelectSession {
                            session_id: sid.clone(),
                        });
                        cx.notify();
                    }))
                    .child(title),
            );
        }

        // Hosted CLI harnesses status
        let mut harnesses_box = div().flex().flex_col().gap_1();
        for h in &self.state.harnesses {
            let dot = if h.available { glyphs::ACTIVE } else { glyphs::IDLE };
            let color = if h.available { t.ok } else { t.text_3 };
            harnesses_box = harnesses_box.child(
                div()
                    .px_2()
                    .py_1()
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_xs()
                    .child(div().text_color(c(t.text_2)).child(h.title.clone()))
                    .child(div().text_color(c(color)).child(dot)),
            );
        }

        div()
            .w(px(layout::SIDEBAR_WIDTH_PX))
            .h_full()
            .bg(c(t.sidebar))
            .border_r_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .justify_between()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .id("new-chat-btn")
                            .px_3()
                            .py_2()
                            .rounded(px(8.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line_strong))
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(t.text))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.active_section = NavSection::Chat;
                                this.state.pending_rewind_plan = None;
                                let _ = this.cmd_tx.send(DaemonCommand::NewChat {
                                    project: this.state.active_project.clone(),
                                    harness: this.state.session_harness,
                                });
                                cx.notify();
                            }))
                            .child("+ New chat"),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(nav_row("nav-chat", "✦ Chat & Worktrees", NavSection::Chat))
                            .child(nav_row("nav-mcp", "◈ MCP Workbench", NavSection::Mcp))
                            .child(nav_row("nav-lib", "○ Library & Memory", NavSection::Library)),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .px_2()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text_3))
                                    .child("PROJECTS & WORKTREES"),
                            )
                            .child(projects_box),
                    )
                    .when(!self.state.sessions.is_empty(), |el| {
                        el.child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .px_2()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text_3))
                                        .child("RECENT CHATS"),
                                )
                                .child(sessions_box),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .px_2()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text_3))
                                    .child("HOSTED CLI HARNESSES"),
                            )
                            .child(harnesses_box),
                    ),
            )
            .child(
                div()
                    .pt_2()
                    .border_t_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child(format!(
                        "{} · {}",
                        self.state.daemon_url,
                        if self.state.daemon_authenticated {
                            "authenticated"
                        } else {
                            "unauthenticated"
                        }
                    )),
            )
    }

    fn render_main_content(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        match self.state.active_section {
            NavSection::Chat => self.render_chat_column(t, cx),
            NavSection::Mcp => self.render_mcp_workbench(t, cx),
            NavSection::Library => self.render_library_view(t),
        }
    }

    fn render_chat_column(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut msg_list = div().flex().flex_col().gap_4().w_full();
        for msg in &self.state.messages {
            match msg.role {
                ChatRole::User => {
                    msg_list = msg_list.child(
                        div()
                            .w_full()
                            .flex()
                            .justify_end()
                            .child(
                                div()
                                    .max_w(px(540.0))
                                    .px_4()
                                    .py_2()
                                    .rounded(px(14.0))
                                    .bg(c(t.surface_2))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_sm()
                                    .text_color(c(t.text))
                                    .child(msg.content.clone()),
                            ),
                    );
                }
                ChatRole::Assistant | ChatRole::System => {
                    let harness_tag = msg
                        .harness
                        .map(|h| format!(" · {}", h.display_name()))
                        .unwrap_or_default();
                    msg_list = msg_list.child(
                        div()
                            .w_full()
                            .flex()
                            .gap_3()
                            .child(div().text_sm().text_color(c(t.accent)).child(glyphs::SPARK))
                            .child(
                                div()
                                    .flex_1()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(c(t.text_3))
                                            .child(format!("GoodVibes{harness_tag}")),
                                    )
                                    .child(render_markdown_content(&msg.content, t)),
                            ),
                    );
                }
            }
        }

        // Live SSE streaming assistant reply
        if let Some(streaming) = &self.state.streaming_assistant {
            let display = if streaming.is_empty() {
                "Thinking…".to_string()
            } else {
                streaming.clone()
            };
            msg_list = msg_list.child(
                div()
                    .w_full()
                    .flex()
                    .gap_3()
                    .child(div().text_sm().text_color(c(t.accent_2)).child(glyphs::ACTIVE))
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.accent))
                                    .child(format!(
                                        "Streaming · {}",
                                        self.state.session_harness.display_name()
                                    )),
                            )
                            .child(render_markdown_content(&display, t)),
                    ),
            );
        }

        // Inline AskCard for the first pending approval
        let inline_ask = self.state.approvals.first().map(|item| {
            let id_once = item.id.clone();
            let id_always = item.id.clone();
            let id_deny = item.id.clone();
            let rev = item.revision;
            div()
                .w_full()
                .p_3()
                .rounded(px(12.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.warn))
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.warn))
                        .child(format!(
                            "{} Approval needed · {}",
                            glyphs::WARN,
                            item.tool_name()
                        )),
                )
                .child(
                    div()
                        .text_xs()
                        .text_color(c(t.text_2))
                        .child(item.display_summary()),
                )
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(
                            div()
                                .id("inline-approve-once")
                                .px_2()
                                .py_1()
                                .rounded(px(7.0))
                                .bg(c(t.ok_soft))
                                .border_1()
                                .border_color(c(t.ok))
                                .text_xs()
                                .text_color(c(t.ok))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                        id: id_once.clone(),
                                        expected_revision: rev,
                                        remember: false,
                                    });
                                }))
                                .child("Yes once"),
                        )
                        .child(
                            div()
                                .id("inline-approve-always")
                                .px_2()
                                .py_1()
                                .rounded(px(7.0))
                                .bg(c(t.accent_soft))
                                .border_1()
                                .border_color(c(t.accent))
                                .text_xs()
                                .text_color(c(t.accent))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                        id: id_always.clone(),
                                        expected_revision: rev,
                                        remember: true,
                                    });
                                }))
                                .child("Always"),
                        )
                        .child(
                            div()
                                .id("inline-deny")
                                .px_2()
                                .py_1()
                                .rounded(px(7.0))
                                .bg(c(t.bad_soft))
                                .border_1()
                                .border_color(c(t.bad))
                                .text_xs()
                                .text_color(c(t.bad))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, _| {
                                    let _ = this.cmd_tx.send(DaemonCommand::DenyItem {
                                        id: id_deny.clone(),
                                        expected_revision: rev,
                                    });
                                }))
                                .child("No"),
                        ),
                )
        });

        // Session harness selector chips
        let mut session_chips = div().flex().flex_wrap().gap_1();
        for (idx, h) in self.state.harnesses.iter().enumerate() {
            let selected = self.state.session_harness == h.id;
            let harness_id = h.id;
            session_chips = session_chips.child(
                div()
                    .id(("session-harness", idx))
                    .px_2()
                    .py_1()
                    .rounded(px(7.0))
                    .bg(c(if selected { t.accent_soft } else { t.surface_2 }))
                    .border_1()
                    .border_color(c(if selected { t.accent } else { t.line }))
                    .text_xs()
                    .text_color(c(if selected {
                        t.accent
                    } else if h.available {
                        t.text_2
                    } else {
                        t.text_3
                    }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.session_harness = harness_id;
                        let _ = this.cmd_tx.send(DaemonCommand::SelectSessionHarness {
                            session_id: this.state.active_session_id.clone(),
                            harness: harness_id,
                        });
                        cx.notify();
                    }))
                    .child(h.title.clone()),
            );
        }

        // Fleet worker harness selector chips (`agents.harness`)
        let mut fleet_chips = div().flex().flex_wrap().gap_1();
        for (idx, h) in self.state.harnesses.iter().enumerate() {
            let selected = self.state.fleet_harness == h.id;
            let harness_id = h.id;
            fleet_chips = fleet_chips.child(
                div()
                    .id(("fleet-harness", idx))
                    .px_2()
                    .py_1()
                    .rounded(px(7.0))
                    .bg(c(if selected { t.ok_soft } else { t.surface_2 }))
                    .border_1()
                    .border_color(c(if selected { t.ok } else { t.line }))
                    .text_xs()
                    .text_color(c(if selected {
                        t.ok
                    } else if h.available {
                        t.text_2
                    } else {
                        t.text_3
                    }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.fleet_harness = harness_id;
                        let _ = this.cmd_tx.send(DaemonCommand::SelectFleetHarness(harness_id));
                        cx.notify();
                    }))
                    .child(h.title.clone()),
            );
        }

        let (composer_text, is_placeholder) = self.composer_buf.display_with_caret(
            "Ask anything, paste code, or press Enter to send (Shift+Enter for newline)…",
            self.active_input == ActiveInput::Composer,
        );

        let model_label = self
            .state
            .current_model
            .clone()
            .unwrap_or_else(|| "Model".to_string());

        let notice_bar = self.state.status_notice.as_ref().map(|notice| {
            div()
                .w_full()
                .px_3()
                .py_2()
                .rounded(px(8.0))
                .bg(c(t.info_soft))
                .border_1()
                .border_color(c(t.line))
                .text_xs()
                .text_color(c(t.info))
                .child(notice.clone())
        });

        let error_bar = if self.state.daemon_connection == DaemonConnectionState::Unreachable {
            let err_text = self
                .state
                .daemon_error
                .clone()
                .unwrap_or_else(|| "goodvibes-daemon is not responding on localhost.".into());
            Some(
                div()
                    .w_full()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.bad_soft))
                    .border_1()
                    .border_color(c(t.bad))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.bad))
                                    .child(format!(
                                        "{} Local daemon unreachable (drafts & comments preserved)",
                                        glyphs::WARN
                                    )),
                            )
                            .child(div().text_xs().text_color(c(t.text_2)).child(err_text)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id("start-local-daemon")
                                    .px_2()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.accent))
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.canvas))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::StartLocalDaemon);
                                    }))
                                    .child("Start local daemon"),
                            )
                            .child(
                                div()
                                    .id("retry-daemon")
                                    .px_2()
                                    .py_1()
                                    .rounded(px(7.0))
                                    .bg(c(t.surface))
                                    .border_1()
                                    .border_color(c(t.line))
                                    .text_xs()
                                    .text_color(c(t.text_2))
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        let _ = this.cmd_tx.send(DaemonCommand::RefreshNow {
                                            active_project: this.state.active_project.clone(),
                                            active_session_id: this.state.active_session_id.clone(),
                                        });
                                    }))
                                    .child("Retry"),
                            ),
                    ),
            )
        } else {
            self.state.daemon_error.as_ref().map(|err| {
                div()
                    .w_full()
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(t.bad_soft))
                    .border_1()
                    .border_color(c(t.bad))
                    .text_xs()
                    .text_color(c(t.bad))
                    .child(format!("{} {err}", glyphs::WARN))
            })
        };

        div()
            .flex_1()
            .h_full()
            .bg(c(t.canvas))
            .flex()
            .flex_col()
            .items_center()
            .justify_between()
            .p_5()
            .child(
                div()
                    .id("chat-scroll-pane")
                    .w_full()
                    .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_4()
                    .children(error_bar)
                    .children(notice_bar)
                    .child(msg_list)
                    .children(inline_ask),
            )
            .child(
                div()
                    .w_full()
                    .max_w(px(layout::READING_COLUMN_MAX_WIDTH_PX))
                    .p_4()
                    .rounded(px(18.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::Composer {
                        t.accent
                    } else {
                        t.line_strong
                    }))
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .id("composer-input")
                            .min_h(px(42.0))
                            .w_full()
                            .px_3()
                            .py_2()
                            .rounded(px(10.0))
                            .bg(c(t.code))
                            .border_1()
                            .border_color(c(t.line))
                            .text_sm()
                            .text_color(c(if is_placeholder { t.text_3 } else { t.text }))
                            .cursor_text()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.active_input = ActiveInput::Composer;
                                window.focus(&this.focus_handle, cx);
                                cx.notify();
                            }))
                            .child(composer_text),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id("model-picker-toggle")
                                            .px_2()
                                            .py_1()
                                            .rounded(px(7.0))
                                            .bg(c(t.surface_2))
                                            .border_1()
                                            .border_color(c(t.line))
                                            .text_xs()
                                            .text_color(c(t.text_2))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.state.model_picker_open =
                                                    !this.state.model_picker_open;
                                                cx.notify();
                                            }))
                                            .child(format!("{model_label} ▾")),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .when(
                                        self.state.is_turn_in_flight
                                            && self.state.active_session_id.is_some(),
                                        |el| {
                                            let sid = self
                                                .state
                                                .active_session_id
                                                .clone()
                                                .unwrap_or_default();
                                            el.child(
                                                div()
                                                    .id("cancel-turn-btn")
                                                    .px_3()
                                                    .py_1()
                                                    .rounded(px(999.0))
                                                    .bg(c(t.bad_soft))
                                                    .border_1()
                                                    .border_color(c(t.bad))
                                                    .text_xs()
                                                    .text_color(c(t.bad))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(move |this, _, _, _| {
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::CancelTurn {
                                                                session_id: sid.clone(),
                                                            },
                                                        );
                                                    }))
                                                    .child("Stop"),
                                            )
                                        },
                                    )
                                    .child(
                                        div()
                                            .id("send-chat-btn")
                                            .px_3()
                                            .py_1()
                                            .rounded(px(999.0))
                                            .bg(c(t.primary_bg))
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(c(t.primary_fg))
                                            .cursor_pointer()
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                let prompt =
                                                    std::mem::take(&mut this.composer_buf.value);
                                                this.composer_buf.cursor = 0;
                                                this.submit_chat_prompt(prompt, cx);
                                            }))
                                            .child("Send ↑"),
                                    ),
                            ),
                    )
                    .when(self.state.model_picker_open, |el| {
                        let mut list = div()
                            .p_2()
                            .rounded(px(8.0))
                            .bg(c(t.code))
                            .border_1()
                            .border_color(c(t.line_strong))
                            .flex()
                            .flex_wrap()
                            .gap_1();
                        for (idx, m) in self.state.models.iter().take(18).enumerate() {
                            let qid = m.qualified_id();
                            let label = m.label();
                            let active = self.state.current_model.as_deref() == Some(qid.as_str());
                            list = list.child(
                                div()
                                    .id(("pick-model", idx))
                                    .px_2()
                                    .py_1()
                                    .rounded(px(6.0))
                                    .bg(c(if active { t.accent_soft } else { t.surface }))
                                    .border_1()
                                    .border_color(c(if active { t.accent } else { t.line }))
                                    .text_xs()
                                    .text_color(c(if active { t.accent } else { t.text_2 }))
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.state.current_model = Some(qid.clone());
                                        this.state.model_picker_open = false;
                                        let _ = this
                                            .cmd_tx
                                            .send(DaemonCommand::SelectModel(qid.clone()));
                                        cx.notify();
                                    }))
                                    .child(label),
                            );
                        }
                        el.child(list)
                    })
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.text_3))
                                    .child("Session Harness (interactive + mid-thread handoff)"),
                            )
                            .child(session_chips),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.text_3))
                                    .child("Fleet & Contract Worker Harness (agents.harness)"),
                            )
                            .child(fleet_chips),
                    ),
            )
    }

    fn render_mcp_workbench(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut servers_list = div().flex().flex_col().gap_2();
        if self.state.mcp_servers.is_empty() {
            servers_list = servers_list.child(
                div()
                    .p_3()
                    .rounded(px(8.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No MCP servers configured on daemon."),
            );
        } else {
            for s in &self.state.mcp_servers {
                servers_list = servers_list.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(s.name.clone()),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_3))
                                        .child(format!(
                                            "{} · trust: {}",
                                            s.transport.as_deref().unwrap_or("stdio"),
                                            s.trust.as_deref().unwrap_or("constrained")
                                        )),
                                ),
                        )
                        .child(
                            div()
                                .px_2()
                                .py_1()
                                .rounded(px(6.0))
                                .bg(c(if s.is_healthy() { t.ok_soft } else { t.bad_soft }))
                                .text_xs()
                                .text_color(c(if s.is_healthy() { t.ok } else { t.bad }))
                                .child(s.display_status()),
                        ),
                );
            }
        }

        let mut drifted_list = div().flex().flex_col().gap_2();
        for (idx, d) in self.state.mcp_drifted.iter().enumerate() {
            let server_name = d.server.clone();
            drifted_list = drifted_list.child(
                div()
                    .p_3()
                    .rounded(px(10.0))
                    .bg(c(t.warn_soft))
                    .border_1()
                    .border_color(c(t.warn))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(t.warn))
                                    .child(format!(
                                        "{} Schema drift: {}:{}",
                                        glyphs::WARN,
                                        d.server,
                                        d.tool_name
                                    )),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.text_2))
                                    .child(d.reason.clone().unwrap_or_else(|| "Tool schema changed".into())),
                            ),
                    )
                    .child(
                        div()
                            .id(("repin-mcp", idx))
                            .px_2()
                            .py_1()
                            .rounded(px(7.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.warn))
                            .text_xs()
                            .text_color(c(t.warn))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, _| {
                                let _ = this
                                    .cmd_tx
                                    .send(DaemonCommand::RepinMcpServer(server_name.clone()));
                            }))
                            .child("Approve & Repin"),
                    ),
            );
        }

        div()
            .flex_1()
            .h_full()
            .bg(c(t.canvas))
            .p_6()
            .flex()
            .flex_col()
            .gap_4()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
                    .child("MCP Workbench & Tool Pinning"),
            )
            .child(
                div()
                    .id("mcp-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .when(!self.state.mcp_drifted.is_empty(), |el| {
                        el.child(drifted_list)
                    })
                    .child(servers_list),
            )
    }

    fn render_library_view(&self, t: ThemeTokens) -> Div {
        let mut records = div().flex().flex_col().gap_2();
        if self.state.memory_records.is_empty() {
            records = records.child(
                div()
                    .p_3()
                    .rounded(px(8.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No memory records loaded from daemon."),
            );
        } else {
            for rec in self.state.memory_records.iter().take(25) {
                records = records.child(
                    div()
                        .p_3()
                        .rounded(px(10.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.accent))
                                .child(
                                    rec.title
                                        .clone()
                                        .or_else(|| rec.class.clone())
                                        .unwrap_or_else(|| rec.id.clone()),
                                ),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_2))
                                .child(rec.content.clone().unwrap_or_default()),
                        ),
                );
            }
        }

        div()
            .flex_1()
            .h_full()
            .bg(c(t.canvas))
            .p_6()
            .flex()
            .flex_col()
            .gap_4()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text))
                    .child("Library & Memory Spine"),
            )
            .child(
                div()
                    .id("library-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(records),
            )
    }

    fn render_right_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Option<Div> {
        match self.state.right_panel {
            RightPanel::None => None,
            RightPanel::Fleet => Some(self.render_fleet_drawer(t, cx)),
            RightPanel::Diff => Some(self.render_diff_drawer(t, cx)),
            RightPanel::Approvals => Some(self.render_approvals_drawer(t, cx)),
            RightPanel::Terminal => Some(self.render_terminal_drawer(t, cx)),
        }
    }

    fn render_fleet_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let rows = self.state.fleet_tree_rows();
        let mut list = div().flex().flex_col().gap_2();
        if rows.is_empty() {
            list = list.child(
                div()
                    .p_3()
                    .rounded(px(8.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No active fleet contracts, agents, or observed CLI sessions."),
            );
        } else {
            for (idx, row) in rows.iter().take(40).enumerate() {
                let indent = px((row.depth as f32) * 14.0);
                let (state_glyph, state_color) = match row.node.state.as_str() {
                    "done" | "completed" => (glyphs::SUCCESS, t.ok),
                    "failed" | "killed" | "cancelled" => (glyphs::FAILURE, t.bad),
                    "awaiting-approval" | "needs-input" => (glyphs::WARN, t.warn),
                    "idle" | "queued" => (glyphs::IDLE, t.text_3),
                    _ => (glyphs::ACTIVE, t.accent),
                };
                let provider_badge = row
                    .node
                    .provider
                    .clone()
                    .or_else(|| row.node.model.clone())
                    .unwrap_or_else(|| row.node.kind.clone());
                let activity_line = row
                    .node
                    .current_activity
                    .as_ref()
                    .map(|a| a.text.clone())
                    .unwrap_or_else(|| row.node.task.clone());
                let node_id_stop = row.node.id.clone();
                let node_id_steer = row.node.id.clone();
                let killable = row.node.capabilities.killable;
                let steerable = row.node.capabilities.steerable;

                list = list.child(
                    div()
                        .ml(indent)
                        .p_2()
                        .rounded(px(8.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(c(t.text))
                                        .child(format!("{state_glyph} {}", row.node.label)),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_1()
                                        .child(
                                            div()
                                                .px_1()
                                                .rounded(px(5.0))
                                                .bg(c(t.surface_2))
                                                .text_xs()
                                                .text_color(c(state_color))
                                                .child(provider_badge),
                                        )
                                        .when(steerable, |el| {
                                            el.child(
                                                div()
                                                    .id(("steer-node", idx))
                                                    .px_1()
                                                    .rounded(px(5.0))
                                                    .bg(c(t.accent_soft))
                                                    .text_xs()
                                                    .text_color(c(t.accent))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.steer_target_id =
                                                                Some(node_id_steer.clone());
                                                            this.steer_buf.clear();
                                                            this.active_input =
                                                                ActiveInput::FleetSteer;
                                                            window.focus(&this.focus_handle, cx);
                                                            cx.notify();
                                                        },
                                                    ))
                                                    .child("Steer"),
                                            )
                                        })
                                        .when(killable, |el| {
                                            el.child(
                                                div()
                                                    .id(("stop-node", idx))
                                                    .px_1()
                                                    .rounded(px(5.0))
                                                    .bg(c(t.bad_soft))
                                                    .text_xs()
                                                    .text_color(c(t.bad))
                                                    .cursor_pointer()
                                                    .on_click(cx.listener(move |this, _, _, _| {
                                                        let _ = this.cmd_tx.send(
                                                            DaemonCommand::StopFleetNode(
                                                                node_id_stop.clone(),
                                                            ),
                                                        );
                                                    }))
                                                    .child("Stop"),
                                            )
                                        }),
                                ),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(activity_line),
                        ),
                );
            }
        }

        let steer_box = self.steer_target_id.as_ref().map(|target| {
            let (text, is_ph) = self.steer_buf.display_with_caret(
                "Type steering instruction and press Enter…",
                self.active_input == ActiveInput::FleetSteer,
            );
            div()
                .p_2()
                .rounded(px(8.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.accent))
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    div()
                        .text_xs()
                        .text_color(c(t.accent))
                        .child(format!("Steering {target} (Esc to cancel)")),
                )
                .child(
                    div()
                        .id("fleet-steer-input")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.code))
                        .text_xs()
                        .text_color(c(if is_ph { t.text_3 } else { t.text }))
                        .cursor_text()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.active_input = ActiveInput::FleetSteer;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(text),
                )
        });

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("FLEET PROCESS TREE"),
                    )
                    .child(
                        div()
                            .id("clean-fleet")
                            .px_2()
                            .py_1()
                            .rounded(px(6.0))
                            .bg(c(t.surface))
                            .border_1()
                            .border_color(c(t.line))
                            .text_xs()
                            .text_color(c(t.text_2))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, _| {
                                let _ = this.cmd_tx.send(DaemonCommand::CleanFleet);
                            }))
                            .child("Clean finished"),
                    ),
            )
            .children(steer_box)
            .child(
                div()
                    .id("fleet-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list),
            )
    }

    fn render_diff_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut files_col = div().flex().flex_col().gap_3();
        if self.state.diff_files.is_empty() {
            files_col = files_col.child(
                div()
                    .p_3()
                    .rounded(px(8.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("Working tree is clean (no uncommitted diff)."),
            );
        } else {
            for (f_idx, file) in self.state.diff_files.iter().take(12).enumerate() {
                let mut hunk_box = div()
                    .p_2()
                    .rounded(px(8.0))
                    .bg(c(t.code))
                    .border_1()
                    .border_color(c(t.line))
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(t.text))
                                    .child(file.path.clone()),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(c(t.ok))
                                    .child(format!("+{} -{}", file.additions, file.deletions)),
                            ),
                    );

                for (h_idx, hunk) in file.hunks.iter().take(4).enumerate() {
                    hunk_box = hunk_box.child(
                        div()
                            .text_xs()
                            .text_color(c(t.text_3))
                            .child(hunk.header.clone()),
                    );
                    for (l_idx, line) in hunk.lines.iter().take(18).enumerate() {
                        let (prefix, color) = match line.kind {
                            DiffLineKind::Add => ("+", t.ok),
                            DiffLineKind::Remove => ("-", t.bad),
                            DiffLineKind::Context => (" ", t.text_2),
                        };
                        let line_num = line.new_line.or(line.old_line).unwrap_or(1);
                        let file_path = file.path.clone();
                        hunk_box = hunk_box.child(
                            div()
                                .id(("diff-line", f_idx * 10000 + h_idx * 100 + l_idx))
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .text_xs()
                                .text_color(c(color))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.state.commenting_target =
                                        Some((file_path.clone(), line_num));
                                    this.diff_comment_buf.clear();
                                    this.active_input = ActiveInput::DiffComment;
                                    window.focus(&this.focus_handle, cx);
                                    cx.notify();
                                }))
                                .child(format!("{line_num:>4} {prefix} {}", line.text)),
                        );
                    }
                }
                files_col = files_col.child(hunk_box);
            }
        }

        let comment_input = self.state.commenting_target.as_ref().map(|(path, ln)| {
            let (text, is_ph) = self.diff_comment_buf.display_with_caret(
                "Add review comment and press Enter…",
                self.active_input == ActiveInput::DiffComment,
            );
            div()
                .p_2()
                .rounded(px(8.0))
                .bg(c(t.surface))
                .border_1()
                .border_color(c(t.accent))
                .flex()
                .flex_col()
                .gap_1()
                .child(
                    div()
                        .text_xs()
                        .text_color(c(t.accent))
                        .child(format!("Comment on {path}:{ln}")),
                )
                .child(
                    div()
                        .id("diff-comment-input")
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.code))
                        .text_xs()
                        .text_color(c(if is_ph { t.text_3 } else { t.text }))
                        .cursor_text()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.active_input = ActiveInput::DiffComment;
                            window.focus(&this.focus_handle, cx);
                            cx.notify();
                        }))
                        .child(text),
                )
        });

        let rewind_preview = self.state.pending_rewind_plan.as_ref().map(|plan| {
            let sid = plan.session_id.clone();
            let scope = plan.scope.clone();
            let token = plan.token.clone();
            let files_summary = plan
                .files
                .as_ref()
                .map(|f| format!("{} files", f.affected_file_count))
                .unwrap_or_else(|| "files n/a".into());
            let conv_summary = plan
                .conversation
                .as_ref()
                .map(|cv| format!("{} msgs dropped", cv.messages_to_drop))
                .unwrap_or_else(|| "conversation n/a".into());
            let warnings = plan.warnings.join(" · ");
            div()
                .p_2()
                .rounded(px(8.0))
                .bg(c(t.warn_soft))
                .border_1()
                .border_color(c(t.warn))
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(c(t.warn))
                        .child(format!(
                            "{} Confirm Rewind ({}) · {files_summary} · {conv_summary}",
                            glyphs::WARN,
                            plan.scope
                        )),
                )
                .when(!warnings.is_empty(), |el| {
                    el.child(div().text_xs().text_color(c(t.text_2)).child(warnings))
                })
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(
                            div()
                                .id("confirm-rewind")
                                .px_2()
                                .py_1()
                                .rounded(px(6.0))
                                .bg(c(t.warn))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(c(t.canvas))
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.pending_rewind_plan = None;
                                    let _ = this.cmd_tx.send(DaemonCommand::ApplyRewind {
                                        session_id: sid.clone(),
                                        scope: scope.clone(),
                                        confirm_token: token.clone(),
                                    });
                                    cx.notify();
                                }))
                                .child("Confirm Rewind"),
                        )
                        .child(
                            div()
                                .id("cancel-rewind")
                                .px_2()
                                .py_1()
                                .rounded(px(6.0))
                                .bg(c(t.surface))
                                .border_1()
                                .border_color(c(t.line))
                                .text_xs()
                                .text_color(c(t.text_2))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.pending_rewind_plan = None;
                                    cx.notify();
                                }))
                                .child("Cancel"),
                        ),
                )
        });

        let mut checkpoints_section = div().flex().flex_col().gap_1();
        if !self.state.checkpoints.is_empty() {
            checkpoints_section = checkpoints_section.child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_3))
                    .child(format!("CHECKPOINTS ({})", self.state.checkpoints.len())),
            );
            for cp in self.state.checkpoints.iter().take(4) {
                checkpoints_section = checkpoints_section.child(
                    div()
                        .px_2()
                        .py_1()
                        .rounded(px(6.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.line))
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_xs()
                        .text_color(c(t.text_2))
                        .child(if cp.label.is_empty() {
                            cp.id.clone()
                        } else {
                            cp.label.clone()
                        })
                        .child(
                            div()
                                .text_color(c(t.text_3))
                                .child(cp.kind.clone()),
                        ),
                );
            }
        }

        let can_rewind = self.state.active_session_id.is_some();
        let comment_count = self.state.review_comments.len();
        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child(format!("DIFF MULTIBUFFER ({} files)", self.state.diff_files.len())),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1()
                            .when(can_rewind, |el| {
                                el.child(
                                    div()
                                        .id("preview-rewind-btn")
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface))
                                        .border_1()
                                        .border_color(c(t.line))
                                        .text_xs()
                                        .text_color(c(t.text_2))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, _| {
                                            if let Some(sid) = this.state.active_session_id.clone() {
                                                let _ = this.cmd_tx.send(DaemonCommand::PreviewRewind {
                                                    session_id: sid,
                                                    scope: "both".to_string(),
                                                });
                                            }
                                        }))
                                        .child("Rewind…"),
                                )
                            })
                            .when(comment_count > 0, |el| {
                                el.child(
                                    div()
                                        .id("send-review-comments")
                                        .px_2()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.accent_soft))
                                        .border_1()
                                        .border_color(c(t.accent))
                                        .text_xs()
                                        .text_color(c(t.accent))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            let comments =
                                                std::mem::take(&mut this.state.review_comments);
                                            let prompt = format_review_comments_prompt(&comments);
                                            this.submit_chat_prompt(prompt, cx);
                                        }))
                                        .child(format!("Send {comment_count} comments")),
                                )
                            }),
                    ),
            )
            .children(rewind_preview)
            .children(comment_input)
            .child(
                div()
                    .id("diff-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(files_col)
                    .when(!self.state.checkpoints.is_empty(), |el| {
                        el.child(checkpoints_section)
                    }),
            )
    }

    fn render_approvals_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut list = div().flex().flex_col().gap_2();
        if self.state.approvals.is_empty() {
            list = list.child(
                div()
                    .p_3()
                    .rounded(px(8.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(t.line))
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("No pending approvals."),
            );
        } else {
            for (idx, item) in self.state.approvals.iter().enumerate() {
                let id_once = item.id.clone();
                let id_always = item.id.clone();
                let id_deny = item.id.clone();
                let rev = item.revision;
                list = list.child(
                    div()
                        .p_3()
                        .rounded(px(8.0))
                        .bg(c(t.surface))
                        .border_1()
                        .border_color(c(t.warn))
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(t.warn))
                                .child(format!(
                                    "{} {}",
                                    glyphs::WARN,
                                    item.tool_name()
                                )),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_2))
                                .child(item.display_summary()),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    div()
                                        .id(("approve-once", idx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.ok_soft))
                                        .text_xs()
                                        .text_color(c(t.ok))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                                id: id_once.clone(),
                                                expected_revision: rev,
                                                remember: false,
                                            });
                                        }))
                                        .child("Yes once"),
                                )
                                .child(
                                    div()
                                        .id(("approve-always", idx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.accent_soft))
                                        .text_xs()
                                        .text_color(c(t.accent))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(DaemonCommand::ApproveItem {
                                                id: id_always.clone(),
                                                expected_revision: rev,
                                                remember: true,
                                            });
                                        }))
                                        .child("Always"),
                                )
                                .child(
                                    div()
                                        .id(("deny-item", idx))
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.bad_soft))
                                        .text_xs()
                                        .text_color(c(t.bad))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, _, _| {
                                            let _ = this.cmd_tx.send(DaemonCommand::DenyItem {
                                                id: id_deny.clone(),
                                                expected_revision: rev,
                                            });
                                        }))
                                        .child("No"),
                                ),
                        ),
                );
            }
        }

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(c(t.text_2))
                    .child("WAITING FOR YOU"),
            )
            .child(
                div()
                    .id("approvals-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .child(list),
            )
    }

    fn render_terminal_drawer(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Div {
        let mut lines_box = div()
            .id("terminal-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .w_full()
            .p_3()
            .rounded(px(8.0))
            .bg(c(t.code))
            .border_1()
            .border_color(c(t.line))
            .flex()
            .flex_col()
            .gap_1();

        if let Some(err) = &self.pty_error {
            lines_box = lines_box.child(div().text_xs().text_color(c(t.bad)).child(err.clone()));
        } else if self.pty_lines.is_empty() {
            lines_box = lines_box.child(
                div()
                    .text_xs()
                    .text_color(c(t.text_3))
                    .child("PTY shell starting…"),
            );
        } else {
            for line in self.pty_lines.iter().rev().take(30).rev() {
                lines_box = lines_box.child(
                    div()
                        .text_xs()
                        .text_color(c(t.text_2))
                        .child(if line.is_empty() { " ".to_string() } else { line.clone() }),
                );
            }
        }

        let (cmd_text, is_ph) = self.terminal_buf.display_with_caret(
            "$ Type shell command and press Enter…",
            self.active_input == ActiveInput::Terminal,
        );

        div()
            .w(px(layout::FLEET_DRAWER_WIDTH_PX))
            .h_full()
            .bg(c(t.sidebar))
            .border_l_1()
            .border_color(c(t.line))
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(t.text_2))
                            .child("EMBEDDED PTY TERMINAL"),
                    )
                    .child(
                        div()
                            .id("send-pty-to-agent")
                            .px_2()
                            .py_1()
                            .rounded(px(6.0))
                            .bg(c(t.accent_soft))
                            .border_1()
                            .border_color(c(t.accent))
                            .text_xs()
                            .text_color(c(t.accent))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                if let Some(pty) = &this.pty {
                                    let tail = pty.format_tail_for_agent(40);
                                    this.composer_buf.set(tail);
                                    this.active_input = ActiveInput::Composer;
                                    this.state.status_notice =
                                        Some("Attached terminal output to composer.".into());
                                    cx.notify();
                                }
                            }))
                            .child("Send output to agent"),
                    ),
            )
            .child(lines_box)
            .child(
                div()
                    .id("pty-input")
                    .px_3()
                    .py_2()
                    .rounded(px(8.0))
                    .bg(c(t.surface))
                    .border_1()
                    .border_color(c(if self.active_input == ActiveInput::Terminal {
                        t.accent
                    } else {
                        t.line
                    }))
                    .text_xs()
                    .text_color(c(if is_ph { t.text_3 } else { t.text }))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.active_input = ActiveInput::Terminal;
                        window.focus(&this.focus_handle, cx);
                        cx.notify();
                    }))
                    .child(cmd_text),
            )
    }

    fn render_command_palette(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Option<Div> {
        if !self.state.command_palette_open {
            return None;
        }
        let (query_text, is_ph) = self.palette_buf.display_with_caret(
            "Jump to Fleet, Diff, Terminal, MCP, Library, Settings, Theme, New chat…",
            self.active_input == ActiveInput::CommandPalette,
        );
        let commands = filtered_palette_commands(&self.palette_buf.value);

        let mut items = div().flex().flex_col().gap_1();
        for (idx, (cmd_id, title, desc)) in commands.into_iter().enumerate() {
            items = items.child(
                div()
                    .id(("pal-item", idx))
                    .px_3()
                    .py_2()
                    .rounded(px(7.0))
                    .bg(c(t.surface))
                    .border_l_2()
                    .border_color(c(t.accent))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.execute_palette_command(cmd_id, cx);
                    }))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_xs().text_color(c(t.text)).child(title))
                    .child(div().text_xs().text_color(c(t.text_3)).child(desc)),
            );
        }

        Some(
            div()
                .absolute()
                .inset_0()
                .bg(c(t.scrim))
                .flex()
                .items_start()
                .justify_center()
                .pt_12()
                .child(
                    div()
                        .w(px(640.0))
                        .p_4()
                        .rounded(px(16.0))
                        .bg(c(t.glass))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .flex()
                        .flex_col()
                        .gap_3()
                        .child(
                            div()
                                .px_3()
                                .py_2()
                                .rounded(px(8.0))
                                .bg(c(t.code))
                                .border_1()
                                .border_color(c(t.accent))
                                .text_sm()
                                .text_color(c(if is_ph { t.text_3 } else { t.text }))
                                .child(query_text),
                        )
                        .child(items),
                ),
        )
    }

    fn render_settings_modal(&self, t: ThemeTokens, cx: &mut Context<Self>) -> Option<Div> {
        if !self.state.settings_open {
            return None;
        }
        let modes = ["ask-me", "jev-decides", "yolo", "plan", "just-vibes"];
        let mut perm_chips = div().flex().flex_wrap().gap_1();
        for (idx, mode) in modes.iter().enumerate() {
            let active = self.state.permission_mode == *mode;
            let m_str = (*mode).to_string();
            perm_chips = perm_chips.child(
                div()
                    .id(("perm-mode", idx))
                    .px_2()
                    .py_1()
                    .rounded(px(7.0))
                    .bg(c(if active { t.accent_soft } else { t.surface_2 }))
                    .border_1()
                    .border_color(c(if active { t.accent } else { t.line }))
                    .text_xs()
                    .text_color(c(if active { t.accent } else { t.text_2 }))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.permission_mode = m_str.clone();
                        let _ = this
                            .cmd_tx
                            .send(DaemonCommand::SetPermissionMode(m_str.clone()));
                        cx.notify();
                    }))
                    .child(*mode),
            );
        }

        Some(
            div()
                .absolute()
                .inset_0()
                .bg(c(t.scrim))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .w(px(620.0))
                        .p_5()
                        .rounded(px(16.0))
                        .bg(c(t.glass))
                        .border_1()
                        .border_color(c(t.line_strong))
                        .flex()
                        .flex_col()
                        .gap_4()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_base()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(t.text))
                                        .child("GoodVibes Desktop Settings"),
                                )
                                .child(
                                    div()
                                        .id("close-settings")
                                        .px_2()
                                        .py_1()
                                        .rounded(px(6.0))
                                        .bg(c(t.surface))
                                        .text_xs()
                                        .text_color(c(t.text_2))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.state.settings_open = false;
                                            cx.notify();
                                        }))
                                        .child("Close"),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(div().text_xs().text_color(c(t.text_2)).child("Appearance Theme"))
                                .child(
                                    div()
                                        .id("settings-theme-cycle")
                                        .px_3()
                                        .py_1()
                                        .rounded(px(7.0))
                                        .bg(c(t.surface_2))
                                        .border_1()
                                        .border_color(c(t.line))
                                        .text_xs()
                                        .text_color(c(t.accent))
                                        .cursor_pointer()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.state.theme_mode = this.state.theme_mode.next();
                                            cx.notify();
                                        }))
                                        .child(self.state.theme_mode.label()),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(c(t.text_2))
                                        .child("Permission Mode (permissions.mode)"),
                                )
                                .child(perm_chips),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(c(t.text_3))
                                .child(format!(
                                    "Daemon: {} · Operator Auth: {}",
                                    self.state.daemon_url,
                                    if self.state.daemon_authenticated {
                                        "loaded from operator-tokens.json / env"
                                    } else {
                                        "missing token (set GOODVIBES_DAEMON_TOKEN)"
                                    }
                                )),
                        ),
                ),
        )
    }
}

impl Render for GoodVibesDesktop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = ThemeTokens::for_mode(self.state.theme_mode);
        let width_px: f32 = window.viewport_size().width.into();
        let collapsed = self.state.is_sidebar_collapsed(width_px);

        div()
            .size_full()
            .relative()
            .bg(c(t.canvas))
            .text_color(c(t.text))
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .flex()
            .flex_col()
            .child(self.render_header(t, cx))
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_hidden()
                    .w_full()
                    .flex()
                    .flex_row()
                    .child(self.render_sidebar(t, collapsed, cx))
                    .child(self.render_main_content(t, cx))
                    .children(self.render_right_drawer(t, cx)),
            )
            .children(self.render_command_palette(t, cx))
            .children(self.render_settings_modal(t, cx))
    }
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let discovered = discover_local_daemon();
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().to_string());

    let initial_state = DesktopState {
        daemon_url: discovered.base_url.to_string(),
        daemon_authenticated: discovered.token.is_some(),
        active_project: cwd.clone(),
        ..Default::default()
    };

    let client = Arc::new(
        DaemonClient::from_discovered(&discovered)
            .expect("failed to initialize daemon HTTP client")
            .with_project(cwd.clone()),
    );
    let (update_tx, update_rx) = mpsc::unbounded_channel();
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    spawn_daemon_worker(client, cwd, update_tx, cmd_rx);

    gpui_platform::application().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(1440.0), px(900.0)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(gpui::TitlebarOptions {
                title: Some(SharedString::from("GoodVibes")),
                ..Default::default()
            }),
            ..Default::default()
        };

        let initial_state = initial_state.clone();
        let mut update_rx = Some(update_rx);
        let cmd_tx = cmd_tx.clone();
        cx.open_window(options, move |window, cx| {
            let rx = update_rx.take().expect("window opened once");
            let view = cx.new(|cx| GoodVibesDesktop::new(cx, initial_state, rx, cmd_tx));
            let handle = view.read(cx).focus_handle.clone();
            window.focus(&handle, cx);
            view
        })
        .expect("failed to open GoodVibes Desktop window");
        cx.activate(true);
    });
}
