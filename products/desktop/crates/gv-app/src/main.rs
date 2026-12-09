//! GoodVibes Desktop — Native Rust + GPUI (`gpui-ce 0.3.0`) desktop app
//! with full GoodVibes WebUI visual & feature parity over `goodvibes-daemon`.

mod app_shell;
mod chat_view;
mod daemon_worker;
mod destinations;
mod drawers_and_modals;
mod text_input;
mod views;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use daemon_worker::{DaemonCommand, DaemonUpdate, spawn_daemon_worker};
use gpui::{
    App, AppContext, Bounds, ClipboardItem, Context, Div, FocusHandle, InteractiveElement,
    IntoElement, KeyDownEvent, ParentElement, Render, ScrollHandle, SharedString, Styled, Window,
    WindowBounds, WindowOptions, div, px, size,
};
use gv_auth::discover_local_daemon;
use gv_client::DaemonClient;
use gv_diff::InlineReviewComment;
use gv_protocol::{ChatMessage, ChatRole};
use gv_pty::EmbeddedPty;
use gv_state::{
    DaemonConnectionState, DesktopState, NavSection, PersonalTab, PlacesTab, RightPanel,
    SettingsPage, WorkTab,
};
use gv_theme::ThemeTokens;
use text_input::{CommandHistory, KeyAction, TextBuffer};
use tokio::sync::mpsc;
use views::c;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ActiveInput {
    Composer,
    FleetSteer,
    DiffComment,
    Terminal,
    CommandPalette,
    ModelSearch,
    RenameSession,
    SessionSearch,
    MemorySearch,
    MemoryAdd,
    KnowledgeQuery,
    CalendarTitle,
    CapabilitySearch,
    SettingsFilter,
    SettingsModelSearch,
    ConfigKey,
    ConfigValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PaletteCommandId {
    NewChat,
    GoWork,
    GoLibrary,
    GoPersonal,
    GoPlaces,
    GoCheckIns,
    GoDevices,
    Fleet,
    Diff,
    Terminal,
    Approvals,
    Settings,
    CycleTheme,
}

const PALETTE_COMMANDS: &[(PaletteCommandId, &str, &str)] = &[
    (PaletteCommandId::NewChat, "New chat", "Start a new companion thread"),
    (PaletteCommandId::GoWork, "Work", "Contracts, agents, sessions, approvals, checkpoints"),
    (PaletteCommandId::GoLibrary, "Library", "Memory spine, knowledge graph, and review"),
    (PaletteCommandId::GoPersonal, "Personal", "Calendar, mail, occasions, and check-ins"),
    (PaletteCommandId::GoPlaces, "Places", "MCP Workbench, capabilities, worktrees, devices"),
    (PaletteCommandId::GoCheckIns, "Proactive Check-ins", "View receipts and run a check-in now"),
    (PaletteCommandId::GoDevices, "Devices & Phone Node", "Paired peers and pairing approvals"),
    (PaletteCommandId::Fleet, "Toggle Fleet Drawer", "Live process tree with steer & stop"),
    (PaletteCommandId::Diff, "Toggle Diff Drawer", "Git diff multibuffer, inline comments, rewind"),
    (PaletteCommandId::Terminal, "Toggle Embedded Terminal", "Native PTY shell in active project"),
    (PaletteCommandId::Approvals, "Toggle Approvals Drawer", "Pending confirmations waiting for you"),
    (PaletteCommandId::Settings, "Settings", "All 12 GoodVibes settings topics & config editor"),
    (PaletteCommandId::CycleTheme, "Switch Theme", "Cycle Dark / Light / Neon"),
];

pub(crate) fn filtered_palette_commands(
    query: &str,
) -> Vec<(PaletteCommandId, &'static str, &'static str)> {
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

pub(crate) struct GoodVibesDesktop {
    pub(crate) state: DesktopState,
    pub(crate) cmd_tx: mpsc::UnboundedSender<DaemonCommand>,
    pub(crate) focus_handle: FocusHandle,
    pub(crate) active_input: ActiveInput,

    pub(crate) composer_buf: TextBuffer,
    pub(crate) composer_history: CommandHistory,
    pub(crate) chat_scroll: ScrollHandle,
    pub(crate) steer_buf: TextBuffer,
    pub(crate) steer_target_id: Option<String>,
    pub(crate) diff_comment_buf: TextBuffer,
    pub(crate) terminal_buf: TextBuffer,
    pub(crate) terminal_history: CommandHistory,
    pub(crate) palette_buf: TextBuffer,
    pub(crate) model_search_buf: TextBuffer,
    pub(crate) rename_buf: TextBuffer,
    pub(crate) session_search_buf: TextBuffer,
    pub(crate) memory_search_buf: TextBuffer,
    pub(crate) memory_add_buf: TextBuffer,
    pub(crate) knowledge_query_buf: TextBuffer,
    pub(crate) calendar_title_buf: TextBuffer,
    pub(crate) cap_search_buf: TextBuffer,
    pub(crate) settings_filter_buf: TextBuffer,
    pub(crate) settings_model_search_buf: TextBuffer,
    pub(crate) config_key_buf: TextBuffer,
    pub(crate) config_val_buf: TextBuffer,

    pub(crate) pty: Option<EmbeddedPty>,
    pub(crate) pty_lines: Vec<String>,
    pub(crate) pty_error: Option<String>,
}

impl GoodVibesDesktop {
    fn new(
        cx: &mut Context<Self>,
        initial_state: DesktopState,
        mut update_rx: mpsc::UnboundedReceiver<DaemonUpdate>,
        cmd_tx: mpsc::UnboundedSender<DaemonCommand>,
    ) -> Self {
        let focus_handle = cx.focus_handle();

        // Pump daemon snapshots, SSE stream deltas, and RPC notices into GPUI.
        cx.spawn(async move |this, cx| {
            while let Some(update) = update_rx.recv().await {
                let ok = this.update(cx, |view, cx| {
                    view.apply_update(update);
                    cx.notify();
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();

        // Refresh embedded PTY scrollback when the terminal drawer is open.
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
            composer_history: CommandHistory::default(),
            chat_scroll: ScrollHandle::new(),
            steer_buf: TextBuffer::new(),
            steer_target_id: None,
            diff_comment_buf: TextBuffer::new(),
            terminal_buf: TextBuffer::new(),
            terminal_history: CommandHistory::default(),
            palette_buf: TextBuffer::new(),
            model_search_buf: TextBuffer::new(),
            rename_buf: TextBuffer::new(),
            session_search_buf: TextBuffer::new(),
            memory_search_buf: TextBuffer::new(),
            memory_add_buf: TextBuffer::new(),
            knowledge_query_buf: TextBuffer::new(),
            calendar_title_buf: TextBuffer::new(),
            cap_search_buf: TextBuffer::new(),
            settings_filter_buf: TextBuffer::new(),
            settings_model_search_buf: TextBuffer::new(),
            config_key_buf: TextBuffer::new(),
            config_val_buf: TextBuffer::new(),
            pty: None,
            pty_lines: Vec::new(),
            pty_error: None,
        }
    }

    fn apply_update(&mut self, update: DaemonUpdate) {
        match update {
            DaemonUpdate::CoreSnapshot(core) => {
                self.state.daemon_connection = DaemonConnectionState::Connected;
                self.state.daemon_status = Some(core.status);
                self.state.daemon_error = None;
                if let Some(list) = core.harnesses {
                    self.state.harnesses = list;
                }
                if let Some(active) = core.active_harness {
                    self.state.session_harness = active;
                }
                if let Some(ph) = core.provider_harnesses {
                    self.state.provider_harnesses = ph;
                }
                if let Some(pm) = core.permission_mode {
                    self.state.permission_mode = pm;
                }
                if let Some(nodes) = core.fleet {
                    self.state.fleet_nodes = nodes;
                }
                if let Some(works) = core.work_items {
                    self.state.work_items = works;
                }
                if let Some(items) = core.approvals {
                    self.state.approvals = items;
                }
                if let Some(list) = core.projects {
                    if self.state.active_project.is_none() {
                        self.state.active_project = list.first().map(|p| p.path.clone());
                    }
                    self.state.projects = list;
                }
                if let Some(list) = core.sessions {
                    self.state.sessions = list;
                }
                if let Some(list) = core.models {
                    self.state.models = list;
                }
                if let Some(model) = core.current_model {
                    self.state.current_model = Some(model);
                }
                if let Some(route) = core.current_model_route {
                    self.state.current_model_route = Some(route);
                }
                if let Some(effort) = core.current_model_effort {
                    self.state.current_model_effort = Some(effort);
                }
                if let Some(cps) = core.checkpoints {
                    self.state.checkpoints = cps;
                }
                if let Some(watches) = core.ci_watches {
                    self.state.ci_watches = watches;
                }
            }
            DaemonUpdate::ExtendedSnapshot(ext) => {
                if let Some(s) = ext.mcp_servers {
                    self.state.mcp_servers = s;
                }
                if let Some(t) = ext.mcp_tools {
                    self.state.mcp_tools = t;
                }
                if let Some(d) = ext.mcp_drifted {
                    self.state.mcp_drifted = d;
                }
                if let Some(caps) = ext.capabilities {
                    self.state.capabilities = caps;
                }
                if let Some(m) = ext.memory_records {
                    self.state.memory_records = m;
                }
                if let Some(ks) = ext.knowledge_status {
                    self.state.knowledge_status = Some(ks);
                }
                if let Some(kn) = ext.knowledge_nodes {
                    self.state.knowledge_nodes = kn;
                }
                if let Some(rs) = ext.review_snapshot {
                    self.state.review_snapshot = Some(rs);
                }
                if let Some(cal) = ext.calendar_events {
                    self.state.calendar_events = cal;
                }
                if let Some(mail) = ext.email_messages {
                    self.state.email_messages = mail;
                }
                if let Some(occ) = ext.occasions {
                    self.state.occasions = occ;
                }
                if let Some(rec) = ext.checkin_receipts {
                    self.state.checkin_receipts = rec;
                }
                if let Some(peers) = ext.remote_peers {
                    self.state.remote_peers = peers;
                }
                if let Some(reqs) = ext.remote_pair_requests {
                    self.state.remote_pair_requests = reqs;
                }
                if let Some(sec) = ext.security_settings {
                    self.state.security_settings = sec;
                }
                if let Some(acc) = ext.account_providers {
                    self.state.account_providers = acc;
                }
                if let Some(pr) = ext.principals {
                    self.state.principals = pr;
                }
                if let Some(rt) = ext.route_bindings {
                    self.state.route_bindings = rt;
                }
                if let Some(jobs) = ext.automation_jobs {
                    self.state.automation_jobs = jobs;
                }
                if let Some(pw) = ext.power_status {
                    self.state.power_status = Some(pw);
                }
                if let Some(vs) = ext.voice_status {
                    self.state.voice_status = Some(vs);
                }
                if let Some(rm) = ext.runtime_metrics {
                    self.state.runtime_metrics = Some(rm);
                }
            }
            DaemonUpdate::MemoryUpdated(records) => {
                self.state.memory_records = records;
            }
            DaemonUpdate::CapabilitiesUpdated(caps) => {
                self.state.capabilities = caps;
            }
            DaemonUpdate::ConfigInspected(text) => {
                self.state.config_inspect_result = Some(text);
            }
            DaemonUpdate::ProviderHarnessesUpdated(map) => {
                self.state.provider_harnesses = map;
            }
            DaemonUpdate::SessionHarnessSynced(harness) => {
                self.state.session_harness = harness;
            }
            DaemonUpdate::RewindPlanned(plan) => {
                self.state.pending_rewind_plan = Some(plan);
            }
            DaemonUpdate::HunkRevertPlanned(plan) => {
                self.state.pending_hunk_revert = Some(plan);
            }
            DaemonUpdate::CheckpointDiffLoaded(diff) => {
                self.state.checkpoint_diff_preview = Some(diff);
            }
            DaemonUpdate::CheckpointRestorePlanned(preview) => {
                self.state.pending_restore_preview = Some(preview);
            }
            DaemonUpdate::EmailBodyLoaded(body) => {
                if self.state.selected_email_uid == Some(body.uid) {
                    self.state.selected_email_body = Some(body);
                }
            }
            DaemonUpdate::KnowledgeResult(text) => {
                self.state.knowledge_query_result = Some(text);
            }
            DaemonUpdate::ChatSearchResults(hits) => {
                self.state.session_search_hits = hits;
            }
            DaemonUpdate::QueuedMessagesLoaded(items) => {
                self.state.queued_messages = items;
            }
            DaemonUpdate::ToolActivity {
                session_id,
                activity,
            } => {
                let matches_session = self.matches_active_session(session_id.as_deref());
                if matches_session {
                    let is_completion = activity.status != "running";
                    let updated = if is_completion {
                        self.state
                            .live_tool_activities
                            .iter_mut()
                            .rev()
                            .find(|a| {
                                a.status == "running"
                                    && match (&a.call_id, &activity.call_id) {
                                        (Some(x), Some(y)) => x == y,
                                        _ => a.tool_name == activity.tool_name,
                                    }
                            })
                            .map(|existing| {
                                existing.status = activity.status.clone();
                                if activity.detail.is_some() {
                                    existing.detail = activity.detail.clone();
                                }
                            })
                            .is_some()
                    } else {
                        false
                    };
                    if !updated {
                        self.state.live_tool_activities.push(activity);
                        if self.state.live_tool_activities.len() > 8 {
                            self.state.live_tool_activities.remove(0);
                        }
                    }
                    self.chat_scroll.scroll_to_bottom();
                }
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
                self.state.live_tool_activities.clear();
                self.state.pending_rewind_plan = None;
                self.chat_scroll.scroll_to_bottom();
            }
            DaemonUpdate::SessionDeleted(deleted_id) => {
                self.state.sessions.retain(|s| s.id != deleted_id);
                if self.state.active_session_id.as_deref() == Some(deleted_id.as_str()) {
                    self.state.active_session_id = None;
                    self.state.messages.clear();
                    self.state.streaming_assistant = None;
                    self.state.is_turn_in_flight = false;
                    self.state.live_tool_activities.clear();
                    self.state.queued_messages.clear();
                    self.state.pending_rewind_plan = None;
                }
            }
            DaemonUpdate::LocalGitUpdated {
                diff_files,
                worktrees,
            } => {
                if let Some(pending) = &self.state.pending_hunk_revert
                    && !diff_files.iter().any(|f| f.path == pending.path)
                {
                    self.state.pending_hunk_revert = None;
                }
                self.state.diff_files = diff_files;
                self.state.local_worktrees = worktrees;
            }
            DaemonUpdate::SseStatus(s) => {
                self.state.sse_status = s;
            }
            DaemonUpdate::StreamDelta { session_id, delta } => {
                if self.matches_active_session(session_id.as_deref()) {
                    self.state.is_turn_in_flight = true;
                    let buf = self.state.streaming_assistant.get_or_insert_with(String::new);
                    buf.push_str(&delta);
                    self.chat_scroll.scroll_to_bottom();
                }
            }
            DaemonUpdate::StreamReset {
                session_id,
                accumulated,
            } => {
                if self.matches_active_session(session_id.as_deref()) {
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
                if self.matches_active_session(session_id.as_deref()) {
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
                    self.state.live_tool_activities.clear();
                    self.chat_scroll.scroll_to_bottom();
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

    pub(crate) fn start_new_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.close_all_popovers();
        self.state.active_section = NavSection::Chat;
        self.state.pending_rewind_plan = None;
        self.state.renaming_session_id = None;
        self.active_input = ActiveInput::Composer;
        window.focus(&self.focus_handle, cx);
        let _ = self.cmd_tx.send(DaemonCommand::NewChat {
            project: self.state.active_project.clone(),
            harness: self.state.session_harness,
        });
        cx.notify();
    }

    pub(crate) fn open_command_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.close_all_popovers();
        self.state.command_palette_open = true;
        self.state.palette_selected_idx = 0;
        self.palette_buf.clear();
        self.active_input = ActiveInput::CommandPalette;
        window.focus(&self.focus_handle, cx);
        cx.notify();
    }

    pub(crate) fn ensure_pty(&mut self) {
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

    fn matches_active_session(&self, event_session_id: Option<&str>) -> bool {
        match (self.state.active_session_id.as_deref(), event_session_id) {
            (Some(active), Some(ev)) => active == ev,
            (Some(_), None) => self.state.is_turn_in_flight,
            (None, _) => self.state.is_turn_in_flight,
        }
    }

    pub(crate) fn switch_active_project(&mut self, path: String, cx: &mut Context<Self>) {
        self.state.active_project = Some(path.clone());
        self.state.commenting_target = None;
        self.diff_comment_buf.clear();
        self.state.review_comments.clear();
        self.state.expanded_diff_files.clear();
        self.state.pending_rewind_plan = None;
        self.state.pending_hunk_revert = None;
        self.state.pending_restore_preview = None;
        self.state.checkpoint_diff_preview = None;
        if self.active_input == ActiveInput::DiffComment {
            self.active_input = ActiveInput::Composer;
        }
        if self.state.right_panel == RightPanel::Terminal {
            self.ensure_pty();
        }
        let _ = self.cmd_tx.send(DaemonCommand::RefreshLocalGit(path));
        cx.notify();
    }

    pub(crate) fn toggle_panel(&mut self, panel: RightPanel, cx: &mut Context<Self>) {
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
                _ => true,
            };
            if !input_still_visible {
                self.active_input = ActiveInput::Composer;
            }
        }
        cx.notify();
    }

    pub(crate) fn submit_chat_prompt(&mut self, text: String, cx: &mut Context<Self>) {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        self.composer_history.push(trimmed.clone());

        // Built-in desktop slash commands for fast keyboard control
        if trimmed.starts_with('/') {
            let cmd = trimmed.split_whitespace().next().unwrap_or("");
            match cmd {
                "/fleet" => {
                    self.toggle_panel(RightPanel::Fleet, cx);
                    return;
                }
                "/diff" => {
                    self.toggle_panel(RightPanel::Diff, cx);
                    return;
                }
                "/terminal" | "/term" => {
                    self.toggle_panel(RightPanel::Terminal, cx);
                    return;
                }
                "/approvals" => {
                    self.toggle_panel(RightPanel::Approvals, cx);
                    return;
                }
                "/model" => {
                    self.state.close_all_popovers();
                    self.state.model_picker_open = true;
                    self.state.model_picker_selected_idx = 0;
                    self.model_search_buf.clear();
                    self.active_input = ActiveInput::ModelSearch;
                    cx.notify();
                    return;
                }
                "/harness" => {
                    self.state.close_all_popovers();
                    self.state.harness_picker_open = true;
                    cx.notify();
                    return;
                }
                "/settings" => {
                    self.state.close_all_popovers();
                    self.state.settings_open = true;
                    let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
                    cx.notify();
                    return;
                }
                "/theme" => {
                    self.state.theme_mode = self.state.theme_mode.next();
                    self.state.status_notice =
                        Some(format!("Theme switched to {:?}", self.state.theme_mode));
                    cx.notify();
                    return;
                }
                "/clear" | "/new" => {
                    self.state.active_session_id = None;
                    self.state.messages.clear();
                    self.state.streaming_assistant = None;
                    self.state.live_tool_activities.clear();
                    self.state.is_turn_in_flight = false;
                    let _ = self.cmd_tx.send(DaemonCommand::NewChat {
                        project: self.state.active_project.clone(),
                        harness: self.state.session_harness,
                    });
                    cx.notify();
                    return;
                }
                "/refresh" => {
                    let _ = self.cmd_tx.send(DaemonCommand::RefreshAll {
                        active_project: self.state.active_project.clone(),
                        active_session_id: self.state.active_session_id.clone(),
                    });
                    self.state.status_notice = Some("Refreshing daemon state…".into());
                    cx.notify();
                    return;
                }
                _ => {}
            }
        }

        if self.state.is_turn_in_flight {
            // Queue behind the active turn without wiping the in-flight stream or inverting message order.
            self.state.status_notice = Some("Follow-up queued behind active turn".into());
            let _ = self.cmd_tx.send(DaemonCommand::SendMessage {
                session_id: self.state.active_session_id.clone(),
                project: self.state.active_project.clone(),
                harness: self.state.session_harness,
                content: trimmed,
            });
            cx.notify();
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
        self.state.live_tool_activities.clear();
        self.state.streaming_assistant = Some(String::new());
        self.chat_scroll.scroll_to_bottom();
        let _ = self.cmd_tx.send(DaemonCommand::SendMessage {
            session_id: self.state.active_session_id.clone(),
            project: self.state.active_project.clone(),
            harness: self.state.session_harness,
            content: trimmed,
        });
        cx.notify();
    }

    pub(crate) fn execute_palette_command(
        &mut self,
        cmd: PaletteCommandId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.command_palette_open = false;
        self.active_input = ActiveInput::Composer;
        match cmd {
            PaletteCommandId::NewChat => self.start_new_chat(window, cx),
            PaletteCommandId::GoWork => {
                self.state.active_section = NavSection::Work;
                self.state.work_tab = WorkTab::All;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::GoLibrary => {
                self.state.active_section = NavSection::Library;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::GoPersonal => {
                self.state.active_section = NavSection::Personal;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::GoPlaces => {
                self.state.active_section = NavSection::Places;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::GoCheckIns => {
                self.state.active_section = NavSection::Personal;
                self.state.personal_tab = PersonalTab::CheckIns;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::GoDevices => {
                self.state.active_section = NavSection::Places;
                self.state.places_tab = PlacesTab::Devices;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::Fleet => self.toggle_panel(RightPanel::Fleet, cx),
            PaletteCommandId::Diff => self.toggle_panel(RightPanel::Diff, cx),
            PaletteCommandId::Terminal => self.toggle_panel(RightPanel::Terminal, cx),
            PaletteCommandId::Approvals => self.toggle_panel(RightPanel::Approvals, cx),
            PaletteCommandId::Settings => {
                self.state.settings_open = true;
                self.state.settings_page = SettingsPage::LookAndFeel;
                let _ = self.cmd_tx.send(DaemonCommand::RefreshExtended);
            }
            PaletteCommandId::CycleTheme => self.state.theme_mode = self.state.theme_mode.next(),
        }
        cx.notify();
    }

    fn active_buffer_mut(&mut self) -> (&mut TextBuffer, bool) {
        match self.active_input {
            ActiveInput::Composer => (&mut self.composer_buf, true),
            ActiveInput::FleetSteer => (&mut self.steer_buf, false),
            ActiveInput::DiffComment => (&mut self.diff_comment_buf, false),
            ActiveInput::Terminal => (&mut self.terminal_buf, false),
            ActiveInput::CommandPalette => (&mut self.palette_buf, false),
            ActiveInput::ModelSearch => (&mut self.model_search_buf, false),
            ActiveInput::RenameSession => (&mut self.rename_buf, false),
            ActiveInput::SessionSearch => (&mut self.session_search_buf, false),
            ActiveInput::MemorySearch => (&mut self.memory_search_buf, false),
            ActiveInput::MemoryAdd => (&mut self.memory_add_buf, false),
            ActiveInput::KnowledgeQuery => (&mut self.knowledge_query_buf, false),
            ActiveInput::CalendarTitle => (&mut self.calendar_title_buf, false),
            ActiveInput::CapabilitySearch => (&mut self.cap_search_buf, false),
            ActiveInput::SettingsFilter => (&mut self.settings_filter_buf, false),
            ActiveInput::SettingsModelSearch => (&mut self.settings_model_search_buf, false),
            ActiveInput::ConfigKey => (&mut self.config_key_buf, false),
            ActiveInput::ConfigValue => (&mut self.config_val_buf, false),
        }
    }

    fn handle_key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        let mods = &event.keystroke.modifiers;

        // Settings modal intercept: block global shortcuts and non-Settings inputs.
        if self.state.settings_open {
            if key == "escape" {
                self.state.settings_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
                return;
            }
            if !matches!(
                self.active_input,
                ActiveInput::SettingsFilter
                    | ActiveInput::SettingsModelSearch
                    | ActiveInput::ConfigKey
                    | ActiveInput::ConfigValue
            ) {
                return;
            }
        } else if self.state.command_palette_open {
            if key == "escape" || ((mods.control || mods.platform) && key == "k") {
                self.state.command_palette_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
                return;
            }
            if self.active_input != ActiveInput::CommandPalette {
                self.active_input = ActiveInput::CommandPalette;
            }
        } else if self.state.has_any_popover() {
            if key == "escape" {
                self.state.close_all_popovers();
                if self.active_input == ActiveInput::ModelSearch {
                    self.active_input = ActiveInput::Composer;
                }
                cx.notify();
                return;
            }
            if !(self.state.model_picker_open && self.active_input == ActiveInput::ModelSearch) {
                return;
            }
        }

        // Global shortcuts (only when no modal/popover owns the keyboard)
        if !self.state.settings_open
            && !self.state.command_palette_open
            && !self.state.has_any_popover()
        {
            if (mods.control || mods.platform) && key == "k" {
                self.open_command_palette(window, cx);
                return;
            }
            if (mods.control || mods.platform) && key == "b" {
                if self.state.sidebar_collapsed_manual {
                    self.state.sidebar_collapsed_manual = false;
                    self.state.sidebar_pinned = true;
                } else {
                    self.state.sidebar_pinned = !self.state.sidebar_pinned;
                }
                cx.notify();
                return;
            }
            if (mods.control || mods.platform) && mods.shift && key == "t" {
                self.toggle_panel(RightPanel::Terminal, cx);
                return;
            }
        }

        // Embedded PTY control signals & command history (Up/Down/Ctrl+C/Ctrl+D/Ctrl+L)
        if self.active_input == ActiveInput::Terminal {
            if mods.control && !mods.shift && key == "c" {
                self.ensure_pty();
                if let Some(pty) = &self.pty {
                    let _ = pty.write_raw("\x03");
                }
                self.terminal_buf.clear();
                cx.notify();
                return;
            }
            if mods.control && !mods.shift && key == "d" {
                if let Some(pty) = &self.pty {
                    let _ = pty.write_raw("\x04");
                }
                cx.notify();
                return;
            }
            if mods.control && !mods.shift && key == "l" {
                if let Some(pty) = &self.pty {
                    let _ = pty.write_raw("clear\n");
                }
                cx.notify();
                return;
            }
            if key == "up" {
                if let Some(prev) = self.terminal_history.up(&self.terminal_buf.value) {
                    self.terminal_buf.set(prev);
                    cx.notify();
                }
                return;
            }
            if key == "down" {
                if let Some(next) = self.terminal_history.down() {
                    self.terminal_buf.set(next);
                    cx.notify();
                }
                return;
            }
        }

        // Up/Down arrow navigation in Command Palette & Model Picker
        if self.active_input == ActiveInput::CommandPalette {
            let count = filtered_palette_commands(&self.palette_buf.value).len();
            if key == "down" && count > 0 {
                let cur = self.state.palette_selected_idx.min(count - 1);
                self.state.palette_selected_idx = (cur + 1) % count;
                cx.notify();
                return;
            }
            if key == "up" && count > 0 {
                let cur = self.state.palette_selected_idx.min(count - 1);
                self.state.palette_selected_idx = if cur == 0 { count - 1 } else { cur - 1 };
                cx.notify();
                return;
            }
        }
        if self.active_input == ActiveInput::ModelSearch {
            let count = self
                .state
                .filtered_and_ranked_models(&self.model_search_buf.value, 40)
                .len();
            if key == "down" && count > 0 {
                let cur = self.state.model_picker_selected_idx.min(count - 1);
                self.state.model_picker_selected_idx = (cur + 1) % count;
                cx.notify();
                return;
            }
            if key == "up" && count > 0 {
                let cur = self.state.model_picker_selected_idx.min(count - 1);
                self.state.model_picker_selected_idx = if cur == 0 { count - 1 } else { cur - 1 };
                cx.notify();
                return;
            }
        }

        // Composer Up/Down history when buffer is empty or actively browsing history
        if self.active_input == ActiveInput::Composer && !self.composer_buf.value.contains('\n') {
            if key == "up"
                && (self.composer_buf.value.is_empty() || self.composer_history.is_browsing())
            {
                if let Some(prev) = self.composer_history.up(&self.composer_buf.value) {
                    self.composer_buf.set(prev);
                    cx.notify();
                }
                return;
            }
            if key == "down" && self.composer_history.is_browsing() {
                if let Some(next) = self.composer_history.down() {
                    self.composer_buf.set(next);
                    cx.notify();
                }
                return;
            }
        }

        // Sanitized clipboard paste / copy
        if (mods.control || mods.platform) && !mods.shift && key == "v" {
            if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                let active = self.active_input;
                let (buf, multiline) = self.active_buffer_mut();
                if buf.push_sanitized(&text, multiline) {
                    match active {
                        ActiveInput::CommandPalette => self.state.palette_selected_idx = 0,
                        ActiveInput::ModelSearch => self.state.model_picker_selected_idx = 0,
                        ActiveInput::Composer => self.composer_history.reset_cursor(),
                        ActiveInput::Terminal => self.terminal_history.reset_cursor(),
                        _ => {}
                    }
                    cx.notify();
                }
            }
            return;
        }
        if (mods.control || mods.platform) && !mods.shift && key == "c" {
            let (buf, _) = self.active_buffer_mut();
            let current = buf.value.clone();
            if !current.is_empty() {
                cx.write_to_clipboard(ClipboardItem::new_string(current));
            }
            return;
        }

        let active = self.active_input;
        let (buf, multiline) = self.active_buffer_mut();
        let action = buf.handle_key_down(event, multiline);

        match (active, action) {
            (ActiveInput::CommandPalette, KeyAction::Changed) => {
                self.state.palette_selected_idx = 0;
                cx.notify();
            }
            (ActiveInput::ModelSearch, KeyAction::Changed) => {
                self.state.model_picker_selected_idx = 0;
                cx.notify();
            }
            (ActiveInput::Composer, KeyAction::Changed) => {
                self.composer_history.reset_cursor();
                cx.notify();
            }
            (ActiveInput::Terminal, KeyAction::Changed) => {
                self.terminal_history.reset_cursor();
                cx.notify();
            }
            (_, KeyAction::Changed) => cx.notify(),
            (_, KeyAction::Ignored) => {}
            (ActiveInput::CommandPalette, KeyAction::Escape) => {
                self.state.command_palette_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::CommandPalette, KeyAction::Submit) => {
                let cmds = filtered_palette_commands(&self.palette_buf.value);
                let picked = cmds
                    .get(self.state.palette_selected_idx)
                    .or_else(|| cmds.first());
                if let Some((cmd, _, _)) = picked {
                    self.execute_palette_command(*cmd, window, cx);
                } else {
                    self.state.command_palette_open = false;
                    self.active_input = ActiveInput::Composer;
                    cx.notify();
                }
            }
            (ActiveInput::ModelSearch, KeyAction::Escape) => {
                self.state.model_picker_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::ModelSearch, KeyAction::Submit) => {
                let ranked = self
                    .state
                    .filtered_and_ranked_models(&self.model_search_buf.value, 40);
                let picked = ranked
                    .get(self.state.model_picker_selected_idx)
                    .or_else(|| ranked.first());
                if let Some(found) = picked {
                    let qid = found.qualified_id();
                    self.state.current_model = Some(qid.clone());
                    let _ = self.cmd_tx.send(DaemonCommand::SelectModel {
                        registry_key: qid,
                        effort: self.state.current_model_effort.clone(),
                    });
                }
                self.state.model_picker_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::RenameSession, KeyAction::Escape) => {
                self.state.renaming_session_id = None;
                self.rename_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::RenameSession, KeyAction::Submit) => {
                if let Some(sid) = self.state.renaming_session_id.take() {
                    let title = std::mem::take(&mut self.rename_buf.value);
                    self.rename_buf.cursor = 0;
                    if !title.trim().is_empty() {
                        let _ = self.cmd_tx.send(DaemonCommand::RenameSession {
                            session_id: sid,
                            title: title.trim().to_string(),
                        });
                    }
                }
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::SessionSearch, KeyAction::Escape) => {
                self.session_search_buf.clear();
                self.state.session_search_hits.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::SessionSearch, KeyAction::Submit) => {
                let q = self.session_search_buf.value.clone();
                let _ = self.cmd_tx.send(DaemonCommand::SearchChatMessages(q));
                cx.notify();
            }
            (ActiveInput::MemorySearch, KeyAction::Escape) => {
                self.memory_search_buf.clear();
                let _ = self.cmd_tx.send(DaemonCommand::SearchMemory(String::new()));
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::MemorySearch, KeyAction::Submit) => {
                let q = self.memory_search_buf.value.clone();
                let _ = self.cmd_tx.send(DaemonCommand::SearchMemory(q));
                cx.notify();
            }
            (ActiveInput::MemoryAdd, KeyAction::Escape) => {
                self.state.adding_memory_open = false;
                self.memory_add_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::MemoryAdd, KeyAction::Submit) => {
                let summary = std::mem::take(&mut self.memory_add_buf.value);
                self.memory_add_buf.cursor = 0;
                if !summary.trim().is_empty() {
                    let _ = self.cmd_tx.send(DaemonCommand::AddMemory {
                        cls: self.state.memory_add_class.clone(),
                        summary: summary.trim().to_string(),
                        detail: None,
                    });
                }
                self.state.adding_memory_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::KnowledgeQuery, KeyAction::Escape) => {
                self.knowledge_query_buf.clear();
                self.state.knowledge_query_result = None;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::KnowledgeQuery, KeyAction::Submit) => {
                let q = self.knowledge_query_buf.value.trim().to_string();
                if !q.is_empty() {
                    if q.starts_with("http://") || q.starts_with("https://") {
                        let _ = self.cmd_tx.send(DaemonCommand::IngestKnowledgeUrl(q));
                    } else if q.ends_with('?') {
                        let _ = self.cmd_tx.send(DaemonCommand::AskKnowledge(q));
                    } else {
                        let _ = self.cmd_tx.send(DaemonCommand::SearchKnowledge(q));
                    }
                }
                cx.notify();
            }
            (ActiveInput::CalendarTitle, KeyAction::Escape) => {
                self.state.adding_calendar_open = false;
                self.calendar_title_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::CalendarTitle, KeyAction::Submit) => {
                let title = std::mem::take(&mut self.calendar_title_buf.value);
                self.calendar_title_buf.cursor = 0;
                if !title.trim().is_empty() {
                    let (start, end) = default_event_iso_window();
                    let _ = self.cmd_tx.send(DaemonCommand::CreateCalendarEvent {
                        title: title.trim().to_string(),
                        start,
                        end,
                    });
                }
                self.state.adding_calendar_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::CapabilitySearch, KeyAction::Escape) => {
                self.cap_search_buf.clear();
                let _ = self
                    .cmd_tx
                    .send(DaemonCommand::SearchCapabilities(String::new()));
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::CapabilitySearch, KeyAction::Submit) => {
                let q = self.cap_search_buf.value.clone();
                let _ = self.cmd_tx.send(DaemonCommand::SearchCapabilities(q));
                cx.notify();
            }
            (ActiveInput::SettingsFilter, KeyAction::Escape) => {
                self.settings_filter_buf.clear();
                cx.notify();
            }
            (ActiveInput::SettingsFilter, KeyAction::Submit) => {
                cx.notify();
            }
            (ActiveInput::SettingsModelSearch, KeyAction::Escape) => {
                self.settings_model_search_buf.clear();
                cx.notify();
            }
            (ActiveInput::SettingsModelSearch, KeyAction::Submit) => {
                if let Some(first) = self
                    .state
                    .filtered_and_ranked_models(&self.settings_model_search_buf.value, 1)
                    .first()
                {
                    let qid = first.qualified_id();
                    self.state.current_model = Some(qid.clone());
                    let _ = self.cmd_tx.send(DaemonCommand::SelectModel {
                        registry_key: qid,
                        effort: self.state.current_model_effort.clone(),
                    });
                }
                cx.notify();
            }
            (ActiveInput::ConfigKey | ActiveInput::ConfigValue, KeyAction::Submit) => {
                let key_str = self.config_key_buf.value.trim().to_string();
                let val_str = self.config_val_buf.value.trim().to_string();
                if !key_str.is_empty() {
                    if val_str.is_empty() {
                        let _ = self.cmd_tx.send(DaemonCommand::InspectConfigKey(key_str));
                    } else {
                        let _ = self.cmd_tx.send(DaemonCommand::SetConfigKey {
                            key: key_str,
                            raw_json: val_str,
                        });
                    }
                }
                cx.notify();
            }
            (ActiveInput::ConfigKey | ActiveInput::ConfigValue, KeyAction::Escape) => {
                self.state.settings_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::FleetSteer, KeyAction::Submit) => {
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
            (ActiveInput::FleetSteer, KeyAction::Escape) => {
                self.steer_target_id = None;
                self.steer_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::DiffComment, KeyAction::Submit) => {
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
            (ActiveInput::DiffComment, KeyAction::Escape) => {
                self.state.commenting_target = None;
                self.diff_comment_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::Terminal, KeyAction::Submit) => {
                let cmd = std::mem::take(&mut self.terminal_buf.value);
                self.terminal_buf.cursor = 0;
                self.terminal_history.push(cmd.clone());
                self.ensure_pty();
                if let Some(pty) = &self.pty
                    && let Err(err) = pty.write_command(&cmd)
                {
                    self.pty_error = Some(err);
                }
                cx.notify();
            }
            (ActiveInput::Terminal, KeyAction::Escape) => {
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::Composer, KeyAction::Submit) => {
                let prompt = std::mem::take(&mut self.composer_buf.value);
                self.composer_buf.cursor = 0;
                self.submit_chat_prompt(prompt, cx);
            }
            (ActiveInput::Composer, KeyAction::Escape) => {
                if self.state.has_any_popover() {
                    self.state.close_all_popovers();
                } else if self.state.is_turn_in_flight {
                    if let Some(sid) = self.state.active_session_id.clone() {
                        let _ = self
                            .cmd_tx
                            .send(DaemonCommand::CancelTurn { session_id: sid });
                    }
                    self.state.is_turn_in_flight = false;
                }
                cx.notify();
            }
        }
    }

    fn render_main_content(&self, t: ThemeTokens, main_w: f32, cx: &mut Context<Self>) -> Div {
        match self.state.active_section {
            NavSection::Chat => self.render_chat_column(t, cx),
            NavSection::Work => self.render_work_view(t, main_w, cx),
            NavSection::Library => self.render_library_view(t, main_w, cx),
            NavSection::Personal => self.render_personal_view(t, main_w, cx),
            NavSection::Places => self.render_places_view(t, main_w, cx),
        }
    }
}

impl Render for GoodVibesDesktop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = ThemeTokens::for_mode(self.state.theme_mode);
        let vp = window.viewport_size();
        let width_px: f32 = vp.width.into();
        let height_px: f32 = vp.height.into();
        let collapsed = self.state.is_sidebar_collapsed(width_px);
        let sidebar_w = if collapsed {
            gv_theme::layout::SIDEBAR_RAIL_WIDTH_PX
        } else {
            gv_theme::layout::SIDEBAR_WIDTH_PX
        };
        let drawer_w = self.state.right_panel.width_px();
        let main_w = (width_px - sidebar_w - drawer_w).max(280.0);

        // Exact `docs/assets/webui-overview.png` outer geometry:
        // Full-height Sidebar on the left; right side holds 48px Header + Main Content + optional Drawer.
        div()
            .size_full()
            .relative()
            .bg(c(t.canvas))
            .text_color(c(t.text))
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .flex()
            .flex_row()
            .child(self.render_sidebar(t, collapsed, cx))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(self.render_header(t, width_px - sidebar_w, cx))
                    .child(
                        div()
                            .flex_1()
                            .min_h(px(0.0))
                            .overflow_hidden()
                            .w_full()
                            .flex()
                            .flex_row()
                            .child(self.render_main_content(t, main_w, cx))
                            .children(self.render_right_drawer(t, cx)),
                    ),
            )
            .children(self.render_popovers(t, width_px, height_px, sidebar_w, cx))
            .children(self.render_command_palette(t, width_px, cx))
            .children(self.render_settings_modal(t, width_px, height_px, cx))
    }
}

/// Format an RFC 3339 UTC ISO-8601 window starting +1h from now for +1h duration.
pub(crate) fn default_event_iso_window() -> (String, String) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    (format_unix_rfc3339(now + 3600), format_unix_rfc3339(now + 7200))
}

fn format_unix_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    // Howard Hinnant civil-from-days algorithm (UTC, valid for all modern epochs).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--version" | "-V") => {
            println!("goodvibes-desktop {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Some("--help" | "-h") => {
            println!(
                "GoodVibes Desktop {}\n\nUsage: goodvibes-desktop [--version | --help]",
                env!("CARGO_PKG_VERSION")
            );
            return;
        }
        _ => {}
    }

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
