//! Typed protocol models matching `goodvibes-daemon`'s control-plane wire
//! contract (`packages/engine/contracts/artifacts/operator-openapi.json`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Every daemon operator method ID invoked by `gv-client`. Verified in
/// `tests/contract_conformance.rs` against `operator-openapi.json`.
pub const DESKTOP_CONTRACT_METHODS: &[&str] = &[
    "approvals.approve",
    "approvals.deny",
    "approvals.list",
    "capabilities.find",
    "checkpoints.list",
    "checkpoints.revertHunk",
    "checkpoints.revertHunkPreview",
    "companion.chat.messages.create",
    "companion.chat.messages.list",
    "companion.chat.messages.steer",
    "companion.chat.sessions.create",
    "companion.chat.sessions.get",
    "companion.chat.sessions.list",
    "companion.chat.turns.cancel",
    "config.get",
    "config.set",
    "fleet.clean",
    "fleet.interrupt",
    "fleet.snapshot",
    "fleet.steer",
    "fleet.stop",
    "harnesses.list",
    "harnesses.select",
    "mcp.servers.list",
    "mcp.servers.reload",
    "mcp.servers.tools.repin",
    "mcp.tools.drifted.list",
    "mcp.tools.list",
    "memory.records.list",
    "memory.records.search",
    "models.current.get",
    "models.current.set",
    "models.list",
    "rewind.apply",
    "rewind.plan",
    "work.list",
    "workspaces.projects.list",
    "worktrees.snapshot",
];

/// Generic request envelope for `POST /api/control-plane/methods/{methodId}/invoke`.
#[derive(Debug, Clone, Serialize)]
pub struct InvokeMethodRequest<T> {
    pub body: T,
}

/// Daemon health payload returned by `GET /status`.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub uptime_ms: Option<u64>,
}

/// Hosted CLI harness selection identifier (`native` or one of the 5 BYOS CLIs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum HarnessSelectionId {
    #[default]
    #[serde(rename = "native")]
    Native,
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "codex")]
    Codex,
    #[serde(rename = "antigravity")]
    Antigravity,
    #[serde(rename = "opencode")]
    OpenCode,
    #[serde(rename = "acp")]
    Acp,
}

impl HarnessSelectionId {
    pub const ALL: [Self; 6] = [
        Self::Native,
        Self::ClaudeCode,
        Self::Codex,
        Self::Antigravity,
        Self::OpenCode,
        Self::Acp,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::ClaudeCode => "claude-code",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Acp => "acp",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Native => "GoodVibes Native",
            Self::ClaudeCode => "Claude Code",
            Self::Codex => "Codex CLI",
            Self::Antigravity => "Antigravity",
            Self::OpenCode => "OpenCode",
            Self::Acp => "ACP CLI",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessCatalogEntry {
    pub id: HarnessSelectionId,
    pub title: String,
    pub transport: String,
    pub available: bool,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub setup_note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessesListResponse {
    #[serde(default)]
    pub harnesses: Vec<HarnessCatalogEntry>,
    #[serde(default)]
    pub active_harness: HarnessSelectionId,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessesSelectRequest {
    pub session_id: String,
    pub harness: HarnessSelectionId,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessesSelectResponse {
    pub session_id: String,
    pub harness: HarnessSelectionId,
    pub previous_harness: HarnessSelectionId,
    pub available: bool,
    #[serde(default)]
    pub binary_path: Option<String>,
}

/// Companion chat session returned by `companion.chat.sessions.list` / `create`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionChatSession {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub harness: Option<HarnessSelectionId>,
    #[serde(default)]
    pub updated_at: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionChatSessionsListResponse {
    #[serde(default)]
    pub sessions: Vec<CompanionChatSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionChatMessageRecord {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub content: Value,
    #[serde(default)]
    pub created_at: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionChatMessagesListResponse {
    #[serde(default)]
    pub messages: Vec<CompanionChatMessageRecord>,
}

/// Model catalog item returned by `models.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub registry_key: Option<String>,
    #[serde(default)]
    pub provider: String,
    #[serde(default, alias = "label")]
    pub display_name: Option<String>,
}

impl ModelCatalogItem {
    pub fn qualified_id(&self) -> String {
        if let Some(key) = &self.registry_key
            && !key.is_empty()
        {
            return key.clone();
        }
        if self.id.contains(':') {
            self.id.clone()
        } else {
            format!("{}:{}", self.provider, self.id)
        }
    }

    pub fn label(&self) -> String {
        self.display_name
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.qualified_id())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProviderGroup {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub models: Vec<ModelCatalogItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsListResponse {
    #[serde(default)]
    pub models: Vec<ModelCatalogItem>,
    #[serde(default)]
    pub providers: Vec<ModelProviderGroup>,
}

impl ModelsListResponse {
    /// Flatten either `{ providers: [{ models: [...] }] }` (canonical daemon shape)
    /// or `{ models: [...] }` into a single model catalog list.
    pub fn all_models(self) -> Vec<ModelCatalogItem> {
        if !self.models.is_empty() {
            return self.models;
        }
        self.providers
            .into_iter()
            .flat_map(|p| {
                let provider_id = p.id;
                p.models.into_iter().map(move |mut m| {
                    if m.provider.is_empty() {
                        m.provider = provider_id.clone();
                    }
                    m
                })
            })
            .collect()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentModelResponse {
    /// Canonical daemon returns `{ model: { registryKey, provider, id } | null, configured }`.
    #[serde(default)]
    pub model: Option<Value>,
    #[serde(default)]
    pub registry_key: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default, alias = "effort")]
    pub reasoning_effort: Option<String>,
}

impl CurrentModelResponse {
    pub fn resolved_key(&self) -> Option<String> {
        if let Some(key) = self.registry_key.as_deref().filter(|s| !s.trim().is_empty()) {
            return Some(key.to_string());
        }
        match self.model.as_ref()? {
            Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
            Value::Object(map) => {
                if let Some(rk) = map.get("registryKey").and_then(Value::as_str)
                    && !rk.trim().is_empty()
                {
                    return Some(rk.to_string());
                }
                let prov = map.get("provider").and_then(Value::as_str).unwrap_or("");
                let id = map.get("id").and_then(Value::as_str).unwrap_or("");
                if !id.is_empty() {
                    if prov.is_empty() || id.contains(':') {
                        Some(id.to_string())
                    } else {
                        Some(format!("{prov}:{id}"))
                    }
                } else {
                    None
                }
            }
            _ => None,
        }
    }
}

/// Fleet ProcessNode returned by `fleet.snapshot`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetProcessNode {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub task: String,
    pub state: String,
    #[serde(default)]
    pub started_at: u64,
    #[serde(default)]
    pub completed_at: Option<u64>,
    #[serde(default)]
    pub elapsed_ms: u64,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub current_activity: Option<FleetActivity>,
    #[serde(default)]
    pub needs_attention: Option<FleetAttention>,
    #[serde(default)]
    pub capabilities: FleetCapabilities,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetActivity {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub tool_name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetAttention {
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetCapabilities {
    #[serde(default)]
    pub interruptible: bool,
    #[serde(default)]
    pub killable: bool,
    #[serde(default)]
    pub steerable: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetSnapshotResponse {
    #[serde(default)]
    pub captured_at: u64,
    #[serde(default)]
    pub nodes: Vec<FleetProcessNode>,
}

/// Workspace project summary returned by `workspaces.projects.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProject {
    #[serde(default, alias = "root")]
    pub path: String,
    #[serde(default, alias = "label")]
    pub name: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub reachable: Option<bool>,
    #[serde(default)]
    pub worktrees: Vec<WorktreeSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSummary {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub dirty: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacesProjectsListResponse {
    #[serde(default)]
    pub projects: Vec<WorkspaceProject>,
}

/// Nested request metadata inside `approvals.list` records.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestAnalysis {
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub risk_level: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequestBody {
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub analysis: Option<ApprovalRequestAnalysis>,
}

/// Pending approval returned by `approvals.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub id: String,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub risk_level: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub request: Option<ApprovalRequestBody>,
    #[serde(default)]
    pub details: Option<Value>,
}

impl PendingApproval {
    pub fn tool_name(&self) -> &str {
        self.tool
            .as_deref()
            .or_else(|| self.request.as_ref().and_then(|r| r.tool.as_deref()))
            .unwrap_or("action")
    }

    pub fn display_summary(&self) -> String {
        self.summary
            .clone()
            .or_else(|| {
                self.request
                    .as_ref()
                    .and_then(|r| r.analysis.as_ref().and_then(|a| a.summary.clone()))
            })
            .or_else(|| self.request.as_ref().and_then(|r| r.summary.clone()))
            .unwrap_or_else(|| self.id.clone())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalsListResponse {
    #[serde(default)]
    pub approvals: Vec<PendingApproval>,
}

/// MCP server & drifted tool rows for the MCP Workbench.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub connected: Option<bool>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub trust: Option<String>,
    #[serde(default)]
    pub tool_count: Option<usize>,
}

impl McpServerEntry {
    pub fn is_healthy(&self) -> bool {
        if let Some(conn) = self.connected {
            return conn && self.last_error.is_none();
        }
        matches!(self.status.as_deref(), Some("ready" | "connected") | None)
    }

    pub fn display_status(&self) -> String {
        if let Some(err) = self.last_error.as_deref().filter(|s| !s.is_empty()) {
            return format!("error: {err}");
        }
        if let Some(status) = self.status.as_deref().filter(|s| !s.is_empty()) {
            return status.to_string();
        }
        if let Some(phase) = self.phase.as_deref().filter(|s| !s.is_empty()) {
            return phase.to_string();
        }
        match self.connected {
            Some(true) => "connected".into(),
            Some(false) => "disconnected".into(),
            None => "unknown".into(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServersListResponse {
    #[serde(default)]
    pub servers: Vec<McpServerEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDriftedTool {
    #[serde(default, alias = "serverName")]
    pub server: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub expected_hash: Option<String>,
    #[serde(default)]
    pub actual_hash: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDriftedToolsResponse {
    #[serde(default, alias = "driftedTools")]
    pub drifted: Vec<McpDriftedTool>,
}

/// Memory record summary for the Library view.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecordItem {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "summary")]
    pub title: Option<String>,
    #[serde(default, alias = "detail")]
    pub content: Option<String>,
    #[serde(default, alias = "cls")]
    pub class: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecordsListResponse {
    #[serde(default)]
    pub records: Vec<MemoryRecordItem>,
}

/// Checkpoint entry returned by `checkpoints.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSummary {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub commit: String,
    #[serde(default)]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointsListResponse {
    #[serde(default)]
    pub checkpoints: Vec<CheckpointSummary>,
}

/// Preview response returned by `rewind.plan` (mints single-use confirm token).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPlanResponse {
    pub session_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    pub scope: String,
    pub token: String,
    #[serde(default)]
    pub expires_at: u64,
    #[serde(default)]
    pub files: Option<RewindPlanFiles>,
    #[serde(default)]
    pub conversation: Option<RewindPlanConversation>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPlanFiles {
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub checkpoint_id: Option<String>,
    #[serde(default)]
    pub checkpoint_label: Option<String>,
    #[serde(default)]
    pub affected_file_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPlanConversation {
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub messages_to_drop: usize,
    #[serde(default)]
    pub messages_remaining: usize,
}

/// Response returned by `rewind.apply`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindApplyResponse {
    #[serde(default)]
    pub refused: bool,
    #[serde(default)]
    pub receipt: Option<Value>,
    #[serde(default)]
    pub refusal: Option<Value>,
}

/// Preview response returned by `checkpoints.revertHunkPreview`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertHunkPreviewResponse {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub applies: bool,
    #[serde(default)]
    pub conflict: Option<String>,
    #[serde(default)]
    pub hunk_header: Option<String>,
    #[serde(default)]
    pub added_lines_removed: usize,
    #[serde(default)]
    pub removed_lines_restored: usize,
    #[serde(default)]
    pub token: Option<String>,
}

/// One parsed Server-Sent Events frame from `GET /api/control-plane/events`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub id: Option<String>,
    pub event: String,
    pub data: String,
}

/// Local daemon lifecycle marker written by `goodvibes-daemon`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonLifecycleMarker {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub at: Option<u64>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub failed_starts: Option<u32>,
    #[serde(default)]
    pub version: Option<String>,
}

/// Detached daemon metadata (`~/.goodvibes/daemon/detached-daemon.json`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedDaemonFile {
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
}

/// Chat message rendered in the reading column.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub role: ChatRole,
    pub content: String,
    #[serde(default)]
    pub harness: Option<HarnessSelectionId>,
    #[serde(default)]
    pub tool_summary: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    User,
    Assistant,
    System,
}

/// Extract plain text from a companion chat message `content` field (string or content-part array).
pub fn extract_message_content_text(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_string();
    }
    if let Some(arr) = value.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(text) = item.get("text").and_then(Value::as_str)
                && !text.is_empty()
            {
                parts.push(text.to_string());
            }
        }
        return parts.join("\n");
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn harness_selection_roundtrips_with_exact_wire_ids() {
        for id in HarnessSelectionId::ALL {
            let encoded = serde_json::to_string(&id).unwrap();
            let decoded: HarnessSelectionId = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, id);
            assert_eq!(encoded, format!("\"{}\"", id.as_str()));
        }
    }
}
