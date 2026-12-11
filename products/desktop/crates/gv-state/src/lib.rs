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
    FleetProcessNode, HarnessAuthFlowSnapshot, HarnessAuthStatusResponse, HarnessCatalogEntry,
    HarnessDiscoveredModel, HarnessSelectionId, HarnessUsageLimitsResponse, KnowledgeNodeItem,
    KnowledgeStatus,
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

/// Thirteen settings pages matching `packages/engine/platform/src/platform/config/setting-topics.ts`.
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
    Payments,
    Daemon,
}

impl SettingsPage {
    pub const ALL: [Self; 13] = [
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
        Self::Payments,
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
            Self::Payments => "Payments & Spend",
            Self::Daemon => "Network, Devices & Daemon",
        }
    }

    pub const fn subtitle(self) -> &'static str {
        match self {
            Self::LookAndFeel => "Theme, density, display",
            Self::Models => "Subscriptions, routing, models",
            Self::DecisionModels => "Jev judgment & fallbacks",
            Self::Safety => "Posture, rules, security",
            Self::Credentials => "API keys & stored secrets",
            Self::Tools => "Harnesses, MCP, worktrees",
            Self::Sessions => "History, checkpoints, rewind",
            Self::Memory => "Index, diagnostics, recall",
            Self::Account => "Owner profile & principals",
            Self::Channels => "Voice, mail & messaging",
            Self::Automation => "Check-ins, jobs, schedules",
            Self::Payments => "Cards, guardrails, spend",
            Self::Daemon => "Health, updates, remote",
        }
    }

    pub const fn description(self) -> &'static str {
        match self {
            Self::LookAndFeel => "Theme, density, code display, and sidebar layout preferences.",
            Self::Models => "Subscription harnesses, per-provider routing, active model, and API keys.",
            Self::DecisionModels => "Jev judgment model, backend, policy, and timeout configuration.",
            Self::Safety => "Approval posture, durable permission rules, and security checks.",
            Self::Credentials => "Stored secrets, provider credentials, and operator token status.",
            Self::Tools => "Per-provider CLI harnesses, MCP servers, and worktrees.",
            Self::Sessions => "Companion sessions, checkpoints, and rewind behavior.",
            Self::Memory => "Memory index health, vector rebuild, and recall diagnostics.",
            Self::Account => "Owner profile and configured principals.",
            Self::Channels => "Voice providers, messaging channel profiles, and routes.",
            Self::Automation => "Proactive check-in schedule, automation jobs, and schedules.",
            Self::Payments => "Payment cards, purchase guardrails, and cost attribution.",
            Self::Daemon => "Daemon health, updates, keep-awake, remote access, and config inspector.",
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfirmAction {
    DeleteSession { id: String, title: String },
    DeleteMemory { id: String },
    DeleteCredential { key: String },
    RestoreMemorySnapshot { snapshot: String },
    DeletePrincipal { id: String, name: String },
    DeleteAutomationJob { id: String, name: String },
    RestartDaemonService,
    DeletePermissionRule { id: String, label: String },
    DeleteCalendarEvent { id: String, title: String },
    DeleteEmail { uid: u64, subject: String },
    RemoveOccasion { id: String, title: String, line: String },
    RemoveMcpServer { name: String },
    DiscardWorktree { path: String, project: Option<String> },
    DeletePairingToken { id: String, name: String },
    RevokeRelayCode { id: String },
    DeleteCiWatch { id: String, repo: String },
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
    pub pending_confirm: Option<ConfirmAction>,
    pub ask_details_expanded: bool,
    pub denying_approval_id: Option<String>,
    pub selected_remember_tier: Option<String>,
    pub show_thinking: bool,
    pub show_code_line_numbers: bool,
    pub slash_selected_idx: usize,
    pub diff_show_all_files: bool,
    pub rewind_scope: String,
    pub rewind_undo_snapshot_id: Option<String>,
    pub completed_tool_activities: Vec<LiveToolActivity>,
    pub tool_activity_expanded: bool,
    pub context_usage_pct: Option<f64>,
    pub context_usage_label: Option<String>,
    pub pending_attachments: Vec<(String, String)>,
    pub editing_queued_id: Option<String>,
    pub editing_message_id: Option<String>,
    pub session_model_override: Option<String>,
    pub session_effort_override: Option<String>,
    pub blocked_mcp_tools: HashSet<String>,
    pub mcp_server_trust: std::collections::HashMap<String, String>,
    pub email_uid_validity: Option<u64>,
    pub capability_result: Option<(String, String)>,
    pub runtime_tasks: Vec<serde_json::Value>,
    pub contract_summaries: Vec<serde_json::Value>,
    pub inbox_questions: Vec<serde_json::Value>,
    pub work_plan_tasks: Vec<serde_json::Value>,
    pub new_work_open: bool,
    pub memory_editing_id: Option<String>,
    pub memory_review_queue: Vec<MemoryRecordItem>,
    pub memory_snapshots: Vec<serde_json::Value>,
    pub consolidation_receipts: Vec<serde_json::Value>,
    pub knowledge_candidates: Vec<serde_json::Value>,
    pub selected_knowledge_detail: Option<String>,
    pub composing_mail_open: bool,
    pub mail_reply_to: Option<String>,
    pub checkin_config_json: Option<serde_json::Value>,
    pub pairing_tokens: Vec<serde_json::Value>,
    pub relay_codes: Vec<serde_json::Value>,
    pub permission_rules: Vec<serde_json::Value>,
    pub credentials_snapshot: Option<serde_json::Value>,
    pub owner_profile_text: Option<String>,
    pub memory_vector_stats: Option<String>,
    pub automation_schedules: Vec<serde_json::Value>,
    pub daemon_update_info: Option<String>,
    pub tailscale_info: Option<String>,
    pub cloudflare_info: Option<String>,
    pub payment_cards: Vec<serde_json::Value>,
    pub cost_attribution_summary: Option<String>,
    pub adding_mcp_open: bool,
    pub adding_occasion_open: bool,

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
    pub active_turn_id: Option<String>,
    pub live_tool_activities: Vec<LiveToolActivity>,
    pub queued_messages: Vec<QueuedMessageItem>,
    pub pending_queued_ids: Vec<String>,
    pub next_queued_seq: u64,
    pub session_search_hits: Vec<ChatSearchHit>,
    pub copied_feedback_id: Option<String>,

    // Harnesses, Models & Permissions
    pub harnesses: Vec<HarnessCatalogEntry>,
    pub session_harness: HarnessSelectionId,
    /// Whether the user explicitly pinned `session_harness` on a draft chat (before a session ID exists).
    pub draft_harness_pinned: bool,
    /// Global default session harness (`provider.harness`), distinct from any active session pin.
    pub default_harness: HarnessSelectionId,
    /// Per-provider concurrent CLI harness routing (`provider.harnesses`).
    /// GoodVibes Native is always the default for unmapped providers.
    pub provider_harnesses: std::collections::BTreeMap<String, HarnessSelectionId>,
    /// Live subscription auth status per hosted harness (`claude-code`, `antigravity`).
    pub harness_auth_status: std::collections::BTreeMap<String, HarnessAuthStatusResponse>,
    /// Active in-app OAuth flows per hosted harness.
    pub harness_auth_flows: std::collections::BTreeMap<String, HarnessAuthFlowSnapshot>,
    /// Live subscription quota windows (5h/weekly/spend) per hosted harness.
    pub harness_usage: std::collections::BTreeMap<String, HarnessUsageLimitsResponse>,
    /// Dynamically discovered models & effort/thinking levels per hosted harness.
    pub harness_models: std::collections::BTreeMap<String, Vec<HarnessDiscoveredModel>>,
    /// Active one-time code entry target `(harness, flow_id)` in Settings.
    pub harness_code_target: Option<(HarnessSelectionId, String)>,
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
    /// Opt-in toggle to show background platform/daemon services (hidden by default).
    pub show_system_fleet: bool,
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
            pending_confirm: None,
            ask_details_expanded: false,
            denying_approval_id: None,
            selected_remember_tier: None,
            show_thinking: true,
            show_code_line_numbers: false,
            slash_selected_idx: 0,
            diff_show_all_files: false,
            rewind_scope: "both".to_string(),
            rewind_undo_snapshot_id: None,
            completed_tool_activities: Vec::new(),
            tool_activity_expanded: false,
            context_usage_pct: None,
            context_usage_label: None,
            pending_attachments: Vec::new(),
            editing_queued_id: None,
            editing_message_id: None,
            session_model_override: None,
            session_effort_override: None,
            blocked_mcp_tools: HashSet::new(),
            mcp_server_trust: std::collections::HashMap::new(),
            email_uid_validity: None,
            capability_result: None,
            runtime_tasks: Vec::new(),
            contract_summaries: Vec::new(),
            inbox_questions: Vec::new(),
            work_plan_tasks: Vec::new(),
            new_work_open: false,
            memory_editing_id: None,
            memory_review_queue: Vec::new(),
            memory_snapshots: Vec::new(),
            consolidation_receipts: Vec::new(),
            knowledge_candidates: Vec::new(),
            selected_knowledge_detail: None,
            composing_mail_open: false,
            mail_reply_to: None,
            checkin_config_json: None,
            pairing_tokens: Vec::new(),
            relay_codes: Vec::new(),
            permission_rules: Vec::new(),
            credentials_snapshot: None,
            owner_profile_text: None,
            memory_vector_stats: None,
            automation_schedules: Vec::new(),
            daemon_update_info: None,
            tailscale_info: None,
            cloudflare_info: None,
            payment_cards: Vec::new(),
            cost_attribution_summary: None,
            adding_mcp_open: false,
            adding_occasion_open: false,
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
            active_turn_id: None,
            live_tool_activities: Vec::new(),
            queued_messages: Vec::new(),
            pending_queued_ids: Vec::new(),
            next_queued_seq: 0,
            session_search_hits: Vec::new(),
            copied_feedback_id: None,
            harnesses: default_harness_catalog(),
            session_harness: HarnessSelectionId::Native,
            draft_harness_pinned: false,
            default_harness: HarnessSelectionId::Native,
            provider_harnesses: std::collections::BTreeMap::new(),
            harness_auth_status: std::collections::BTreeMap::new(),
            harness_auth_flows: std::collections::BTreeMap::new(),
            harness_usage: std::collections::BTreeMap::new(),
            harness_models: std::collections::BTreeMap::new(),
            harness_code_target: None,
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
            show_system_fleet: false,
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
        let resolved = self
            .provider_harnesses
            .get(&canonical)
            .copied()
            .unwrap_or(HarnessSelectionId::Native);
        if resolved.is_paused() {
            HarnessSelectionId::Native
        } else {
            resolved
        }
    }

    /// Effective harness that will run the next chat turn:
    /// explicit non-native `session_harness` override wins; otherwise resolves
    /// `provider.harnesses` for the active model's provider, defaulting to Native.
    pub fn effective_chat_harness(&self) -> HarnessSelectionId {
        if self.session_harness != HarnessSelectionId::Native && !self.session_harness.is_paused() {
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
            return !(self.sidebar_pinned
                && window_width_px
                    >= layout::SIDEBAR_WIDTH_PX + layout::AUTO_COLLAPSE_PINNED_MIN_REMAINING_PX);
        }
        window_width_px < 900.0 && !self.sidebar_pinned
    }

    pub fn active_fleet_count(&self) -> usize {
        self.fleet_nodes
            .iter()
            .filter(|n| {
                !n.is_system_service()
                    && !n.is_hidden_background_by_default()
                    && !n.is_terminal()
                    && (n.is_running_state() || n.is_open_harness())
            })
            .count()
    }

    /// Count of background platform services and dormant automations hidden
    /// from Fleet views by default.
    pub fn hidden_background_fleet_count(&self) -> usize {
        self.fleet_nodes
            .iter()
            .filter(|n| n.is_hidden_background_by_default())
            .count()
    }

    /// Fleet nodes that need operator attention and are not already represented
    /// by an entry in `self.approvals` (deduplicates approval-backed nodes and
    /// includes failed/stalled system services).
    pub fn fleet_attention_nodes(&self) -> Vec<&FleetProcessNode> {
        let approval_sessions: HashSet<&str> = self
            .approvals
            .iter()
            .filter_map(|a| a.session_id.as_deref())
            .collect();
        self.fleet_nodes
            .iter()
            .filter(|n| {
                if n.is_system_service() && matches!(n.state.as_str(), "failed" | "stalled") {
                    return true;
                }
                let Some(attn) = &n.needs_attention else {
                    return false;
                };
                if attn.reason == "approval" {
                    let node_sid = n
                        .session_ref
                        .as_ref()
                        .and_then(|r| r.session_id.as_deref());
                    if let Some(sid) = node_sid {
                        if approval_sessions.contains(sid) {
                            return false;
                        }
                    } else if !self.approvals.is_empty() {
                        return false;
                    }
                }
                true
            })
            .collect()
    }

    pub fn attention_count(&self) -> usize {
        self.approvals.len() + self.fleet_attention_nodes().len()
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

    pub fn clear_session_ephemeral_state(&mut self) {
        self.editing_message_id = None;
        self.editing_queued_id = None;
        self.pending_attachments.clear();
        self.queued_messages.clear();
        self.pending_queued_ids.clear();
        self.live_tool_activities.clear();
        self.completed_tool_activities.clear();
        self.tool_activity_expanded = false;
        self.streaming_assistant = None;
        self.active_turn_id = None;
        self.context_usage_pct = None;
        self.context_usage_label = None;
        self.rewind_undo_snapshot_id = None;
        self.pending_rewind_plan = None;
        self.denying_approval_id = None;
        self.copied_feedback_id = None;
        self.session_model_override = None;
        self.session_effort_override = None;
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

    /// Build a deterministic hierarchical Fleet Process Tree respecting
    /// `self.show_system_fleet` (healthy platform/daemon background services
    /// and dormant automations are hidden by default).
    pub fn fleet_tree_rows(&self) -> Vec<FleetTreeRow> {
        self.visible_fleet_tree_rows(self.show_system_fleet)
    }

    /// Build a deterministic hierarchical Fleet Process Tree:
    /// contracts -> attempt groups / units -> agent workers / hosted sessions.
    /// When `include_background` is false, healthy background platform services
    /// and dormant automations are excluded.
    pub fn visible_fleet_tree_rows(&self, include_background: bool) -> Vec<FleetTreeRow> {
        let visible_nodes: Vec<&FleetProcessNode> = self
            .fleet_nodes
            .iter()
            .filter(|n| include_background || !n.is_hidden_background_by_default())
            .collect();
        let ids: HashSet<&str> = visible_nodes.iter().map(|n| n.id.as_str()).collect();
        let mut children_by_parent: HashMap<Option<&str>, Vec<&FleetProcessNode>> = HashMap::new();
        for node in &visible_nodes {
            let parent_key = node
                .parent_id
                .as_deref()
                .filter(|pid| ids.contains(pid) && *pid != node.id.as_str());
            children_by_parent.entry(parent_key).or_default().push(*node);
        }
        for list in children_by_parent.values_mut() {
            list.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        }

        let mut rows = Vec::with_capacity(visible_nodes.len());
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
        for node in &visible_nodes {
            if visited.insert(node.id.as_str()) {
                rows.push(FleetTreeRow {
                    node: (*node).clone(),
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
        "meta" | "meta-ai" | "muse" | "muse-code" => "meta".to_string(),
        other => other.to_string(),
    }
}

pub fn default_harness_catalog() -> Vec<HarnessCatalogEntry> {
    HarnessSelectionId::SELECTABLE
        .into_iter()
        .map(|id| HarnessCatalogEntry {
            id,
            title: id.display_name().to_string(),
            transport: match id {
                HarnessSelectionId::Native => "native",
                HarnessSelectionId::ClaudeCode => "claude-agent-sdk",
                HarnessSelectionId::Codex => "codex-app-server",
                HarnessSelectionId::Antigravity | HarnessSelectionId::Acp => "acp",
                HarnessSelectionId::Muse => "muse-msp",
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
                    serves: Some("you".into()),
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
                    session_ref: None,
                    observed: None,
                },
                FleetProcessNode {
                    id: "contract:ctr-1".into(),
                    kind: "contract".into(),
                    serves: Some("you".into()),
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
                    session_ref: None,
                    observed: None,
                },
                FleetProcessNode {
                    id: "unit:ctr-1:u1".into(),
                    kind: "contract-unit".into(),
                    serves: Some("you".into()),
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
                    session_ref: None,
                    observed: None,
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
    fn fleet_hides_healthy_platform_services_by_default_and_keeps_active_work_and_open_harnesses() {
        let mut state = DesktopState {
            fleet_nodes: vec![
                FleetProcessNode {
                    id: "daemon-heartbeat".into(),
                    kind: "watcher".into(),
                    serves: Some("system".into()),
                    label: "Daemon heartbeat".into(),
                    state: "idle".into(),
                    started_at: 1,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "ci-watch-poller".into(),
                    kind: "watcher".into(),
                    serves: Some("system".into()),
                    label: "CI watch poller".into(),
                    state: "idle".into(),
                    started_at: 2,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "code-index:main".into(),
                    kind: "code-index".into(),
                    serves: Some("system".into()),
                    label: "Code index: 120 files".into(),
                    state: "done".into(),
                    started_at: 3,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "schedule:nightly".into(),
                    kind: "schedule".into(),
                    serves: Some("you".into()),
                    label: "Nightly check".into(),
                    state: "idle".into(),
                    started_at: 4,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "observed:4242".into(),
                    kind: "observed-external".into(),
                    serves: Some("you".into()),
                    label: "Codex (external)".into(),
                    state: "idle".into(),
                    started_at: 5,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "acp:hosted-1".into(),
                    kind: "acp-agent".into(),
                    serves: Some("you".into()),
                    label: "Claude Code session".into(),
                    state: "idle".into(),
                    started_at: 6,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "agent-live".into(),
                    kind: "agent".into(),
                    serves: Some("you".into()),
                    label: "Refactor worker".into(),
                    state: "awaiting-approval".into(),
                    started_at: 7,
                    needs_attention: Some(gv_protocol::FleetAttention {
                        reason: "approval".into(),
                        detail: "Allow shell command".into(),
                    }),
                    session_ref: Some(gv_protocol::FleetSessionRef {
                        session_id: Some("sess-1".into()),
                        agent_id: None,
                    }),
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "agent-done".into(),
                    kind: "agent".into(),
                    serves: Some("you".into()),
                    label: "Finished worker".into(),
                    state: "done".into(),
                    started_at: 8,
                    ..Default::default()
                },
                FleetProcessNode {
                    id: "runtime-heartbeat".into(),
                    kind: "watcher".into(),
                    serves: Some("system".into()),
                    label: "Runtime heartbeat".into(),
                    state: "stalled".into(),
                    started_at: 9,
                    ..Default::default()
                },
            ],
            approvals: vec![gv_protocol::PendingApproval {
                id: "appr-1".into(),
                status: None,
                revision: 1,
                tool: Some("bash".into()),
                summary: None,
                risk_level: None,
                session_id: Some("sess-1".into()),
                request: None,
                details: None,
            }],
            ..Default::default()
        };

        // 4 healthy background items hidden by default (daemon-heartbeat, ci-watch-poller, code-index, idle schedule)
        assert_eq!(state.hidden_background_fleet_count(), 4);
        // Active count includes open external harness + open hosted ACP harness + live agent,
        // and excludes healthy system services, stalled system services, idle schedules, and finished ("done") agents.
        assert_eq!(state.active_fleet_count(), 3);
        // Attention count = 1 pending approval (deduplicated against agent-live's approval marker)
        // + 1 stalled system service = 2.
        assert_eq!(state.fleet_attention_nodes().len(), 1);
        assert_eq!(state.fleet_attention_nodes()[0].id, "runtime-heartbeat");
        assert_eq!(state.attention_count(), 2);

        let default_ids: Vec<String> = state
            .fleet_tree_rows()
            .into_iter()
            .map(|r| r.node.id)
            .collect();
        assert_eq!(
            default_ids,
            vec![
                "observed:4242",
                "acp:hosted-1",
                "agent-live",
                "agent-done",
                "runtime-heartbeat"
            ]
        );

        // Hosted ACP harness without provider labels honestly as "Hosted harness", not "native"
        assert_eq!(
            state
                .fleet_nodes
                .iter()
                .find(|n| n.id == "acp:hosted-1")
                .unwrap()
                .display_subtitle(),
            "Hosted harness"
        );

        // Opt-in toggle reveals all 9 rows
        state.show_system_fleet = true;
        assert_eq!(state.fleet_tree_rows().len(), 9);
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
