//! UI-agnostic reactive application state for GoodVibes Desktop.
//!
//! Mirrors GoodVibes WebUI's full navigation map (`Chat`, `Work`, `Library`,
//! `Personal`, `Places`), segmented view tabs, 12-topic Settings dialog,
//! sidebar auto-collapse geometry, right-hand drawers (`Fleet`, `Diff`,
//! `Approvals`, `Terminal`), popovers, and master-detail selections.

use std::collections::{HashMap, HashSet};

use gv_diff::{DiffFile, InlineReviewComment, LocalWorktreeInfo};
use gv_protocol::{
    AccountProviderEntry, AutomationJobItem, CalendarEventItem, CapabilityItem, ChatMessage,
    ChatSearchHit, CheckinReceipt, CheckpointRestorePreviewResponse, CheckpointSummary,
    CiWatchItem, CompanionChatSession, DaemonStatus, EmailInboxMessage, EmailReadResponse,
    FleetProcessNode, HarnessCatalogEntry, HarnessSelectionId, KnowledgeNodeItem, KnowledgeStatus,
    McpDriftedTool, McpServerEntry, McpToolEntry, MemoryRecordItem, ModelCatalogItem, OccasionItem,
    PendingApproval, PowerStatusResponse, PrincipalItem, QueuedMessageItem, RemotePairRequestItem,
    RemotePeerItem, RevertHunkPreviewResponse, ReviewSnapshot, RewindPlanResponse,
    RouteBindingItem, RuntimeMetricsSummary, SecuritySettingItem, VoiceStatusResponse, WorkItem,
    WorkspaceProject,
};
use gv_theme::{Density, ThemeMode, layout};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavSection {
    Chat,
    Work,
    Library,
    Personal,
    Places,
}

impl NavSection {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Chat => "Chat",
            Self::Work => "Work",
            Self::Library => "Library",
            Self::Personal => "Personal",
            Self::Places => "Places",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkTab {
    All,
    Sessions,
    Agents,
    Processes,
    Approvals,
    Checkpoints,
}

impl WorkTab {
    pub const ALL: [Self; 6] = [
        Self::All,
        Self::Sessions,
        Self::Agents,
        Self::Processes,
        Self::Approvals,
        Self::Checkpoints,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Sessions => "Sessions",
            Self::Agents => "Agents",
            Self::Processes => "Processes",
            Self::Approvals => "Approvals",
            Self::Checkpoints => "Checkpoints",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LibraryTab {
    Memory,
    Knowledge,
    Review,
}

impl LibraryTab {
    pub const ALL: [Self; 3] = [Self::Memory, Self::Knowledge, Self::Review];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Memory => "Memory",
            Self::Knowledge => "Knowledge",
            Self::Review => "Review",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PersonalTab {
    Calendar,
    Mail,
    Occasions,
    CheckIns,
}

impl PersonalTab {
    pub const ALL: [Self; 4] = [Self::Calendar, Self::Mail, Self::Occasions, Self::CheckIns];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Calendar => "Calendar",
            Self::Mail => "Mail",
            Self::Occasions => "Occasions",
            Self::CheckIns => "Check-ins",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlacesTab {
    Mcp,
    Capabilities,
    Worktrees,
    Devices,
}

impl PlacesTab {
    pub const ALL: [Self; 4] = [
        Self::Mcp,
        Self::Capabilities,
        Self::Worktrees,
        Self::Devices,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Mcp => "MCP Workbench",
            Self::Capabilities => "Capabilities",
            Self::Worktrees => "Worktrees",
            Self::Devices => "Devices & Remote",
        }
    }
}

/// Twelve settings pages matching `packages/engine/platform/src/platform/config/setting-topics.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsPage {
    LookAndFeel,
    Models,
    DecisionModels,
    Safety,
    Credentials,
    Tools,
    Sessions,
    Memory,
    Account,
    Channels,
    Automation,
    Daemon,
}

impl SettingsPage {
    pub const ALL: [Self; 12] = [
        Self::LookAndFeel,
        Self::Models,
        Self::DecisionModels,
        Self::Safety,
        Self::Credentials,
        Self::Tools,
        Self::Sessions,
        Self::Memory,
        Self::Account,
        Self::Channels,
        Self::Automation,
        Self::Daemon,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::LookAndFeel => "Look & Feel",
            Self::Models => "Models & Harnesses",
            Self::DecisionModels => "Decision Models",
            Self::Safety => "Safety & Permissions",
            Self::Credentials => "Credentials & Accounts",
            Self::Tools => "Tools, MCP & Agents",
            Self::Sessions => "Sessions & Checkpoints",
            Self::Memory => "Memory",
            Self::Account => "Account & People",
            Self::Channels => "Voice, Channels & Mail",
            Self::Automation => "Check-ins & Automation",
            Self::Daemon => "Network, Devices & Daemon",
        }
    }

    pub const fn description(self) -> &'static str {
        match self {
            Self::LookAndFeel => "Theme, density, and sidebar layout preferences.",
            Self::Models => "Active model, session harness, and provider routing.",
            Self::DecisionModels => "Jev judgment models, fallbacks, and policy overrides.",
            Self::Safety => "Approval posture (Ask me / Jev decides / Plan / YOLO) and security checks.",
            Self::Credentials => "Provider subscriptions, OAuth freshness, and operator token status.",
            Self::Tools => "Per-provider CLI harnesses (provider.harnesses), MCP servers, and worktrees.",
            Self::Sessions => "Companion sessions, checkpoints, and rewind retention.",
            Self::Memory => "Memory spine diagnostics, search, and provenance.",
            Self::Account => "Operator identity and configured principals.",
            Self::Channels => "Connected messaging channels, routes, mail, and voice status.",
            Self::Automation => "Scheduled jobs, proactive check-ins, and CI watches.",
            Self::Daemon => "Local daemon health, power keep-awake, paired devices, and raw config editor.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RightPanel {
    None,
    Fleet,
    Diff,
    Approvals,
    Terminal,
}

impl RightPanel {
    pub fn width_px(self) -> f32 {
        match self {
            Self::None => 0.0,
            Self::Fleet | Self::Diff | Self::Approvals | Self::Terminal => {
                layout::FLEET_DRAWER_WIDTH_PX
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonConnectionState {
    Connecting,
    Connected,
    Unreachable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SseLaneStatus {
    Connecting,
    Live,
    Reconnecting,
}

/// Flattened hierarchical Fleet Process Tree row for O(n) rendering.
#[derive(Debug, Clone)]
pub struct FleetTreeRow {
    pub node: FleetProcessNode,
    pub depth: usize,
    pub child_count: usize,
}

/// Live tool call card shown inline during an active chat turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveToolActivity {
    pub call_id: Option<String>,
    pub tool_name: String,
    pub status: String,
    pub detail: Option<String>,
}

/// Pending single-hunk revert preview waiting for operator confirmation.
#[derive(Debug, Clone)]
pub struct PendingHunkRevert {
    pub path: String,
    pub hunk: String,
    pub preview: RevertHunkPreviewResponse,
}

#[derive(Debug, Clone)]
pub struct DesktopState {
    pub theme_mode: ThemeMode,
    pub density: Density,
    pub sidebar_pinned: bool,
    pub sidebar_collapsed_manual: bool,

    pub active_section: NavSection,
    pub work_tab: WorkTab,
    pub library_tab: LibraryTab,
    pub personal_tab: PersonalTab,
    pub places_tab: PlacesTab,
    pub right_panel: RightPanel,

    // Modals & Popovers
    pub command_palette_open: bool,
    pub settings_open: bool,
    pub settings_page: SettingsPage,
    pub project_picker_open: bool,
    pub harness_picker_open: bool,
    pub model_picker_open: bool,
    pub perm_picker_open: bool,
    pub account_menu_open: bool,
    pub composer_plus_open: bool,
    pub adding_memory_open: bool,
    pub renaming_session_id: Option<String>,
    pub ask_details_expanded: bool,

    // Daemon & SSE
    pub daemon_url: String,
    pub daemon_authenticated: bool,
    pub daemon_connection: DaemonConnectionState,
    pub sse_status: SseLaneStatus,
    pub daemon_status: Option<DaemonStatus>,
    pub daemon_error: Option<String>,
    pub power_status: Option<PowerStatusResponse>,
    pub voice_status: Option<VoiceStatusResponse>,

    // Projects & Worktrees
    pub active_project: Option<String>,
    pub projects: Vec<WorkspaceProject>,
    pub local_worktrees: Vec<LocalWorktreeInfo>,

    // Chat
    pub sessions: Vec<CompanionChatSession>,
    pub active_session_id: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub streaming_assistant: Option<String>,
    pub is_turn_in_flight: bool,
    pub live_tool_activities: Vec<LiveToolActivity>,
    pub queued_messages: Vec<QueuedMessageItem>,
    pub session_search_hits: Vec<ChatSearchHit>,
    pub copied_feedback_id: Option<String>,

    // Harnesses, Models & Permissions
    pub harnesses: Vec<HarnessCatalogEntry>,
    pub session_harness: HarnessSelectionId,
    /// Per-provider concurrent CLI harness routing (`provider.harnesses`).
    /// GoodVibes Native is always the default for unmapped providers.
    pub provider_harnesses: std::collections::BTreeMap<String, HarnessSelectionId>,
    pub permission_mode: String,
    pub models: Vec<ModelCatalogItem>,
    pub current_model: Option<String>,
    pub current_model_route: Option<String>,
    pub current_model_effort: Option<String>,
    pub model_provider_filter: Option<String>,
    pub model_picker_selected_idx: usize,
    pub palette_selected_idx: usize,

    // Work, Fleet, Approvals, Checkpoints, CI Watches
    pub fleet_nodes: Vec<FleetProcessNode>,
    pub selected_fleet_node_id: Option<String>,
    pub work_items: Vec<WorkItem>,
    pub approvals: Vec<PendingApproval>,
    pub ci_watches: Vec<CiWatchItem>,
    pub checkpoints: Vec<CheckpointSummary>,
    pub selected_checkpoint_id: Option<String>,
    pub checkpoint_diff_preview: Option<String>,
    pub pending_restore_preview: Option<CheckpointRestorePreviewResponse>,
    pub pending_rewind_plan: Option<RewindPlanResponse>,

    // Diff & Inline Review Comments
    pub diff_files: Vec<DiffFile>,
    pub expanded_diff_files: HashSet<String>,
    pub review_comments: Vec<InlineReviewComment>,
    pub commenting_target: Option<(String, u32)>,
    pub pending_hunk_revert: Option<PendingHunkRevert>,

    // Places: MCP, Capabilities, Devices/Remote
    pub mcp_servers: Vec<McpServerEntry>,
    pub mcp_tools: Vec<McpToolEntry>,
    pub mcp_drifted: Vec<McpDriftedTool>,
    pub selected_mcp_server: Option<String>,
    pub capabilities: Vec<CapabilityItem>,
    pub remote_peers: Vec<RemotePeerItem>,
    pub remote_pair_requests: Vec<RemotePairRequestItem>,

    // Library: Memory, Knowledge, Review
    pub memory_records: Vec<MemoryRecordItem>,
    pub selected_memory_id: Option<String>,
    pub memory_add_class: String,
    pub knowledge_status: Option<KnowledgeStatus>,
    pub knowledge_nodes: Vec<KnowledgeNodeItem>,
    pub knowledge_query_result: Option<String>,
    pub review_snapshot: Option<ReviewSnapshot>,

    // Personal: Calendar, Mail, Occasions, Check-ins
    pub calendar_events: Vec<CalendarEventItem>,
    pub adding_calendar_open: bool,
    pub email_messages: Vec<EmailInboxMessage>,
    pub selected_email_uid: Option<u64>,
    pub selected_email_body: Option<EmailReadResponse>,
    pub occasions: Vec<OccasionItem>,
    pub checkin_receipts: Vec<CheckinReceipt>,

    // Settings domain snapshots
    pub security_settings: Vec<SecuritySettingItem>,
    pub account_providers: Vec<AccountProviderEntry>,
    pub principals: Vec<PrincipalItem>,
    pub route_bindings: Vec<RouteBindingItem>,
    pub automation_jobs: Vec<AutomationJobItem>,
    pub runtime_metrics: Option<RuntimeMetricsSummary>,
    pub config_inspect_result: Option<String>,

    pub status_notice: Option<String>,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            theme_mode: ThemeMode::Dark,
            density: Density::Comfortable,
            sidebar_pinned: false,
            sidebar_collapsed_manual: false,
            active_section: NavSection::Chat,
            work_tab: WorkTab::All,
            library_tab: LibraryTab::Memory,
            personal_tab: PersonalTab::Calendar,
            places_tab: PlacesTab::Mcp,
            // Start calm and unobstructed like WebUI (sidebar expanded, no drawer forced open)
            right_panel: RightPanel::None,
            command_palette_open: false,
            settings_open: false,
            settings_page: SettingsPage::LookAndFeel,
            project_picker_open: false,
            harness_picker_open: false,
            model_picker_open: false,
            perm_picker_open: false,
            account_menu_open: false,
            composer_plus_open: false,
            adding_memory_open: false,
            renaming_session_id: None,
            ask_details_expanded: false,
            daemon_url: "http://127.0.0.1:3421".to_string(),
            daemon_authenticated: false,
            daemon_connection: DaemonConnectionState::Connecting,
            sse_status: SseLaneStatus::Connecting,
            daemon_status: None,
            daemon_error: None,
            power_status: None,
            voice_status: None,
            active_project: None,
            projects: Vec::new(),
            local_worktrees: Vec::new(),
            sessions: Vec::new(),
            active_session_id: None,
            messages: Vec::new(),
            streaming_assistant: None,
            is_turn_in_flight: false,
            live_tool_activities: Vec::new(),
            queued_messages: Vec::new(),
            session_search_hits: Vec::new(),
            copied_feedback_id: None,
            harnesses: default_harness_catalog(),
            session_harness: HarnessSelectionId::Native,
            provider_harnesses: std::collections::BTreeMap::new(),
            permission_mode: "ask-me".into(),
            models: Vec::new(),
            current_model: None,
            current_model_route: None,
            current_model_effort: None,
            model_provider_filter: None,
            model_picker_selected_idx: 0,
            palette_selected_idx: 0,
            fleet_nodes: Vec::new(),
            selected_fleet_node_id: None,
            work_items: Vec::new(),
            approvals: Vec::new(),
            ci_watches: Vec::new(),
            checkpoints: Vec::new(),
            selected_checkpoint_id: None,
            checkpoint_diff_preview: None,
            pending_restore_preview: None,
            pending_rewind_plan: None,
            diff_files: Vec::new(),
            expanded_diff_files: HashSet::new(),
            review_comments: Vec::new(),
            commenting_target: None,
            pending_hunk_revert: None,
            mcp_servers: Vec::new(),
            mcp_tools: Vec::new(),
            mcp_drifted: Vec::new(),
            selected_mcp_server: None,
            capabilities: Vec::new(),
            remote_peers: Vec::new(),
            remote_pair_requests: Vec::new(),
            memory_records: Vec::new(),
            selected_memory_id: None,
            memory_add_class: "fact".into(),
            knowledge_status: None,
            knowledge_nodes: Vec::new(),
            knowledge_query_result: None,
            review_snapshot: None,
            calendar_events: Vec::new(),
            adding_calendar_open: false,
            email_messages: Vec::new(),
            selected_email_uid: None,
            selected_email_body: None,
            occasions: Vec::new(),
            checkin_receipts: Vec::new(),
            security_settings: Vec::new(),
            account_providers: Vec::new(),
            principals: Vec::new(),
            route_bindings: Vec::new(),
            automation_jobs: Vec::new(),
            runtime_metrics: None,
            config_inspect_result: None,
            status_notice: None,
        }
    }
}

impl DesktopState {
    pub fn close_all_popovers(&mut self) {
        self.project_picker_open = false;
        self.harness_picker_open = false;
        self.model_picker_open = false;
        self.perm_picker_open = false;
        self.account_menu_open = false;
        self.composer_plus_open = false;
    }

    pub fn has_any_popover(&self) -> bool {
        self.project_picker_open
            || self.harness_picker_open
            || self.model_picker_open
            || self.perm_picker_open
            || self.account_menu_open
            || self.composer_plus_open
    }

    /// Effective harness configured for a given provider (defaults to GoodVibes Native).
    pub fn provider_harness(&self, provider: &str) -> HarnessSelectionId {
        let canonical = canonicalize_harness_provider_id(provider);
        self.provider_harnesses
            .get(&canonical)
            .copied()
            .unwrap_or(HarnessSelectionId::Native)
    }

    /// Effective harness that will run the next chat turn:
    /// explicit non-native `session_harness` override wins; otherwise resolves
    /// `provider.harnesses` for the active model's provider, defaulting to Native.
    pub fn effective_chat_harness(&self) -> HarnessSelectionId {
        if self.session_harness != HarnessSelectionId::Native {
            return self.session_harness;
        }
        if let Some(model) = self.current_model.as_deref()
            && let Some((provider, _)) = model.split_once(':')
        {
            return self.provider_harness(provider);
        }
        HarnessSelectionId::Native
    }

    /// Exact WebUI `ShellContext.tsx` auto-collapse rule:
    /// Respect manual collapse; collapse to the 56px rail on narrow tiled windows
    /// (<900px) unless pinned, and whenever a right panel >= 400px is open unless
    /// pinned AND window width >= sidebarWidth + 880px.
    pub fn is_sidebar_collapsed(&self, window_width_px: f32) -> bool {
        if self.sidebar_collapsed_manual {
            return true;
        }
        let panel_w = self.right_panel.width_px();
        if panel_w >= layout::AUTO_COLLAPSE_PANEL_THRESHOLD_PX {
            if self.sidebar_pinned
                && window_width_px
                    >= layout::SIDEBAR_WIDTH_PX + layout::AUTO_COLLAPSE_PINNED_MIN_REMAINING_PX
            {
                return false;
            }
            return true;
        }
        if window_width_px < 900.0 && !self.sidebar_pinned {
            return true;
        }
        false
    }

    pub fn active_fleet_count(&self) -> usize {
        self.fleet_nodes
            .iter()
            .filter(|n| {
                !matches!(
                    n.state.as_str(),
                    "completed" | "failed" | "cancelled" | "stopped"
                )
            })
            .count()
    }

    pub fn attention_count(&self) -> usize {
        let fleet_attn = self
            .fleet_nodes
            .iter()
            .filter(|n| n.needs_attention.is_some())
            .count();
        self.approvals.len() + fleet_attn
    }

    pub fn total_diff_stats(&self) -> (usize, usize) {
        self.diff_files
            .iter()
            .fold((0, 0), |(a, d), f| (a + f.additions, d + f.deletions))
    }

    pub fn permission_mode_label(&self) -> &'static str {
        match self.permission_mode.as_str() {
            "ask-me" => "Ask me",
            "jev-decides" => "Jev decides",
            "plan" => "Plan",
            "just-vibes" => "Just vibes",
            "yolo" => "YOLO",
            _ => "Ask me",
        }
    }

    pub fn active_chat_title(&self) -> String {
        if let Some(sid) = &self.active_session_id
            && let Some(sess) = self.sessions.iter().find(|s| &s.id == sid)
            && let Some(title) = sess.title.as_deref().filter(|s| !s.trim().is_empty())
        {
            return title.to_string();
        }
        "New chat".to_string()
    }

    /// Filter and rank the model catalog (10,000+ entries) returning both the
    /// top `limit` ranked items AND the total number of matching models.
    pub fn filtered_and_ranked_models_with_total(
        &self,
        query: &str,
        limit: usize,
    ) -> (Vec<ModelCatalogItem>, usize) {
        let q = query.trim().to_lowercase();
        let active_key = self.current_model.as_deref().unwrap_or("");
        let active_provider = active_key.split(':').next().unwrap_or("");
        let filter_prov = self.model_provider_filter.as_deref();

        let configured_providers: HashSet<&str> = self
            .account_providers
            .iter()
            .filter(|p| p.configured)
            .map(|p| p.provider_id.as_str())
            .collect();

        let mut scored: Vec<(u8, &ModelCatalogItem)> = self
            .models
            .iter()
            .filter(|m| {
                if let Some(fp) = filter_prov {
                    if fp == "configured" {
                        if !configured_providers.is_empty()
                            && !configured_providers.contains(m.provider.as_str())
                        {
                            return false;
                        }
                    } else if !m.provider.eq_ignore_ascii_case(fp) {
                        return false;
                    }
                }
                if q.is_empty() {
                    return true;
                }
                let qid = m.qualified_id().to_lowercase();
                let lbl = m.label().to_lowercase();
                let prov = m.provider.to_lowercase();
                q.split_whitespace()
                    .all(|tok| qid.contains(tok) || lbl.contains(tok) || prov.contains(tok))
            })
            .map(|m| {
                let qid = m.qualified_id();
                let tier = if !active_key.is_empty() && qid == active_key {
                    0
                } else if !active_provider.is_empty() && m.provider == active_provider {
                    1
                } else if matches!(
                    m.provider.as_str(),
                    "openai" | "anthropic" | "google" | "gemini" | "xai" | "deepseek"
                ) {
                    2
                } else if configured_providers.contains(m.provider.as_str()) {
                    3
                } else {
                    4
                };
                (tier, m)
            })
            .collect();

        scored.sort_by(|(t_a, a), (t_b, b)| {
            t_a.cmp(t_b)
                .then_with(|| a.provider.cmp(&b.provider))
                .then_with(|| a.id.cmp(&b.id))
        });

        let total_matches = scored.len();
        let items = scored
            .into_iter()
            .take(limit)
            .map(|(_, m)| m.clone())
            .collect();
        (items, total_matches)
    }

    /// Filter and rank the model catalog (convenience returning just the top `limit` items).
    pub fn filtered_and_ranked_models(&self, query: &str, limit: usize) -> Vec<ModelCatalogItem> {
        self.filtered_and_ranked_models_with_total(query, limit).0
    }

    /// Build a deterministic hierarchical Fleet Process Tree:
    /// contracts -> attempt groups / units -> agent workers / hosted sessions.
    pub fn fleet_tree_rows(&self) -> Vec<FleetTreeRow> {
        let ids: HashSet<&str> = self.fleet_nodes.iter().map(|n| n.id.as_str()).collect();
        let mut children_by_parent: HashMap<Option<&str>, Vec<&FleetProcessNode>> = HashMap::new();
        for node in &self.fleet_nodes {
            let parent_key = node
                .parent_id
                .as_deref()
                .filter(|pid| ids.contains(pid) && *pid != node.id.as_str());
            children_by_parent.entry(parent_key).or_default().push(node);
        }
        for list in children_by_parent.values_mut() {
            list.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        }

        let mut rows = Vec::with_capacity(self.fleet_nodes.len());
        let mut visited = HashSet::new();

        fn visit<'a>(
            parent: Option<&'a str>,
            depth: usize,
            children_by_parent: &HashMap<Option<&'a str>, Vec<&'a FleetProcessNode>>,
            visited: &mut HashSet<&'a str>,
            out: &mut Vec<FleetTreeRow>,
        ) {
            if let Some(children) = children_by_parent.get(&parent) {
                for node in children {
                    if !visited.insert(node.id.as_str()) {
                        continue;
                    }
                    let child_count = children_by_parent
                        .get(&Some(node.id.as_str()))
                        .map_or(0, Vec::len);
                    out.push(FleetTreeRow {
                        node: (*node).clone(),
                        depth,
                        child_count,
                    });
                    visit(
                        Some(node.id.as_str()),
                        depth + 1,
                        children_by_parent,
                        visited,
                        out,
                    );
                }
            }
        }

        visit(None, 0, &children_by_parent, &mut visited, &mut rows);
        for node in &self.fleet_nodes {
            if visited.insert(node.id.as_str()) {
                rows.push(FleetTreeRow {
                    node: node.clone(),
                    depth: 0,
                    child_count: 0,
                });
            }
        }
        rows
    }
}

/// Canonicalize provider aliases into stable vendor buckets matching
/// `packages/engine/platform/src/platform/harnesses/routing.ts`.
pub fn canonicalize_harness_provider_id(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "anthropic" | "claude" | "claude-code" => "anthropic".to_string(),
        "openai" | "openai-codex" | "codex" => "openai".to_string(),
        "google" | "gemini" | "google-gemini" | "google-ai" | "antigravity" => "google".to_string(),
        other => other.to_string(),
    }
}

pub fn default_harness_catalog() -> Vec<HarnessCatalogEntry> {
    HarnessSelectionId::ALL
        .into_iter()
        .map(|id| HarnessCatalogEntry {
            id,
            title: id.display_name().to_string(),
            transport: match id {
                HarnessSelectionId::Native => "native",
                HarnessSelectionId::ClaudeCode => "claude-cli",
                HarnessSelectionId::Codex => "codex-app-server",
                HarnessSelectionId::Antigravity | HarnessSelectionId::Acp => "acp",
                HarnessSelectionId::OpenCode => "opencode-http",
            }
            .to_string(),
            available: matches!(id, HarnessSelectionId::Native),
            binary_path: None,
            setup_note: None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidebar_auto_collapse_matches_webui_shell_contract() {
        let mut state = DesktopState {
            right_panel: RightPanel::None,
            ..Default::default()
        };
        assert!(!state.is_sidebar_collapsed(1000.0));

        state.right_panel = RightPanel::Fleet;
        state.sidebar_pinned = false;
        assert!(state.is_sidebar_collapsed(1600.0));

        state.sidebar_pinned = true;
        assert!(state.is_sidebar_collapsed(1100.0));
        assert!(!state.is_sidebar_collapsed(1200.0));
    }

    #[test]
    fn fleet_tree_orders_contracts_groups_units_and_children_hierarchically() {
        let state = DesktopState {
            fleet_nodes: vec![
                FleetProcessNode {
                    id: "agent-1".into(),
                    kind: "agent".into(),
                    parent_id: Some("unit:ctr-1:u1".into()),
                    label: "Engineer (unit)".into(),
                    task: "Implement feature".into(),
                    state: "executing-tool".into(),
                    started_at: 20,
                    completed_at: None,
                    elapsed_ms: 500,
                    model: None,
                    provider: Some("claude-code".into()),
                    project_root: None,
                    current_activity: None,
                    needs_attention: None,
                    capabilities: Default::default(),
                },
                FleetProcessNode {
                    id: "contract:ctr-1".into(),
                    kind: "contract".into(),
                    parent_id: None,
                    label: "Refactor auth".into(),
                    task: "Refactor auth".into(),
                    state: "executing-tool".into(),
                    started_at: 10,
                    completed_at: None,
                    elapsed_ms: 1000,
                    model: None,
                    provider: None,
                    project_root: None,
                    current_activity: None,
                    needs_attention: None,
                    capabilities: Default::default(),
                },
                FleetProcessNode {
                    id: "unit:ctr-1:u1".into(),
                    kind: "contract-unit".into(),
                    parent_id: Some("contract:ctr-1".into()),
                    label: "u1 · OAuth check".into(),
                    task: "OAuth check".into(),
                    state: "executing-tool".into(),
                    started_at: 15,
                    completed_at: None,
                    elapsed_ms: 700,
                    model: None,
                    provider: Some("claude-code".into()),
                    project_root: None,
                    current_activity: None,
                    needs_attention: None,
                    capabilities: Default::default(),
                },
            ],
            ..Default::default()
        };

        let rows = state.fleet_tree_rows();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].node.id, "contract:ctr-1");
        assert_eq!(rows[0].depth, 0);
        assert_eq!(rows[1].node.id, "unit:ctr-1:u1");
        assert_eq!(rows[1].depth, 1);
        assert_eq!(rows[2].node.id, "agent-1");
        assert_eq!(rows[2].depth, 2);
    }

    #[test]
    fn ranked_models_pins_active_and_primary_providers_ahead_of_aggregators() {
        let state = DesktopState {
            current_model: Some("openai:gpt-6.2-sol".into()),
            models: vec![
                ModelCatalogItem {
                    id: "a-model".into(),
                    registry_key: Some("aihubmix:a-model".into()),
                    provider: "aihubmix".into(),
                    display_name: Some("A Model".into()),
                },
                ModelCatalogItem {
                    id: "claude-sonnet-4".into(),
                    registry_key: Some("anthropic:claude-sonnet-4".into()),
                    provider: "anthropic".into(),
                    display_name: Some("Claude Sonnet 4".into()),
                },
                ModelCatalogItem {
                    id: "gpt-6.2-sol".into(),
                    registry_key: Some("openai:gpt-6.2-sol".into()),
                    provider: "openai".into(),
                    display_name: Some("Sol 6.2".into()),
                },
            ],
            ..Default::default()
        };

        let top = state.filtered_and_ranked_models("", 10);
        assert_eq!(top[0].qualified_id(), "openai:gpt-6.2-sol");
        assert_eq!(top[1].qualified_id(), "anthropic:claude-sonnet-4");
        assert_eq!(top[2].qualified_id(), "aihubmix:a-model");

        let sol = state.filtered_and_ranked_models("sol 6.2", 10);
        assert_eq!(sol.len(), 1);
        assert_eq!(sol[0].qualified_id(), "openai:gpt-6.2-sol");
    }
}
