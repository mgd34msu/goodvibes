//! GoodVibes Desktop — Native Rust + GPUI (`gpui-ce 0.3.0`) desktop app
//! with full GoodVibes WebUI visual & feature parity over `goodvibes-daemon`.

mod app_shell;
mod chat_view;
mod daemon_worker;
mod destinations;
mod drawers_and_modals;
mod icons;
mod text_input;
mod views;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use daemon_worker::{DaemonCommand, DaemonUpdate, spawn_daemon_worker};
use gpui::{
    App, AppContext, Bounds, ClipboardItem, Context, Div, FocusHandle, InteractiveElement,
    IntoElement, KeyDownEvent, ParentElement, Render, ScrollHandle, SharedString,
    StatefulInteractiveElement, Styled, Window, WindowBounds, WindowOptions, div, px, size,
};
use gv_auth::discover_local_daemon;
use gv_client::DaemonClient;
use gv_diff::InlineReviewComment;
use gv_protocol::{ChatMessage, ChatRole};
use gv_pty::EmbeddedPty;
use gv_state::{
    ConfirmAction, DaemonConnectionState, DesktopState, NavSection, PersonalTab, PlacesTab,
    RightPanel, SettingsPage, WorkTab,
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
    MemorySearch,
    MemoryAdd,
    MemoryEdit,
    KnowledgeQuery,
    CalendarTitle,
    CapabilitySearch,
    SettingsFilter,
    SettingsModelSearch,
    HarnessAuthCode,
    ConfigKey,
    ConfigValue,
    DenyReason,
    WorkCreate,
    MailTo,
    MailSubject,
    MailBody,
    McpName,
    McpCommand,
    CredentialKey,
    CredentialVal,
    ProfileVal,
    OccasionTitle,
    PrincipalName,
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
    (PaletteCommandId::Settings, "Settings", "All 13 GoodVibes settings topics & config editor"),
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
    pub(crate) memory_search_buf: TextBuffer,
    pub(crate) memory_add_buf: TextBuffer,
    pub(crate) memory_edit_buf: TextBuffer,
    pub(crate) knowledge_query_buf: TextBuffer,
    pub(crate) calendar_title_buf: TextBuffer,
    pub(crate) cap_search_buf: TextBuffer,
    pub(crate) settings_filter_buf: TextBuffer,
    pub(crate) settings_model_search_buf: TextBuffer,
    pub(crate) claude_auth_code_buf: TextBuffer,
    pub(crate) config_key_buf: TextBuffer,
    pub(crate) config_val_buf: TextBuffer,
    pub(crate) deny_reason_buf: TextBuffer,
    pub(crate) work_create_buf: TextBuffer,
    pub(crate) mail_to_buf: TextBuffer,
    pub(crate) mail_subject_buf: TextBuffer,
    pub(crate) mail_body_buf: TextBuffer,
    pub(crate) mcp_name_buf: TextBuffer,
    pub(crate) mcp_cmd_buf: TextBuffer,
    pub(crate) cred_key_buf: TextBuffer,
    pub(crate) cred_val_buf: TextBuffer,
    pub(crate) profile_val_buf: TextBuffer,
    pub(crate) occasion_title_buf: TextBuffer,
    pub(crate) principal_name_buf: TextBuffer,

    pub(crate) pty: Option<EmbeddedPty>,
    pub(crate) pty_lines: Vec<String>,
    pub(crate) pty_error: Option<String>,
    pub(crate) last_viewport_width_px: f32,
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
                        let next_lines = pty.snapshot_lines(60);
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
            memory_search_buf: TextBuffer::new(),
            memory_add_buf: TextBuffer::new(),
            memory_edit_buf: TextBuffer::new(),
            knowledge_query_buf: TextBuffer::new(),
            calendar_title_buf: TextBuffer::new(),
            cap_search_buf: TextBuffer::new(),
            settings_filter_buf: TextBuffer::new(),
            settings_model_search_buf: TextBuffer::new(),
            claude_auth_code_buf: TextBuffer::new(),
            config_key_buf: TextBuffer::new(),
            config_val_buf: TextBuffer::new(),
            deny_reason_buf: TextBuffer::new(),
            work_create_buf: TextBuffer::new(),
            mail_to_buf: TextBuffer::new(),
            mail_subject_buf: TextBuffer::new(),
            mail_body_buf: TextBuffer::new(),
            mcp_name_buf: TextBuffer::new(),
            mcp_cmd_buf: TextBuffer::new(),
            cred_key_buf: TextBuffer::new(),
            cred_val_buf: TextBuffer::new(),
            profile_val_buf: TextBuffer::new(),
            occasion_title_buf: TextBuffer::new(),
            principal_name_buf: TextBuffer::new(),
            pty: None,
            pty_lines: Vec::new(),
            pty_error: None,
            last_viewport_width_px: 1280.0,
        }
    }

    pub(crate) fn prune_stale_fleet_targets(&mut self) {
        let is_visible = |id: &str| {
            self.state
                .fleet_nodes
                .iter()
                .find(|n| n.id == id)
                .is_some_and(|n| {
                    self.state.show_system_fleet || !n.is_hidden_background_by_default()
                })
        };
        if let Some(sel) = self.state.selected_fleet_node_id.as_deref()
            && !is_visible(sel)
        {
            self.state.selected_fleet_node_id = None;
        }
        if let Some(target) = self.steer_target_id.as_deref()
            && !is_visible(target)
        {
            self.steer_target_id = None;
            self.steer_buf.clear();
            if self.active_input == ActiveInput::FleetSteer {
                self.active_input = ActiveInput::Composer;
            }
        }
    }

    fn apply_update(&mut self, update: DaemonUpdate) {
        match update {
            DaemonUpdate::CoreSnapshot(core) => {
                self.state.daemon_connection = DaemonConnectionState::Connected;
                self.state.daemon_status = Some(core.status);
                self.state.daemon_error = None;
                if let Some(list) = core.harnesses {
                    self.state.harnesses = list
                        .into_iter()
                        .filter(|h| !h.id.is_paused())
                        .collect();
                }
                if let Some(active) = core.active_harness
                    && core.active_harness_session_id.is_some()
                    && core.active_harness_session_id == self.state.active_session_id
                {
                    self.state.session_harness = if active.is_paused() {
                        gv_protocol::HarnessSelectionId::Native
                    } else {
                        active
                    };
                }
                if let Some(default_h) = core.default_harness {
                    let safe_default = if default_h.is_paused() {
                        gv_protocol::HarnessSelectionId::Native
                    } else {
                        default_h
                    };
                    self.state.default_harness = safe_default;
                    if self.state.active_session_id.is_none() && !self.state.draft_harness_pinned {
                        self.state.session_harness = safe_default;
                    }
                }
                if let Some(ph) = core.provider_harnesses {
                    self.state.provider_harnesses = ph;
                }
                if let Some(pm) = core.permission_mode {
                    self.state.permission_mode = pm;
                }
                if let Some(nodes) = core.fleet {
                    self.state.fleet_nodes = nodes;
                    self.prune_stale_fleet_targets();
                }
                if let Some(works) = core.work_items {
                    self.state.work_items = works;
                }
                if let Some(items) = core.approvals {
                    if let Some(denying_id) = &self.state.denying_approval_id
                        && !items.iter().any(|a| &a.id == denying_id)
                    {
                        self.state.denying_approval_id = None;
                        self.deny_reason_buf.clear();
                        if self.active_input == ActiveInput::DenyReason {
                            self.active_input = ActiveInput::Composer;
                        }
                    }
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
                if let Some(model) = core.current_model
                    && self.state.session_model_override.is_none()
                {
                    self.state.current_model = Some(model);
                }
                if let Some(route) = core.current_model_route {
                    self.state.current_model_route = Some(route);
                }
                if let Some(effort) = core.current_model_effort
                    && self.state.session_effort_override.is_none()
                {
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
                if let Some(v) = ext.runtime_tasks {
                    self.state.runtime_tasks = v;
                }
                if let Some(v) = ext.contract_summaries {
                    self.state.contract_summaries = v;
                }
                if let Some(v) = ext.inbox_questions {
                    self.state.inbox_questions = v;
                }
                if let Some(v) = ext.work_plan_tasks {
                    self.state.work_plan_tasks = v;
                }
                if let Some(v) = ext.memory_review_queue {
                    self.state.memory_review_queue = v;
                }
                if let Some(v) = ext.memory_snapshots {
                    self.state.memory_snapshots = v;
                }
                if let Some(v) = ext.consolidation_receipts {
                    self.state.consolidation_receipts = v;
                }
                if let Some(v) = ext.knowledge_candidates {
                    self.state.knowledge_candidates = v;
                }
                if let Some(v) = ext.checkin_config {
                    self.state.checkin_config_json = Some(v);
                }
                if let Some(v) = ext.pairing_tokens {
                    self.state.pairing_tokens = v;
                }
                if let Some(v) = ext.relay_codes {
                    self.state.relay_codes = v;
                }
                if let Some(v) = ext.permission_rules {
                    self.state.permission_rules = v;
                }
                if let Some(v) = ext.credentials_snapshot {
                    self.state.credentials_snapshot = Some(v);
                }
                if let Some(v) = ext.owner_profile_text {
                    self.state.owner_profile_text = Some(v);
                }
                if let Some(v) = ext.memory_vector_stats {
                    self.state.memory_vector_stats = Some(v);
                }
                if let Some(v) = ext.automation_schedules {
                    self.state.automation_schedules = v;
                }
                if let Some(v) = ext.daemon_update_info {
                    self.state.daemon_update_info = Some(v);
                }
                if let Some(v) = ext.tailscale_info {
                    self.state.tailscale_info = Some(v);
                }
                if let Some(v) = ext.cloudflare_info {
                    self.state.cloudflare_info = Some(v);
                }
                if let Some(v) = ext.payment_cards {
                    self.state.payment_cards = v;
                }
                if let Some(v) = ext.cost_attribution_summary {
                    self.state.cost_attribution_summary = Some(v);
                }
                if let Some(uv) = ext.email_uid_validity {
                    self.state.email_uid_validity = Some(uv);
                }
                if let Some(blocked) = ext.blocked_mcp_tools {
                    self.state.blocked_mcp_tools = blocked;
                }
                if let Some(trust) = ext.mcp_server_trust {
                    self.state.mcp_server_trust = trust;
                }
            }
            DaemonUpdate::MemoryUpdated(records) => {
                self.state.memory_records = records;
            }
            DaemonUpdate::CapabilitiesUpdated(caps) => {
                self.state.capabilities = caps;
            }
            DaemonUpdate::CapabilityResult { id, output } => {
                self.state.capability_result = Some((id, output));
            }
            DaemonUpdate::AttachmentCreated { artifact_id, name } => {
                self.state.pending_attachments.push((artifact_id, name));
            }
            DaemonUpdate::ContextUsageUpdated { pct, label } => {
                self.state.context_usage_pct = pct;
                self.state.context_usage_label = label;
            }
            DaemonUpdate::KnowledgeDetailLoaded(text) => {
                self.state.selected_knowledge_detail = Some(text);
            }
            DaemonUpdate::SessionModelUpdated { model, effort } => {
                self.state.session_model_override = Some(model.clone());
                self.state.current_model = Some(model);
                if let Some(eff) = effort {
                    self.state.session_effort_override = Some(eff.clone());
                    self.state.current_model_effort = Some(eff);
                }
            }
            DaemonUpdate::GlobalModelUpdated => {
                self.state.session_model_override = None;
                self.state.session_effort_override = None;
            }
            DaemonUpdate::RewindApplied { undo_snapshot_id } => {
                self.state.rewind_undo_snapshot_id = undo_snapshot_id;
                self.state.pending_rewind_plan = None;
            }
            DaemonUpdate::ConfigInspected(text) => {
                self.state.config_inspect_result = Some(text);
            }
            DaemonUpdate::ProviderHarnessesUpdated(map) => {
                self.state.provider_harnesses = map;
            }
            DaemonUpdate::HarnessAuthStatusUpdated(status) => {
                let harness_id = status.harness_id;
                let key = harness_id.as_str().to_string();
                let waiting_for_code = status
                    .active_flow
                    .as_ref()
                    .is_some_and(|f| f.accepts_code && f.phase == "waiting");
                if let Some(flow) = status.active_flow.clone() {
                    self.state.harness_auth_flows.insert(key.clone(), flow);
                } else {
                    self.state.harness_auth_flows.remove(&key);
                }
                if !waiting_for_code {
                    self.clear_harness_code_input(harness_id);
                }
                if !status.logged_in {
                    self.state.harness_usage.remove(&key);
                    self.state.harness_models.remove(&key);
                }
                self.state.harness_auth_status.insert(key, status);
            }
            DaemonUpdate::HarnessAuthFlowUpdated(flow) => {
                let harness_id = flow.harness_id;
                let key = harness_id.as_str().to_string();
                if !(flow.accepts_code && flow.phase == "waiting") {
                    self.clear_harness_code_input(harness_id);
                }
                self.state.harness_auth_flows.insert(key, flow);
            }
            DaemonUpdate::HarnessLoggedOut(harness_id) => {
                let key = harness_id.as_str().to_string();
                self.state.harness_usage.remove(&key);
                self.state.harness_models.remove(&key);
                self.state.harness_auth_flows.remove(&key);
                self.clear_harness_code_input(harness_id);
            }
            DaemonUpdate::HarnessFlowCleared(harness_id) => {
                let key = harness_id.as_str().to_string();
                self.state.harness_auth_flows.remove(&key);
                self.clear_harness_code_input(harness_id);
            }
            DaemonUpdate::HarnessUsageUpdated(usage) => {
                let key = usage.harness_id.as_str().to_string();
                self.state.harness_usage.insert(key, usage);
            }
            DaemonUpdate::HarnessModelsUpdated(res) => {
                let key = res.harness_id.as_str().to_string();
                self.state.harness_models.insert(key, res.models);
            }
            DaemonUpdate::SessionHarnessSynced(harness) => {
                self.state.session_harness = if harness.is_paused() {
                    gv_protocol::HarnessSelectionId::Native
                } else {
                    harness
                };
                if self.state.active_session_id.is_none() {
                    self.state.draft_harness_pinned = true;
                }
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
                if let Some(uv) = body.uid_validity {
                    self.state.email_uid_validity = Some(uv);
                }
                if self.state.selected_email_uid == Some(body.uid) {
                    self.state.selected_email_body = Some(body);
                }
            }
            DaemonUpdate::KnowledgeResult(text) => {
                self.state.knowledge_query_result = Some(text);
            }
            DaemonUpdate::ChatSearchResults(hits) => {
                if self.state.command_palette_open && self.palette_buf.value.trim().len() >= 2 {
                    self.state.session_search_hits = hits;
                }
            }
            DaemonUpdate::QueuedMessagesLoaded { session_id, items } => {
                // Only apply to the explicitly matching active session; never dump a
                // prior session's queue into an unassigned draft chat.
                if self.state.active_session_id.as_deref() == Some(session_id.as_str()) {
                    // Keep only optimistic items whose send is still in flight (tracked by
                    // `pending_queued_ids`); settled items have already been removed from
                    // `pending_queued_ids`, so duplicate follow-up bodies ("continue") are
                    // preserved accurately without guesswork.
                    let pending_optimistic: Vec<gv_protocol::QueuedMessageItem> = self
                        .state
                        .queued_messages
                        .iter()
                        .filter(|existing| {
                            self.state
                                .pending_queued_ids
                                .iter()
                                .any(|pid| pid == &existing.id)
                        })
                        .cloned()
                        .collect();
                    let mut merged = items;
                    merged.extend(pending_optimistic);
                    self.state.queued_messages = merged;
                }
            }
            DaemonUpdate::QueuedSendSettled {
                session_id,
                temp_id,
                prompt,
                created_message_id,
                list_refreshed,
                error,
            } => {
                let was_pending = self
                    .state
                    .pending_queued_ids
                    .iter()
                    .any(|id| id == &temp_id);
                self.state.pending_queued_ids.retain(|id| id != &temp_id);
                let adopted_draft = was_pending
                    && self.state.active_session_id.is_none()
                    && self.state.is_turn_in_flight
                    && session_id.is_some();
                if adopted_draft
                    && let Some(sid) = session_id.clone()
                {
                    self.state.active_session_id = Some(sid);
                }
                let matches_session = adopted_draft
                    || (was_pending
                        && session_id.is_none()
                        && self.state.active_session_id.is_none())
                    || (session_id.is_some()
                        && self.state.active_session_id.as_deref() == session_id.as_deref());
                if !matches_session {
                    // User switched to another chat while this queued send settled;
                    // never overwrite another session's composer, queue, or session ID.
                } else if let Some(err) = error {
                    self.state.queued_messages.retain(|item| item.id != temp_id);
                    if self.composer_buf.value.is_empty() {
                        self.composer_buf.set(prompt);
                    }
                    self.state.status_notice = Some(err);
                } else if !list_refreshed {
                    // `chat_queued_messages_list` failed transiently after POST succeeded:
                    // upgrade `temp_id` to the real server `messageId` (so Edit/Remove work
                    // immediately) or drop it so `"Queuing…"` never gets stuck.
                    if let Some(real_id) = created_message_id {
                        if let Some(item) = self
                            .state
                            .queued_messages
                            .iter_mut()
                            .find(|q| q.id == temp_id)
                        {
                            item.id = real_id;
                        }
                    } else {
                        self.state.queued_messages.retain(|item| item.id != temp_id);
                    }
                }
            }
            DaemonUpdate::TurnStarted {
                session_id,
                turn_id,
                user_message_id,
                user_body,
            } => {
                if self.matches_active_session(session_id.as_deref()) {
                    self.state.is_turn_in_flight = true;
                    self.state.active_turn_id = turn_id;
                    self.state.streaming_assistant = Some(String::new());
                    self.state.live_tool_activities.clear();
                    let before_len = self.state.queued_messages.len();
                    if let Some(uid) = user_message_id.as_deref() {
                        self.state.queued_messages.retain(|q| q.id != uid);
                    }
                    if let Some(body) = user_body.as_deref() {
                        let trimmed_body = body.trim();
                        if !trimmed_body.is_empty() {
                            // Only fall back to body matching when ID removal did not match
                            // (e.g., optimistic `local-queued-*` item), preventing double-removal
                            // of identical queued follow-ups.
                            if self.state.queued_messages.len() == before_len
                                && let Some(pos) = self
                                    .state
                                    .queued_messages
                                    .iter()
                                    .position(|q| {
                                        q.id.starts_with("local-queued-")
                                            && q.body.trim() == trimmed_body
                                    })
                                    .or_else(|| {
                                        self.state
                                            .queued_messages
                                            .iter()
                                            .position(|q| q.body.trim() == trimmed_body)
                                    })
                            {
                                self.state.queued_messages.remove(pos);
                            }
                            let already_shown = user_message_id.as_deref().is_some_and(|uid| {
                                self.state.messages.iter().any(|m| m.id == uid)
                            }) || self.state.messages.last().is_some_and(|m| {
                                m.role == ChatRole::User && m.content.trim() == trimmed_body
                            });
                            if !already_shown {
                                self.state.messages.push(ChatMessage {
                                    id: user_message_id.unwrap_or_else(|| {
                                        format!("user-{}", self.state.messages.len() + 1)
                                    }),
                                    role: ChatRole::User,
                                    content: body.to_string(),
                                    harness: Some(self.state.session_harness),
                                    tool_summary: None,
                                });
                            }
                        }
                    }
                    self.chat_scroll.scroll_to_bottom();
                }
            }
            DaemonUpdate::ToolActivity {
                session_id,
                activity,
            } => {
                let matches_session = self.matches_active_session(session_id.as_deref());
                if matches_session {
                    let is_completion = activity.status != "running";
                    if !is_completion {
                        self.state.is_turn_in_flight = true;
                    }
                    let existing_match = if let Some(cid) = activity.call_id.as_deref() {
                        self.state
                            .live_tool_activities
                            .iter_mut()
                            .rev()
                            .find(|a| a.call_id.as_deref() == Some(cid))
                    } else if is_completion {
                        self.state
                            .live_tool_activities
                            .iter_mut()
                            .rev()
                            .find(|a| a.status == "running" && a.tool_name == activity.tool_name)
                    } else {
                        None
                    };
                    if let Some(existing) = existing_match {
                        // Never downgrade a finished call back to running if an out-of-order
                        // TOOL_EXECUTING frame arrives after turn.tool_result.
                        if is_completion || existing.status == "running" {
                            existing.status = activity.status.clone();
                        }
                        // Preserve rich tool arguments/activity detail (command, path, etc.);
                        // only replace when missing or when an explicit error detail arrives.
                        if activity.detail.is_some()
                            && (existing.detail.is_none() || activity.status == "error")
                        {
                            existing.detail = activity.detail.clone();
                        }
                    } else {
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
                // Only clear ephemeral state when switching away from an existing session;
                // transitioning a draft chat (`None -> Some(S1)`) during an active send must
                // preserve `streaming_assistant`, `queued_messages`, and `pending_queued_ids`.
                let switching_from_existing = self
                    .state
                    .active_session_id
                    .as_deref()
                    .is_some_and(|cur| cur != session_id.as_str());
                if switching_from_existing {
                    self.state.clear_session_ephemeral_state();
                    self.deny_reason_buf.clear();
                    if self.active_input == ActiveInput::DenyReason {
                        self.active_input = ActiveInput::Composer;
                    }
                }
                self.state.active_session_id = Some(session_id);
                self.state.session_harness = harness
                    .filter(|h| !h.is_paused())
                    .unwrap_or(self.state.default_harness);
                self.state.draft_harness_pinned = false;
                self.state.pending_rewind_plan = None;
            }
            DaemonUpdate::SendFailedRestorePrompt { prompt, error } => {
                self.state.is_turn_in_flight = false;
                self.state.active_turn_id = None;
                self.state.streaming_assistant = None;
                self.state.live_tool_activities.clear();
                // Pop the optimistic user message and restore the prompt so the user's text is never lost.
                if self
                    .state
                    .messages
                    .last()
                    .is_some_and(|m| m.role == ChatRole::User && m.content == prompt)
                {
                    self.state.messages.pop();
                }
                if self.composer_buf.value.is_empty() {
                    self.composer_buf.set(prompt);
                }
                self.state.status_notice = Some(error);
            }
            DaemonUpdate::SessionLoaded {
                session_id,
                messages,
                queued_messages,
                harness,
            } => {
                let switching =
                    self.state.active_session_id.as_deref() != Some(session_id.as_str());
                if switching {
                    self.state.clear_session_ephemeral_state();
                    self.deny_reason_buf.clear();
                    if self.active_input == ActiveInput::DenyReason {
                        self.active_input = ActiveInput::Composer;
                    }
                    self.state.is_turn_in_flight = false;
                    self.state.messages = messages;
                    self.state.queued_messages = queued_messages;
                } else if self.state.is_turn_in_flight {
                    // A background reload arrived while a turn is actively streaming:
                    // preserve live stream/tool rows, pending optimistic queued sends,
                    // and the trailing active user prompt (whether optimistic or dequeued
                    // via TurnStarted, even if its text repeats an earlier turn like "yes").
                    let trailing_user = self
                        .state
                        .messages
                        .last()
                        .filter(|m| {
                            if m.role != ChatRole::User {
                                return false;
                            }
                            let already_at_tail = (!m.id.starts_with("local-user-")
                                && messages.iter().any(|srv| srv.id == m.id))
                                || messages.last().is_some_and(|srv| {
                                    srv.role == ChatRole::User
                                        && srv.content.trim() == m.content.trim()
                                });
                            !already_at_tail
                        })
                        .cloned();
                    let pending_optimistic: Vec<gv_protocol::QueuedMessageItem> = self
                        .state
                        .queued_messages
                        .iter()
                        .filter(|existing| {
                            self.state
                                .pending_queued_ids
                                .iter()
                                .any(|pid| pid == &existing.id)
                        })
                        .cloned()
                        .collect();
                    let mut merged_queued = queued_messages;
                    merged_queued.extend(pending_optimistic);
                    self.state.queued_messages = merged_queued;
                    self.state.messages = messages;
                    if let Some(user_msg) = trailing_user {
                        self.state.messages.push(user_msg);
                    }
                } else {
                    let pending_optimistic: Vec<gv_protocol::QueuedMessageItem> = self
                        .state
                        .queued_messages
                        .iter()
                        .filter(|existing| {
                            self.state
                                .pending_queued_ids
                                .iter()
                                .any(|pid| pid == &existing.id)
                        })
                        .cloned()
                        .collect();
                    let mut merged_queued = queued_messages;
                    merged_queued.extend(pending_optimistic);
                    self.state.streaming_assistant = None;
                    self.state.active_turn_id = None;
                    self.state.live_tool_activities.clear();
                    self.state.pending_rewind_plan = None;
                    self.state.messages = messages;
                    self.state.queued_messages = merged_queued;
                }
                self.state.active_session_id = Some(session_id);
                self.state.session_harness = harness
                    .filter(|h| !h.is_paused())
                    .unwrap_or(self.state.default_harness);
                self.state.draft_harness_pinned = false;
                self.chat_scroll.scroll_to_bottom();
            }
            DaemonUpdate::SessionDeleted(deleted_id) => {
                self.state.sessions.retain(|s| s.id != deleted_id);
                if self.state.renaming_session_id.as_deref() == Some(deleted_id.as_str()) {
                    self.state.renaming_session_id = None;
                    if self.active_input == ActiveInput::RenameSession {
                        self.active_input = ActiveInput::Composer;
                    }
                }
                if self.state.active_session_id.as_deref() == Some(deleted_id.as_str()) {
                    self.state.active_session_id = None;
                    self.state.session_harness = self.state.default_harness;
                    self.state.draft_harness_pinned = false;
                    self.state.messages.clear();
                    self.state.is_turn_in_flight = false;
                    self.state.pending_rewind_plan = None;
                    self.state.clear_session_ephemeral_state();
                    self.deny_reason_buf.clear();
                    if self.active_input == ActiveInput::DenyReason {
                        self.active_input = ActiveInput::Composer;
                    }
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
            DaemonUpdate::TurnFinished {
                session_id,
                turn_id,
                error,
                final_content,
            } => {
                if self.matches_active_session(session_id.as_deref()) {
                    // Ignore a stale TurnFinished from an earlier turn once a newer turn
                    // has already started (e.g., Turn 1 finishing/cancelling after Turn 2 began).
                    if let (Some(active_tid), Some(finished_tid)) =
                        (self.state.active_turn_id.as_deref(), turn_id.as_deref())
                        && active_tid != finished_tid
                    {
                        return;
                    }
                    let committed = self
                        .state
                        .streaming_assistant
                        .take()
                        .filter(|s| !s.trim().is_empty())
                        .or(final_content.filter(|s| !s.trim().is_empty()));
                    if let Some(streamed) = committed {
                        self.state.messages.push(ChatMessage {
                            id: format!("assistant-{}", self.state.messages.len() + 1),
                            role: ChatRole::Assistant,
                            content: streamed,
                            harness: Some(self.state.session_harness),
                            tool_summary: None,
                        });
                    }
                    self.state.is_turn_in_flight = false;
                    self.state.active_turn_id = None;
                    if !self.state.live_tool_activities.is_empty() {
                        self.state.completed_tool_activities =
                            std::mem::take(&mut self.state.live_tool_activities);
                        self.state.tool_activity_expanded = false;
                    }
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
        self.state.clear_session_ephemeral_state();
        self.active_input = ActiveInput::Composer;
        window.focus(&self.focus_handle, cx);
        let draft_harness = if self.state.draft_harness_pinned {
            Some(self.state.session_harness)
        } else {
            None
        };
        let _ = self.cmd_tx.send(DaemonCommand::NewChat {
            project: self.state.active_project.clone(),
            harness: draft_harness,
        });
        cx.notify();
    }

    pub(crate) fn open_command_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.close_all_popovers();
        self.state.command_palette_open = true;
        self.state.palette_selected_idx = 0;
        self.state.session_search_hits.clear();
        self.palette_buf.clear();
        self.active_input = ActiveInput::CommandPalette;
        window.focus(&self.focus_handle, cx);
        cx.notify();
    }

    pub(crate) fn dispatch_confirmed_action(&mut self, action: ConfirmAction) {
        let cmd = match action {
            ConfirmAction::DeleteSession { id, .. } => {
                DaemonCommand::DeleteSession { session_id: id }
            }
            ConfirmAction::DeleteMemory { id } => DaemonCommand::DeleteMemory(id),
            ConfirmAction::DeleteCredential { key } => DaemonCommand::DeleteCredential(key),
            ConfirmAction::RestoreMemorySnapshot { snapshot } => {
                DaemonCommand::RestoreMemorySnapshot(snapshot)
            }
            ConfirmAction::DeletePrincipal { id, .. } => DaemonCommand::DeletePrincipal(id),
            ConfirmAction::DeleteAutomationJob { id, .. } => DaemonCommand::AutomationJobAction {
                id,
                action: "delete".into(),
            },
            ConfirmAction::RestartDaemonService => DaemonCommand::RestartDaemonService,
            ConfirmAction::DeletePermissionRule { id, .. } => {
                DaemonCommand::DeletePermissionRule(id)
            }
            ConfirmAction::DeleteCalendarEvent { id, .. } => {
                DaemonCommand::DeleteCalendarEvent(id)
            }
            ConfirmAction::DeleteEmail { uid, .. } => DaemonCommand::UpdateEmailTriage {
                uid,
                action: "delete".into(),
                uid_validity: self.state.email_uid_validity,
            },
            ConfirmAction::RemoveOccasion { id, line, .. } => {
                DaemonCommand::RemoveOccasion { id, line }
            }
            ConfirmAction::RemoveMcpServer { name } => DaemonCommand::RemoveMcpServer(name),
            ConfirmAction::DiscardWorktree { path, project } => {
                DaemonCommand::DiscardWorktree { path, project }
            }
            ConfirmAction::DeletePairingToken { id, .. } => DaemonCommand::DeletePairingToken(id),
            ConfirmAction::RevokeRelayCode { id } => DaemonCommand::RevokeRelayCode(id),
            ConfirmAction::DeleteCiWatch { id, .. } => DaemonCommand::DeleteCiWatch(id),
        };
        let _ = self.cmd_tx.send(cmd);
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
            // Never let a named prior session's events hijack an unassigned draft chat:
            // `daemon_worker` always sends `SessionCreated` before any turn/queue events
            // for a newly created session.
            (None, Some(_)) => false,
            (Some(_), None) | (None, None) => self.state.is_turn_in_flight,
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

    pub(crate) fn clear_hidden_rename_if_needed(&mut self) {
        let Some(renaming_id) = self.state.renaming_session_id.as_deref() else {
            return;
        };
        let header_visible = self.state.active_section == NavSection::Chat
            && self.state.active_session_id.as_deref() == Some(renaming_id);
        let sidebar_visible = !self.state.is_sidebar_collapsed(self.last_viewport_width_px);
        if !header_visible && !sidebar_visible {
            self.state.renaming_session_id = None;
            if self.active_input == ActiveInput::RenameSession {
                self.active_input = ActiveInput::Composer;
            }
        }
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
        self.clear_hidden_rename_if_needed();
        cx.notify();
    }

    pub(crate) fn steer_active_turn(&mut self, cx: &mut Context<Self>) {
        let Some(sid) = self.state.active_session_id.clone() else {
            return;
        };
        let text = std::mem::take(&mut self.composer_buf.value);
        self.composer_buf.cursor = 0;
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        let _ = self.cmd_tx.send(DaemonCommand::SteerChat {
            session_id: sid,
            content: trimmed,
        });
        cx.notify();
    }

    pub(crate) fn submit_chat_prompt(&mut self, text: String, cx: &mut Context<Self>) {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() && self.state.pending_attachments.is_empty() {
            return;
        }
        if !trimmed.is_empty() {
            if let Some(qid) = self.state.editing_queued_id.take()
                && let Some(sid) = self.state.active_session_id.clone()
            {
                let _ = self.cmd_tx.send(DaemonCommand::EditQueuedMessage {
                    session_id: sid,
                    queued_id: qid,
                    content: trimmed,
                });
                cx.notify();
                return;
            }
            if let Some(mid) = self.state.editing_message_id.take()
                && let Some(sid) = self.state.active_session_id.clone()
            {
                let _ = self.cmd_tx.send(DaemonCommand::EditMessage {
                    session_id: sid,
                    message_id: mid,
                    content: trimmed,
                });
                cx.notify();
                return;
            }
        }
        self.send_new_chat_prompt(text, cx);
    }

    pub(crate) fn send_new_chat_prompt(&mut self, text: String, cx: &mut Context<Self>) {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() && self.state.pending_attachments.is_empty() {
            return;
        }
        if !trimmed.is_empty() {
            self.composer_history.push(trimmed.clone());
        }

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
                    self.state.is_turn_in_flight = false;
                    self.state.clear_session_ephemeral_state();
                    let draft_harness = if self.state.draft_harness_pinned {
                        Some(self.state.session_harness)
                    } else {
                        None
                    };
                    let _ = self.cmd_tx.send(DaemonCommand::NewChat {
                        project: self.state.active_project.clone(),
                        harness: draft_harness,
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
                _ => {
                    // Hold unknown single-word /command typos so they aren't accidentally sent to the LLM.
                    if !trimmed.chars().any(char::is_whitespace) {
                        self.state.status_notice = Some(format!(
                            "Unknown command {cmd}. Type / to see available commands."
                        ));
                        cx.notify();
                        return;
                    }
                }
            }
        }

        let attachment_ids: Vec<String> = self
            .state
            .pending_attachments
            .drain(..)
            .map(|(id, _)| id)
            .collect();
        let content_to_send = if trimmed.is_empty() {
            "See attached file(s).".to_string()
        } else {
            trimmed
        };

        if self.state.is_turn_in_flight {
            self.state.next_queued_seq = self.state.next_queued_seq.wrapping_add(1);
            let temp_id = format!("local-queued-{}", self.state.next_queued_seq);
            self.state
                .queued_messages
                .push(gv_protocol::QueuedMessageItem {
                    id: temp_id.clone(),
                    body: content_to_send.clone(),
                });
            self.state.pending_queued_ids.push(temp_id.clone());
            self.state.status_notice = Some("Follow-up queued behind active turn".into());
            let draft_harness = if self.state.active_session_id.is_none()
                && self.state.draft_harness_pinned
            {
                Some(self.state.session_harness)
            } else {
                None
            };
            let _ = self.cmd_tx.send(DaemonCommand::SendMessage {
                session_id: self.state.active_session_id.clone(),
                project: self.state.active_project.clone(),
                harness: draft_harness,
                content: content_to_send,
                attachment_ids,
                temp_queued_id: Some(temp_id),
            });
            cx.notify();
            return;
        }

        self.state.messages.push(ChatMessage {
            id: format!("local-user-{}", self.state.messages.len() + 1),
            role: ChatRole::User,
            content: content_to_send.clone(),
            harness: Some(self.state.session_harness),
            tool_summary: None,
        });
        self.state.is_turn_in_flight = true;
        self.state.active_turn_id = None;
        self.state.live_tool_activities.clear();
        self.state.completed_tool_activities.clear();
        self.state.streaming_assistant = Some(String::new());
        self.chat_scroll.scroll_to_bottom();
        let draft_harness = if self.state.active_session_id.is_none()
            && self.state.draft_harness_pinned
        {
            Some(self.state.session_harness)
        } else {
            None
        };
        let _ = self.cmd_tx.send(DaemonCommand::SendMessage {
            session_id: self.state.active_session_id.clone(),
            project: self.state.active_project.clone(),
            harness: draft_harness,
            content: content_to_send,
            attachment_ids,
            temp_queued_id: None,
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

    pub(crate) fn harness_code_buf(
        &self,
        harness: gv_protocol::HarnessSelectionId,
    ) -> Option<&TextBuffer> {
        match harness {
            gv_protocol::HarnessSelectionId::ClaudeCode => Some(&self.claude_auth_code_buf),
            _ => None,
        }
    }

    pub(crate) fn harness_code_buf_mut(
        &mut self,
        harness: gv_protocol::HarnessSelectionId,
    ) -> Option<&mut TextBuffer> {
        match harness {
            gv_protocol::HarnessSelectionId::ClaudeCode => Some(&mut self.claude_auth_code_buf),
            _ => None,
        }
    }

    pub(crate) fn clear_harness_code_input(&mut self, harness: gv_protocol::HarnessSelectionId) {
        match harness {
            gv_protocol::HarnessSelectionId::ClaudeCode => self.claude_auth_code_buf.clear(),
            _ => return,
        }
        if self
            .state
            .harness_code_target
            .as_ref()
            .is_some_and(|(h, _)| *h == harness)
        {
            self.state.harness_code_target = None;
            if self.active_input == ActiveInput::HarnessAuthCode {
                self.active_input = ActiveInput::Composer;
            }
        }
    }

    pub(crate) fn close_settings_modal(&mut self) {
        self.state.settings_open = false;
        self.state.harness_code_target = None;
        self.claude_auth_code_buf.clear();
        self.cred_key_buf.clear();
        self.cred_val_buf.clear();
        self.settings_filter_buf.clear();
        self.settings_model_search_buf.clear();
        self.active_input = ActiveInput::Composer;
    }

    fn active_buffer_mut(&mut self) -> Option<(&mut TextBuffer, bool)> {
        match self.active_input {
            ActiveInput::Composer => Some((&mut self.composer_buf, true)),
            ActiveInput::FleetSteer => Some((&mut self.steer_buf, false)),
            ActiveInput::DiffComment => Some((&mut self.diff_comment_buf, false)),
            ActiveInput::Terminal => Some((&mut self.terminal_buf, false)),
            ActiveInput::CommandPalette => Some((&mut self.palette_buf, false)),
            ActiveInput::ModelSearch => Some((&mut self.model_search_buf, false)),
            ActiveInput::RenameSession => Some((&mut self.rename_buf, false)),
            ActiveInput::MemorySearch => Some((&mut self.memory_search_buf, false)),
            ActiveInput::MemoryAdd => Some((&mut self.memory_add_buf, false)),
            ActiveInput::MemoryEdit => Some((&mut self.memory_edit_buf, false)),
            ActiveInput::KnowledgeQuery => Some((&mut self.knowledge_query_buf, false)),
            ActiveInput::CalendarTitle => Some((&mut self.calendar_title_buf, false)),
            ActiveInput::CapabilitySearch => Some((&mut self.cap_search_buf, false)),
            ActiveInput::SettingsFilter => Some((&mut self.settings_filter_buf, false)),
            ActiveInput::SettingsModelSearch => Some((&mut self.settings_model_search_buf, false)),
            ActiveInput::HarnessAuthCode => {
                let (target, _) = self.state.harness_code_target.as_ref()?;
                let target = *target;
                self.harness_code_buf_mut(target).map(|buf| (buf, false))
            }
            ActiveInput::ConfigKey => Some((&mut self.config_key_buf, false)),
            ActiveInput::ConfigValue => Some((&mut self.config_val_buf, false)),
            ActiveInput::DenyReason => Some((&mut self.deny_reason_buf, false)),
            ActiveInput::WorkCreate => Some((&mut self.work_create_buf, false)),
            ActiveInput::MailTo => Some((&mut self.mail_to_buf, false)),
            ActiveInput::MailSubject => Some((&mut self.mail_subject_buf, false)),
            ActiveInput::MailBody => Some((&mut self.mail_body_buf, true)),
            ActiveInput::McpName => Some((&mut self.mcp_name_buf, false)),
            ActiveInput::McpCommand => Some((&mut self.mcp_cmd_buf, false)),
            ActiveInput::CredentialKey => Some((&mut self.cred_key_buf, false)),
            ActiveInput::CredentialVal => Some((&mut self.cred_val_buf, false)),
            ActiveInput::ProfileVal => Some((&mut self.profile_val_buf, false)),
            ActiveInput::OccasionTitle => Some((&mut self.occasion_title_buf, false)),
            ActiveInput::PrincipalName => Some((&mut self.principal_name_buf, false)),
        }
    }

    fn handle_key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.last_viewport_width_px = window.viewport_size().width.into();
        if self.active_input == ActiveInput::RenameSession {
            self.clear_hidden_rename_if_needed();
        }
        let key = event.keystroke.key.as_str();
        let mods = &event.keystroke.modifiers;

        // Top-most destructive confirmation modal owns ALL keyboard input while open.
        if self.state.pending_confirm.is_some() {
            if key == "escape" {
                self.state.pending_confirm = None;
                cx.notify();
            }
            return;
        }

        // Settings modal intercept: block global shortcuts and non-Settings inputs.
        if self.state.settings_open {
            if key == "escape" {
                if self.active_input == ActiveInput::SettingsFilter
                    && !self.settings_filter_buf.value.is_empty()
                {
                    self.settings_filter_buf.clear();
                } else if self.active_input == ActiveInput::SettingsModelSearch
                    && !self.settings_model_search_buf.value.is_empty()
                {
                    self.settings_model_search_buf.clear();
                } else {
                    self.close_settings_modal();
                }
                cx.notify();
                return;
            }
            let settings_input_allowed = match self.active_input {
                ActiveInput::SettingsFilter => true,
                ActiveInput::ConfigKey | ActiveInput::ConfigValue => matches!(
                    self.state.settings_page,
                    gv_state::SettingsPage::DecisionModels
                        | gv_state::SettingsPage::Memory
                        | gv_state::SettingsPage::Daemon
                ),
                ActiveInput::SettingsModelSearch => {
                    self.state.settings_page == gv_state::SettingsPage::Models
                }
                ActiveInput::HarnessAuthCode => {
                    self.state.settings_page == gv_state::SettingsPage::Models
                        && self.state.harness_code_target.is_some()
                }
                ActiveInput::CredentialKey | ActiveInput::CredentialVal => {
                    self.state.settings_page == gv_state::SettingsPage::Credentials
                }
                ActiveInput::ProfileVal | ActiveInput::PrincipalName => {
                    self.state.settings_page == gv_state::SettingsPage::Account
                }
                _ => false,
            };
            if !settings_input_allowed {
                return;
            }
        } else if self.state.command_palette_open {
            if key == "escape" || ((mods.control || mods.platform) && key == "k") {
                self.state.command_palette_open = false;
                self.state.session_search_hits.clear();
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
                    self.clear_hidden_rename_if_needed();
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

        // Ctrl/Cmd+Enter steers an active turn immediately from the composer
        // Do not route keystrokes to the hidden Chat composer while viewing another section.
        if !self.state.settings_open
            && !self.state.command_palette_open
            && !self.state.has_any_popover()
            && self.active_input == ActiveInput::Composer
            && self.state.active_section != NavSection::Chat
        {
            return;
        }

        if self.active_input == ActiveInput::Composer
            && self.state.is_turn_in_flight
            && (mods.control || mods.platform)
            && key == "enter"
        {
            self.steer_active_turn(cx);
            return;
        }

        // Floating Slash Command keyboard navigation (Up/Down/Tab/Enter/Escape)
        if self.active_input == ActiveInput::Composer
            && self.state.editing_message_id.is_none()
            && self.state.editing_queued_id.is_none()
            && self.composer_buf.value.starts_with('/')
        {
            let matches = chat_view::matching_slash_commands(&self.composer_buf.value);
            if !matches.is_empty() {
                if key == "escape" {
                    self.composer_buf.clear();
                    self.state.slash_selected_idx = 0;
                    cx.notify();
                    return;
                }
                if key == "down" {
                    let cur = self.state.slash_selected_idx.min(matches.len() - 1);
                    self.state.slash_selected_idx = (cur + 1) % matches.len();
                    cx.notify();
                    return;
                }
                if key == "up" {
                    let cur = self.state.slash_selected_idx.min(matches.len() - 1);
                    self.state.slash_selected_idx = if cur == 0 { matches.len() - 1 } else { cur - 1 };
                    cx.notify();
                    return;
                }
                if key == "tab" {
                    let cur = self.state.slash_selected_idx.min(matches.len() - 1);
                    self.composer_buf.set(matches[cur].0.to_string());
                    cx.notify();
                    return;
                }
                if key == "enter" && !mods.shift {
                    let cur = self.state.slash_selected_idx.min(matches.len() - 1);
                    let chosen = matches[cur].0.to_string();
                    self.composer_buf.clear();
                    self.state.slash_selected_idx = 0;
                    self.submit_chat_prompt(chosen, cx);
                    return;
                }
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
                if let Some((buf, multiline)) = self.active_buffer_mut()
                    && buf.push_sanitized(&text, multiline)
                {
                    match active {
                        ActiveInput::CommandPalette => {
                            self.state.palette_selected_idx = 0;
                            let q = self.palette_buf.value.trim().to_string();
                            if q.len() >= 2 {
                                let _ = self.cmd_tx.send(DaemonCommand::SearchChatMessages(q));
                            } else {
                                self.state.session_search_hits.clear();
                            }
                        }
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
            if let Some((buf, _)) = self.active_buffer_mut() {
                let current = buf.value.clone();
                if !current.is_empty() {
                    cx.write_to_clipboard(ClipboardItem::new_string(current));
                }
            }
            return;
        }

        let active = self.active_input;
        let Some((buf, multiline)) = self.active_buffer_mut() else {
            return;
        };
        let action = buf.handle_key_down(event, multiline);

        match (active, action) {
            (ActiveInput::CommandPalette, KeyAction::Changed) => {
                self.state.palette_selected_idx = 0;
                let q = self.palette_buf.value.trim().to_string();
                if q.len() >= 2 {
                    let _ = self.cmd_tx.send(DaemonCommand::SearchChatMessages(q));
                } else {
                    self.state.session_search_hits.clear();
                }
                cx.notify();
            }
            (ActiveInput::ModelSearch, KeyAction::Changed) => {
                self.state.model_picker_selected_idx = 0;
                cx.notify();
            }
            (ActiveInput::Composer, KeyAction::Changed) => {
                self.composer_history.reset_cursor();
                self.state.slash_selected_idx = 0;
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
                    let _ = self.cmd_tx.send(DaemonCommand::SelectSessionModel {
                        session_id: self.state.active_session_id.clone(),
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
            (ActiveInput::HarnessAuthCode, KeyAction::Submit) => {
                if let Some((harness, _)) = self.state.harness_code_target.clone()
                    && let Some(code_buf) = self.harness_code_buf(harness)
                {
                    let code = code_buf.value.trim().to_string();
                    // Resolve the live flow_id from current state and only submit while waiting for a code.
                    if !code.is_empty()
                        && let Some(flow) = self.state.harness_auth_flows.get(harness.as_str())
                        && flow.accepts_code
                        && flow.phase == "waiting"
                    {
                        let flow_id = flow.flow_id.clone();
                        let _ = self.cmd_tx.send(DaemonCommand::SubmitHarnessAuthCode {
                            harness,
                            flow_id,
                            code,
                        });
                        self.clear_harness_code_input(harness);
                    }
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
            (ActiveInput::HarnessAuthCode, KeyAction::Escape) => {
                self.state.harness_code_target = None;
                self.state.settings_open = false;
                self.active_input = ActiveInput::Composer;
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
            (ActiveInput::DenyReason, KeyAction::Submit) => {
                if let Some(target_id) = self.state.denying_approval_id.take()
                    && let Some(item) = self.state.approvals.iter().find(|a| a.id == target_id)
                {
                    let rev = item.revision;
                    let reason = std::mem::take(&mut self.deny_reason_buf.value);
                    self.deny_reason_buf.cursor = 0;
                    let trimmed = reason.trim().to_string();
                    let _ = self.cmd_tx.send(DaemonCommand::DenyItem {
                        id: target_id,
                        expected_revision: rev,
                        reason: if trimmed.is_empty() { None } else { Some(trimmed) },
                    });
                } else {
                    self.deny_reason_buf.clear();
                }
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::DenyReason, KeyAction::Escape) => {
                self.state.denying_approval_id = None;
                self.deny_reason_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::MemoryEdit, KeyAction::Submit) => {
                if let Some(mem_id) = self.state.memory_editing_id.take() {
                    let summary = std::mem::take(&mut self.memory_edit_buf.value);
                    self.memory_edit_buf.cursor = 0;
                    let trimmed = summary.trim().to_string();
                    if !trimmed.is_empty() {
                        let _ = self.cmd_tx.send(DaemonCommand::UpdateMemory {
                            id: mem_id,
                            summary: trimmed,
                            detail: None,
                        });
                    }
                }
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::MemoryEdit, KeyAction::Escape) => {
                self.state.memory_editing_id = None;
                self.memory_edit_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::WorkCreate, KeyAction::Submit) => {
                let title = std::mem::take(&mut self.work_create_buf.value);
                self.work_create_buf.cursor = 0;
                let trimmed = title.trim().to_string();
                if !trimmed.is_empty() {
                    let _ = self.cmd_tx.send(DaemonCommand::CreateTask {
                        title: trimmed,
                        description: None,
                    });
                }
                self.state.new_work_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::WorkCreate, KeyAction::Escape) => {
                self.state.new_work_open = false;
                self.work_create_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::OccasionTitle, KeyAction::Submit) => {
                let title = std::mem::take(&mut self.occasion_title_buf.value);
                self.occasion_title_buf.cursor = 0;
                let trimmed = title.trim().to_string();
                if !trimmed.is_empty() {
                    let (start, _) = default_event_iso_window();
                    let date = start.get(0..10).unwrap_or("2026-12-31").to_string();
                    let _ = self.cmd_tx.send(DaemonCommand::ProposeOccasion {
                        title: trimmed,
                        date,
                    });
                }
                self.state.adding_occasion_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::OccasionTitle, KeyAction::Escape) => {
                self.state.adding_occasion_open = false;
                self.occasion_title_buf.clear();
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::PrincipalName, KeyAction::Submit) => {
                let name = std::mem::take(&mut self.principal_name_buf.value);
                self.principal_name_buf.cursor = 0;
                let trimmed = name.trim().to_string();
                if !trimmed.is_empty() {
                    let _ = self.cmd_tx.send(DaemonCommand::CreatePrincipal(trimmed));
                }
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::PrincipalName | ActiveInput::ProfileVal | ActiveInput::CredentialKey | ActiveInput::CredentialVal | ActiveInput::MailTo | ActiveInput::MailSubject | ActiveInput::MailBody | ActiveInput::McpName | ActiveInput::McpCommand, KeyAction::Escape) => {
                self.state.composing_mail_open = false;
                self.state.adding_mcp_open = false;
                self.active_input = ActiveInput::Composer;
                cx.notify();
            }
            (ActiveInput::ProfileVal, KeyAction::Submit) => {
                let val = std::mem::take(&mut self.profile_val_buf.value);
                self.profile_val_buf.cursor = 0;
                let trimmed = val.trim().to_string();
                if !trimmed.is_empty() {
                    let _ = self.cmd_tx.send(DaemonCommand::SetOwnerProfile {
                        key: "identity.name".into(),
                        value: trimmed,
                    });
                }
                cx.notify();
            }
            (ActiveInput::CredentialKey | ActiveInput::CredentialVal, KeyAction::Submit) => {
                let k = self.cred_key_buf.value.trim().to_string();
                let v = self.cred_val_buf.value.trim().to_string();
                if !k.is_empty() && !v.is_empty() {
                    if matches!(
                        k.as_str(),
                        "openai" | "anthropic" | "google" | "openrouter" | "xai" | "groq"
                    ) {
                        let _ = self.cmd_tx.send(DaemonCommand::SetProviderApiKey {
                            provider: k,
                            api_key: v,
                        });
                    } else {
                        let _ = self.cmd_tx.send(DaemonCommand::SetCredential { key: k, value: v });
                    }
                    self.cred_key_buf.clear();
                    self.cred_val_buf.clear();
                }
                cx.notify();
            }
            (ActiveInput::MailTo | ActiveInput::MailSubject | ActiveInput::MailBody, KeyAction::Submit) => {
                let to = self.mail_to_buf.value.trim().to_string();
                let subject = self.mail_subject_buf.value.trim().to_string();
                let body = self.mail_body_buf.value.trim().to_string();
                if !to.is_empty() && !subject.is_empty() && !body.is_empty() {
                    let _ = self.cmd_tx.send(DaemonCommand::SendEmail {
                        to,
                        subject,
                        text: body,
                    });
                    self.mail_to_buf.clear();
                    self.mail_subject_buf.clear();
                    self.mail_body_buf.clear();
                    self.state.composing_mail_open = false;
                    self.active_input = ActiveInput::Composer;
                } else {
                    self.state.status_notice =
                        Some("Fill in To, Subject, and Message body before sending.".into());
                }
                cx.notify();
            }
            (ActiveInput::McpName | ActiveInput::McpCommand, KeyAction::Submit) => {
                let name = self.mcp_name_buf.value.trim().to_string();
                let cmd = self.mcp_cmd_buf.value.trim().to_string();
                if !name.is_empty() && !cmd.is_empty() {
                    let _ = self.cmd_tx.send(DaemonCommand::UpsertMcpServer {
                        name,
                        command: cmd,
                    });
                    self.mcp_name_buf.clear();
                    self.mcp_cmd_buf.clear();
                    self.state.adding_mcp_open = false;
                    self.active_input = ActiveInput::Composer;
                }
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
                if self.state.editing_message_id.is_some()
                    || self.state.editing_queued_id.is_some()
                {
                    self.state.editing_message_id = None;
                    self.state.editing_queued_id = None;
                    self.composer_buf.clear();
                } else if self.state.has_any_popover() {
                    self.state.close_all_popovers();
                } else if self.state.is_turn_in_flight {
                    if let Some(sid) = self.state.active_session_id.clone() {
                        let _ = self
                            .cmd_tx
                            .send(DaemonCommand::CancelTurn { session_id: sid });
                        self.state.status_notice = Some("Stopping turn…".into());
                    } else {
                        self.state.is_turn_in_flight = false;
                        self.state.active_turn_id = None;
                    }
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
        self.last_viewport_width_px = width_px;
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
            .children(self.render_confirm_modal(t, width_px, cx))
            .children(self.render_floating_toast(t, cx))
    }
}

impl GoodVibesDesktop {
    fn render_floating_toast(
        &self,
        t: ThemeTokens,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Stateful<Div>> {
        let notice = self.state.status_notice.as_ref()?;
        if self.state.settings_open {
            return None;
        }
        Some(
            div()
                .id("floating-status-toast")
                .absolute()
                .top(px(58.0))
                .right(px(20.0))
                .max_w(px(380.0))
                .px_3p5()
                .py_2p5()
                .rounded(px(12.0))
                .bg(c(t.glass_solid))
                .border_1()
                .border_color(c(t.line_strong))
                .shadow(views::popover_shadow())
                .occlude()
                .on_click(cx.listener(|_, _, _, cx| {
                    cx.stop_propagation();
                }))
                .flex()
                .items_center()
                .justify_between()
                .gap_3()
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(views::status_dot(t.accent, 6.5))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .text_size(px(12.5))
                                .line_height(px(18.0))
                                .text_color(c(t.text))
                                .child(notice.clone()),
                        ),
                )
                .child(
                    div()
                        .id("floating-toast-dismiss")
                        .w(px(22.0))
                        .h(px(22.0))
                        .rounded(px(5.0))
                        .hover(|s| s.bg(views::hover_bg(t)))
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, _, cx| {
                            cx.stop_propagation();
                            this.state.status_notice = None;
                            cx.notify();
                        }))
                        .child(icons::icon(icons::Icon::X, 12.5, t.text_3)),
                ),
        )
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
