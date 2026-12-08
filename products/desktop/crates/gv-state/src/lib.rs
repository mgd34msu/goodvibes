//! UI-agnostic reactive application state for GoodVibes Desktop.
//!
//! Holds daemon health, dual-lane SSE status, active navigation view, sidebar
//! auto-collapse geometry, projects & worktrees, companion chat sessions &
//! streaming deltas, hosted CLI harness catalog & selection, model picker state,
//! hierarchical Fleet Process Tree, Diff Multibuffer + inline review comments,
//! MCP Workbench servers/drifted tools, Library memory records, approvals queue,
//! Command Palette, and Settings dialog state.

use std::collections::{HashMap, HashSet};

use gv_diff::{DiffFile, InlineReviewComment, LocalWorktreeInfo};
use gv_protocol::{
    ChatMessage, ChatRole, CheckpointSummary, CompanionChatSession, DaemonStatus, FleetProcessNode,
    HarnessCatalogEntry, HarnessSelectionId, McpDriftedTool, McpServerEntry, MemoryRecordItem,
    ModelCatalogItem, PendingApproval, RewindPlanResponse, WorkspaceProject,
};
use gv_theme::{Density, ThemeMode, layout};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavSection {
    Chat,
    Mcp,
    Library,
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

/// Flattened hierarchical Fleet Process Tree row for O(n) virtual rendering.
#[derive(Debug, Clone)]
pub struct FleetTreeRow {
    pub node: FleetProcessNode,
    pub depth: usize,
    pub child_count: usize,
}

#[derive(Debug, Clone)]
pub struct DesktopState {
    pub theme_mode: ThemeMode,
    pub density: Density,
    pub sidebar_pinned: bool,
    pub active_section: NavSection,
    pub right_panel: RightPanel,
    pub command_palette_open: bool,
    pub settings_open: bool,
    pub model_picker_open: bool,

    pub daemon_url: String,
    pub daemon_authenticated: bool,
    pub daemon_connection: DaemonConnectionState,
    pub sse_status: SseLaneStatus,
    pub daemon_status: Option<DaemonStatus>,
    pub daemon_error: Option<String>,

    pub active_project: Option<String>,
    pub projects: Vec<WorkspaceProject>,
    pub local_worktrees: Vec<LocalWorktreeInfo>,

    pub sessions: Vec<CompanionChatSession>,
    pub active_session_id: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub streaming_assistant: Option<String>,
    pub is_turn_in_flight: bool,

    pub harnesses: Vec<HarnessCatalogEntry>,
    pub session_harness: HarnessSelectionId,
    pub fleet_harness: HarnessSelectionId,
    pub permission_mode: String,

    pub models: Vec<ModelCatalogItem>,
    pub current_model: Option<String>,

    pub fleet_nodes: Vec<FleetProcessNode>,
    pub selected_fleet_node_id: Option<String>,

    pub approvals: Vec<PendingApproval>,

    pub diff_files: Vec<DiffFile>,
    pub review_comments: Vec<InlineReviewComment>,
    pub commenting_target: Option<(String, u32)>,
    pub checkpoints: Vec<CheckpointSummary>,
    pub pending_rewind_plan: Option<RewindPlanResponse>,

    pub mcp_servers: Vec<McpServerEntry>,
    pub mcp_drifted: Vec<McpDriftedTool>,
    pub memory_records: Vec<MemoryRecordItem>,

    pub status_notice: Option<String>,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            theme_mode: ThemeMode::Dark,
            density: Density::Comfortable,
            sidebar_pinned: false,
            active_section: NavSection::Chat,
            right_panel: RightPanel::Fleet,
            command_palette_open: false,
            settings_open: false,
            model_picker_open: false,
            daemon_url: "http://127.0.0.1:3421".to_string(),
            daemon_authenticated: false,
            daemon_connection: DaemonConnectionState::Connecting,
            sse_status: SseLaneStatus::Connecting,
            daemon_status: None,
            daemon_error: None,
            active_project: None,
            projects: Vec::new(),
            local_worktrees: Vec::new(),
            sessions: Vec::new(),
            active_session_id: None,
            messages: vec![ChatMessage {
                id: "welcome-1".into(),
                role: ChatRole::Assistant,
                content: "## GoodVibes Desktop\nConnected to your local `goodvibes-daemon`. Type below to chat, switch harnesses mid-thread (`Native`, `Claude Code`, `Codex`, `Antigravity`, `OpenCode`, `ACP`), inspect live git diffs with inline comments, run the embedded PTY terminal, or supervise parallel Fleet contracts.".into(),
                harness: Some(HarnessSelectionId::Native),
                tool_summary: None,
            }],
            streaming_assistant: None,
            is_turn_in_flight: false,
            harnesses: default_harness_catalog(),
            session_harness: HarnessSelectionId::Native,
            fleet_harness: HarnessSelectionId::ClaudeCode,
            permission_mode: "jev-decides".into(),
            models: Vec::new(),
            current_model: None,
            fleet_nodes: Vec::new(),
            selected_fleet_node_id: None,
            approvals: Vec::new(),
            diff_files: Vec::new(),
            review_comments: Vec::new(),
            commenting_target: None,
            checkpoints: Vec::new(),
            pending_rewind_plan: None,
            mcp_servers: Vec::new(),
            mcp_drifted: Vec::new(),
            memory_records: Vec::new(),
            status_notice: None,
        }
    }
}

impl DesktopState {
    /// Exact WebUI `ShellContext.tsx` auto-collapse rule:
    /// Whenever any right panel >= 400px is open, collapse sidebar to the 56px
    /// rail unless pinned AND window width >= sidebarWidth + 880px.
    pub fn is_sidebar_collapsed(&self, window_width_px: f32) -> bool {
        let right_w = self.right_panel.width_px();
        if right_w < layout::AUTO_COLLAPSE_PANEL_THRESHOLD_PX {
            return false;
        }
        if self.sidebar_pinned
            && window_width_px
                >= layout::SIDEBAR_WIDTH_PX + layout::AUTO_COLLAPSE_PINNED_MIN_REMAINING_PX
        {
            return false;
        }
        true
    }

    pub fn active_fleet_count(&self) -> usize {
        self.fleet_nodes
            .iter()
            .filter(|n| {
                !matches!(
                    n.state.as_str(),
                    "done" | "completed" | "failed" | "killed" | "cancelled" | "interrupted"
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

    /// Build a deterministic parent-before-child Fleet Process Tree from flat daemon nodes.
    pub fn fleet_tree_rows(&self) -> Vec<FleetTreeRow> {
        let ids: HashSet<&str> = self.fleet_nodes.iter().map(|n| n.id.as_str()).collect();
        let mut children_by_parent: HashMap<Option<&str>, Vec<&FleetProcessNode>> = HashMap::new();
        for node in &self.fleet_nodes {
            let parent = node
                .parent_id
                .as_deref()
                .filter(|pid| *pid != node.id.as_str() && ids.contains(pid));
            children_by_parent.entry(parent).or_default().push(node);
        }

        let mut rows = Vec::with_capacity(self.fleet_nodes.len());
        let mut visited: HashSet<&str> = HashSet::new();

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

pub fn default_harness_catalog() -> Vec<HarnessCatalogEntry> {
    HarnessSelectionId::ALL
        .into_iter()
        .map(|id| HarnessCatalogEntry {
            id,
            title: id.display_name().to_string(),
            transport: match id {
                HarnessSelectionId::Native => "native",
                HarnessSelectionId::ClaudeCode => "claude-agent-sdk",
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
        let mut state = DesktopState::default();
        state.fleet_nodes = vec![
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
        ];

        let rows = state.fleet_tree_rows();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].node.id, "contract:ctr-1");
        assert_eq!(rows[0].depth, 0);
        assert_eq!(rows[1].node.id, "unit:ctr-1:u1");
        assert_eq!(rows[1].depth, 1);
        assert_eq!(rows[2].node.id, "agent-1");
        assert_eq!(rows[2].depth, 2);
    }
}
