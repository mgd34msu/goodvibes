//! Typed protocol models matching `goodvibes-daemon`'s control-plane wire
//! contract (`packages/engine/contracts/artifacts/operator-openapi.json`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Every daemon operator method ID invoked by `gv-client`. Verified in
/// `tests/contract_conformance.rs` against `operator-openapi.json`.
pub const DESKTOP_CONTRACT_METHODS: &[&str] = &[
    "accounts.snapshot",
    "approvals.approve",
    "approvals.deny",
    "approvals.list",
    "artifacts.create",
    "automation.jobs.delete",
    "automation.jobs.disable",
    "automation.jobs.enable",
    "automation.jobs.list",
    "automation.jobs.run",
    "automation.schedules.list",
    "automation.schedules.pause",
    "automation.schedules.resume",
    "automation.schedules.run",
    "calendar.events.create",
    "calendar.events.delete",
    "calendar.events.list",
    "calendar.events.update",
    "capabilities.find",
    "capabilities.list",
    "capabilities.run",
    "checkin.config.get",
    "checkin.config.set",
    "checkin.receipts.list",
    "checkin.run",
    "checkpoints.create",
    "checkpoints.diff",
    "checkpoints.list",
    "checkpoints.restore",
    "checkpoints.restorePreview",
    "checkpoints.revertHunk",
    "checkpoints.revertHunkPreview",
    "ci.watches.create",
    "ci.watches.delete",
    "ci.watches.list",
    "ci.watches.run",
    "cloudflare.status",
    "companion.chat.attachments.remove",
    "companion.chat.branches.switch",
    "companion.chat.messages.create",
    "companion.chat.messages.edit",
    "companion.chat.messages.list",
    "companion.chat.messages.retry",
    "companion.chat.messages.search",
    "companion.chat.messages.steer",
    "companion.chat.queuedMessages.delete",
    "companion.chat.queuedMessages.edit",
    "companion.chat.queuedMessages.list",
    "companion.chat.sessions.close",
    "companion.chat.sessions.create",
    "companion.chat.sessions.delete",
    "companion.chat.sessions.get",
    "companion.chat.sessions.list",
    "companion.chat.sessions.reopen",
    "companion.chat.sessions.update",
    "companion.chat.turns.cancel",
    "config.get",
    "config.reset",
    "config.set",
    "contracts.cancel",
    "contracts.summaries",
    "cost.attribution.get",
    "credentials.delete",
    "credentials.get",
    "credentials.set",
    "email.inbox.list",
    "email.inbox.read",
    "email.inbox.update",
    "email.send",
    "fleet.archiveFinished",
    "fleet.clean",
    "fleet.interrupt",
    "fleet.resume",
    "fleet.snapshot",
    "fleet.steer",
    "fleet.stop",
    "harnesses.auth.cancel",
    "harnesses.auth.logout",
    "harnesses.auth.start",
    "harnesses.auth.status",
    "harnesses.auth.submitCode",
    "harnesses.list",
    "harnesses.models",
    "harnesses.select",
    "harnesses.usage",
    "inbox.answer",
    "inbox.list",
    "knowledge.ask",
    "knowledge.candidate.decide",
    "knowledge.candidates.list",
    "knowledge.ingest.url",
    "knowledge.item.get",
    "knowledge.nodes.list",
    "knowledge.search",
    "knowledge.status",
    "mcp.config.get",
    "mcp.servers.list",
    "mcp.servers.reload",
    "mcp.servers.remove",
    "mcp.servers.tools.block",
    "mcp.servers.tools.repin",
    "mcp.servers.tools.unblock",
    "mcp.servers.trust.set",
    "mcp.servers.upsert",
    "mcp.tools.drifted.list",
    "mcp.tools.list",
    "memory.consolidation.decide",
    "memory.consolidation.receipts",
    "memory.doctor",
    "memory.records.add",
    "memory.records.delete",
    "memory.records.list",
    "memory.records.search",
    "memory.records.update",
    "memory.records.update-review",
    "memory.review-queue",
    "memory.snapshots.list",
    "memory.snapshots.restore",
    "memory.vector.rebuild",
    "memory.vector.stats",
    "models.current.get",
    "models.current.set",
    "models.list",
    "models.refresh",
    "occasions.acknowledge",
    "occasions.confirm",
    "occasions.list",
    "occasions.propose",
    "occasions.remove",
    "pairing.tokens.create",
    "pairing.tokens.delete",
    "pairing.tokens.list",
    "payments.cards.list",
    "permissions.rules.delete",
    "permissions.rules.list",
    "power.keepAwake.set",
    "power.status.get",
    "principals.create",
    "principals.delete",
    "principals.list",
    "profile.read",
    "profile.set",
    "projectPlanning.workPlan.snapshot",
    "projectPlanning.workPlan.task.create",
    "projectPlanning.workPlan.task.delete",
    "projectPlanning.workPlan.task.status",
    "providers.apiKey.set",
    "relay.codes.list",
    "relay.codes.revoke",
    "remote.pair.requests.approve",
    "remote.pair.requests.list",
    "remote.pair.requests.reject",
    "remote.peers.disconnect",
    "remote.peers.list",
    "review.snapshot",
    "rewind.apply",
    "rewind.plan",
    "rewind.undo",
    "routes.snapshot",
    "runtime.metrics.get",
    "security.settings",
    "services.restart",
    "sessions.contextUsage.get",
    "tailscale.get",
    "tasks.cancel",
    "tasks.create",
    "tasks.list",
    "tasks.retry",
    "update.check",
    "update.status",
    "voice.status",
    "work.list",
    "work.plan.approve",
    "work.plan.discard",
    "workspaces.projects.list",
    "worktrees.discard",
    "worktrees.setup.run",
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
    #[serde(rename = "muse")]
    Muse,
    #[serde(rename = "opencode")]
    OpenCode,
    #[serde(rename = "acp")]
    Acp,
}

impl HarnessSelectionId {
    pub const ALL: [Self; 7] = [
        Self::Native,
        Self::ClaudeCode,
        Self::Codex,
        Self::Antigravity,
        Self::Muse,
        Self::OpenCode,
        Self::Acp,
    ];

    /// Active selectable harnesses exposed in UI pickers (excludes paused harnesses).
    pub const SELECTABLE: [Self; 6] = [
        Self::Native,
        Self::ClaudeCode,
        Self::Codex,
        Self::Muse,
        Self::OpenCode,
        Self::Acp,
    ];

    /// True when a harness is temporarily paused to protect users from vendor bans.
    pub const fn is_paused(self) -> bool {
        matches!(self, Self::Antigravity)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::ClaudeCode => "claude-code",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::Muse => "muse",
            Self::OpenCode => "opencode",
            Self::Acp => "acp",
        }
    }

    pub fn from_str_id(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "native" => Some(Self::Native),
            "claude-code" => Some(Self::ClaudeCode),
            "codex" => Some(Self::Codex),
            "antigravity" => Some(Self::Antigravity),
            "muse" => Some(Self::Muse),
            "opencode" => Some(Self::OpenCode),
            "acp" => Some(Self::Acp),
            _ => None,
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Native => "GoodVibes Native",
            Self::ClaudeCode => "Claude Code",
            Self::Codex => "Codex CLI",
            Self::Antigravity => "Antigravity",
            Self::Muse => "Muse Code",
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuthMethodSpec {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuthFlowSnapshot {
    pub flow_id: String,
    pub harness_id: HarnessSelectionId,
    pub profile_id: String,
    pub method_id: String,
    pub phase: String,
    #[serde(default)]
    pub authorization_url: Option<String>,
    #[serde(default)]
    pub accepts_code: bool,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuthAccountInfo {
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub subscription_type: Option<String>,
    #[serde(default)]
    pub plan_label: Option<String>,
    #[serde(default)]
    pub token_source: Option<String>,
    #[serde(default)]
    pub api_key_source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuthStatusResponse {
    pub harness_id: HarnessSelectionId,
    pub profile_id: String,
    pub logged_in: bool,
    pub available: bool,
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub account: Option<HarnessAuthAccountInfo>,
    #[serde(default)]
    pub auth_methods: Vec<HarnessAuthMethodSpec>,
    #[serde(default)]
    pub active_flow: Option<HarnessAuthFlowSnapshot>,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuthCancelResponse {
    pub cancelled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuthLogoutResponse {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUsageWindow {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub used_percent: f64,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub window_duration_mins: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUsageLimitsResponse {
    pub harness_id: HarnessSelectionId,
    pub profile_id: String,
    pub checked_at: String,
    #[serde(default)]
    pub windows: Vec<HarnessUsageWindow>,
    #[serde(default)]
    pub unavailable_reason: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessDiscoveredModel {
    pub id: String,
    #[serde(default)]
    pub resolved_model: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub is_default: Option<bool>,
    #[serde(default)]
    pub effort_levels: Option<Vec<String>>,
    #[serde(default)]
    pub default_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessModelsResponse {
    pub harness_id: HarnessSelectionId,
    pub profile_id: String,
    #[serde(default)]
    pub models: Vec<HarnessDiscoveredModel>,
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
    #[serde(default)]
    pub delivery_state: Option<String>,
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
    /// Canonical daemon returns `{ model: { registryKey, provider, id } | null, configured, configuredVia, effort }`.
    #[serde(default)]
    pub model: Option<Value>,
    #[serde(default)]
    pub registry_key: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub configured: bool,
    #[serde(default)]
    pub configured_via: Option<String>,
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
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetProcessNode {
    pub id: String,
    pub kind: String,
    /// Whom the node works for: `"you"` or `"system"` (platform upkeep).
    #[serde(default)]
    pub serves: Option<String>,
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
    #[serde(default)]
    pub session_ref: Option<FleetSessionRef>,
    #[serde(default)]
    pub observed: Option<FleetObserved>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetSessionRef {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetObserved {
    #[serde(default)]
    pub external_kind: String,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub liveness: Option<FleetObservedLiveness>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetObservedLiveness {
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub detail: String,
}

impl FleetProcessNode {
    /// True when this node is platform/daemon upkeep rather than user-facing work.
    pub fn is_system_service(&self) -> bool {
        match self.serves.as_deref() {
            Some("system") => true,
            Some("you") => false,
            _ => {
                self.kind == "code-index"
                    || matches!(
                        self.id.as_str(),
                        "runtime-heartbeat" | "daemon-heartbeat" | "ci-watch-poller"
                    )
            }
        }
    }

    /// True for terminal process states (engine + legacy spellings).
    pub fn is_terminal(&self) -> bool {
        matches!(
            self.state.as_str(),
            "done" | "completed" | "failed" | "killed" | "interrupted" | "cancelled" | "stopped"
        )
    }

    /// True when the node has failed, stalled, or is waiting on the user.
    pub fn is_unhealthy_or_needs_attention(&self) -> bool {
        self.needs_attention.is_some()
            || matches!(
                self.state.as_str(),
                "failed" | "stalled" | "awaiting-approval" | "waiting-approval" | "waiting-user"
            )
    }

    /// True when the node is in an active/in-flight state.
    pub fn is_running_state(&self) -> bool {
        matches!(
            self.state.as_str(),
            "queued"
                | "thinking"
                | "executing-tool"
                | "streaming"
                | "retrying"
                | "running"
                | "starting"
                | "stalled"
                | "awaiting-approval"
                | "waiting-approval"
                | "waiting-user"
        )
    }

    /// True when this node represents an externally launched CLI harness
    /// (Claude Code, Codex, opencode, etc.) that is currently open.
    pub fn is_open_external_harness(&self) -> bool {
        self.kind == "observed-external" && !self.is_terminal()
    }

    /// True when this node is an open hosted or externally observed CLI harness
    /// (live even when quiet/idle between turns).
    pub fn is_open_harness(&self) -> bool {
        matches!(self.kind.as_str(), "observed-external" | "acp-agent") && !self.is_terminal()
    }

    /// True when this node is background platform upkeep or a dormant scheduled
    /// watcher/trigger that should be hidden from Fleet views by default so
    /// Fleet stays focused on active work and currently open harnesses.
    /// Unhealthy or attention-needing services are never hidden.
    pub fn is_hidden_background_by_default(&self) -> bool {
        if self.is_unhealthy_or_needs_attention() {
            return false;
        }
        if self.is_system_service() {
            return true;
        }
        matches!(
            self.kind.as_str(),
            "watcher" | "schedule" | "trigger" | "hook-action"
        ) && matches!(self.state.as_str(), "idle" | "paused")
    }

    /// Honest secondary label for Fleet rows (avoids claiming `"native"` for
    /// external harnesses or platform background services).
    pub fn display_subtitle(&self) -> String {
        if self.kind == "observed-external" {
            if let Some(obs) = &self.observed {
                let leaf = obs
                    .cwd
                    .as_deref()
                    .and_then(|p| p.rsplit('/').find(|s| !s.is_empty()));
                return match (leaf, obs.pid) {
                    (Some(dir), pid) if pid > 0 => format!("External · {dir} · PID {pid}"),
                    (Some(dir), _) => format!("External · {dir}"),
                    (None, pid) if pid > 0 => format!("External · PID {pid}"),
                    _ => "External harness".to_string(),
                };
            }
            return "External harness".to_string();
        }
        if self.is_system_service() {
            return "Background service".to_string();
        }
        if let Some(provider) = self.provider.as_deref().filter(|s| !s.trim().is_empty()) {
            return provider.to_string();
        }
        match self.kind.as_str() {
            "acp-agent" => "Hosted harness".to_string(),
            "watcher" => "Watcher".to_string(),
            "schedule" => "Schedule".to_string(),
            "trigger" => "Trigger".to_string(),
            "hook-action" => "Hook".to_string(),
            "background-process" => "Background process".to_string(),
            _ => "native".to_string(),
        }
    }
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
    pub pausable: bool,
    #[serde(default)]
    pub resumable: bool,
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
    #[serde(default)]
    pub remember_options: Option<Vec<Value>>,
}

/// Pending approval returned by `approvals.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub id: String,
    #[serde(default)]
    pub status: Option<String>,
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

/// Work item returned by `work.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItem {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub criteria: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkListResponse {
    #[serde(default)]
    pub project_id: String,
    #[serde(default)]
    pub works: Vec<WorkItem>,
}

/// MCP tool catalog item returned by `mcp.tools.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolEntry {
    #[serde(default)]
    pub qualified_name: String,
    #[serde(default)]
    pub server_name: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolsListResponse {
    #[serde(default)]
    pub tools: Vec<McpToolEntry>,
}

/// Knowledge spine status & node rows (`knowledge.status`, `knowledge.nodes.list`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeStatus {
    #[serde(default)]
    pub ready: bool,
    #[serde(default)]
    pub source_count: usize,
    #[serde(default)]
    pub node_count: usize,
    #[serde(default)]
    pub edge_count: usize,
    #[serde(default)]
    pub issue_count: usize,
    #[serde(default)]
    pub candidate_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeNodeItem {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub confidence: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeNodesListResponse {
    #[serde(default)]
    pub items: Vec<KnowledgeNodeItem>,
    #[serde(default)]
    pub nodes: Vec<KnowledgeNodeItem>,
}

impl KnowledgeNodesListResponse {
    pub fn into_nodes(self) -> Vec<KnowledgeNodeItem> {
        if !self.items.is_empty() {
            self.items
        } else {
            self.nodes
        }
    }
}

/// Review snapshot returned by `review.snapshot`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSnapshot {
    #[serde(default)]
    pub sessions: usize,
    #[serde(default)]
    pub tasks: usize,
    #[serde(default)]
    pub pending_approvals: usize,
    #[serde(default)]
    pub remote_contracts: usize,
    #[serde(default)]
    pub panels: usize,
}

/// Calendar event returned by `calendar.events.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEventItem {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub start: String,
    #[serde(default)]
    pub end: String,
    #[serde(default)]
    pub all_day: bool,
    #[serde(default)]
    pub location: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEventsListResponse {
    #[serde(default)]
    pub events: Vec<CalendarEventItem>,
}

/// Email inbox message returned by `email.inbox.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailInboxMessage {
    #[serde(default)]
    pub uid: u64,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub body_preview: String,
    #[serde(default)]
    pub triage_label: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailInboxListResponse {
    #[serde(default)]
    pub messages: Vec<EmailInboxMessage>,
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub uid_validity: Option<u64>,
}

/// Tracked occasion returned by `occasions.list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccasionInner {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub person: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub recurrence: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccasionItem {
    #[serde(default)]
    pub occasion: OccasionInner,
    #[serde(default)]
    pub next_occurrence: Option<String>,
    #[serde(default)]
    pub days_until: Option<i64>,
    #[serde(default)]
    pub in_lead_window: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccasionsListResponse {
    #[serde(default)]
    pub occasions: Vec<OccasionItem>,
}

/// Check-in receipt returned by `checkin.receipts.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckinReceipt {
    pub id: String,
    #[serde(default)]
    pub ran_at: u64,
    #[serde(default)]
    pub trigger: String,
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub briefing_summary: String,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckinReceiptsResponse {
    #[serde(default)]
    pub receipts: Vec<CheckinReceipt>,
}

/// CI Watch row returned by `ci.watches.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiWatchItem {
    pub id: String,
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub r#ref: Option<String>,
    #[serde(default)]
    pub pr_number: Option<u64>,
    #[serde(default)]
    pub last_overall: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiWatchesListResponse {
    #[serde(default)]
    pub watches: Vec<CiWatchItem>,
}

/// Capability catalog item (`capabilities.list` / `capabilities.find`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityItem {
    pub id: String,
    #[serde(default)]
    pub group: String,
    #[serde(default, alias = "sentence")]
    pub does: String,
    #[serde(default)]
    pub runs_in: String,
    #[serde(default)]
    pub risk: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesListResponse {
    #[serde(default)]
    pub capabilities: Vec<CapabilityItem>,
}

/// Remote peers & pairing requests (`remote.peers.list`, `remote.pair.requests.list`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePeerItem {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePeersListResponse {
    #[serde(default)]
    pub peers: Vec<RemotePeerItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePairRequestItem {
    pub id: String,
    #[serde(default)]
    pub peer_kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub challenge_preview: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePairRequestsResponse {
    #[serde(default)]
    pub requests: Vec<RemotePairRequestItem>,
}

/// Channel route bindings (`routes.snapshot`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteBindingItem {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub surface_kind: String,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutesSnapshotResponse {
    #[serde(default)]
    pub total_bindings: usize,
    #[serde(default)]
    pub active_bindings: usize,
    #[serde(default)]
    pub bindings: Vec<RouteBindingItem>,
}

/// Security posture settings (`security.settings`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecuritySettingItem {
    pub key: String,
    #[serde(default)]
    pub current_state: String,
    #[serde(default)]
    pub default_state: String,
    #[serde(default)]
    pub insecure: bool,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecuritySettingsResponse {
    #[serde(default)]
    pub settings: Vec<SecuritySettingItem>,
}

/// Provider accounts & subscription status (`accounts.snapshot`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProviderEntry {
    pub provider_id: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub configured: bool,
    #[serde(default)]
    pub model_count: usize,
    #[serde(default)]
    pub active_route: String,
    #[serde(default)]
    pub auth_freshness: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsSnapshotResponse {
    #[serde(default)]
    pub providers: Vec<AccountProviderEntry>,
    #[serde(default)]
    pub configured_count: usize,
    #[serde(default)]
    pub issue_count: usize,
}

/// Principals list (`principals.list`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrincipalItem {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrincipalsListResponse {
    #[serde(default)]
    pub principals: Vec<PrincipalItem>,
}

/// Automation job rows (`automation.jobs.list`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationJobItem {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationJobsListResponse {
    #[serde(default)]
    pub items: Vec<AutomationJobItem>,
}

/// Power & voice status (`power.status.get`, `voice.status`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerKeepAwake {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub held: bool,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerStatusResponse {
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub keep_awake: PowerKeepAwake,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatusResponse {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub provider_count: usize,
    #[serde(default)]
    pub note: String,
}

/// Full message body returned by `email.inbox.read`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmailReadResponse {
    #[serde(default)]
    pub uid: u64,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub date: String,
    #[serde(default, alias = "bodyText", alias = "text", alias = "content")]
    pub body: String,
    #[serde(default)]
    pub uid_validity: Option<u64>,
}

/// Search hit returned by `companion.chat.messages.search`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSearchHit {
    pub session_id: String,
    #[serde(default)]
    pub session_title: String,
    #[serde(default)]
    pub message_id: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub snippet: String,
    #[serde(default)]
    pub created_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSearchResponse {
    #[serde(default)]
    pub items: Vec<ChatSearchHit>,
    #[serde(default)]
    pub total: usize,
}

/// Queued message item returned by `companion.chat.queuedMessages.list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessageItem {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "text", alias = "content")]
    pub body: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessagesListResponse {
    #[serde(default, alias = "messages")]
    pub items: Vec<QueuedMessageItem>,
}

/// Nested preview payload returned by `checkpoints.restorePreview`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestorePreviewBody {
    #[serde(default)]
    pub checkpoint_id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub affected_path_count: usize,
    #[serde(default)]
    pub affected_path_sample: Vec<String>,
    #[serde(default)]
    pub stat: Option<String>,
}

/// Checkpoint restore preview returned by `checkpoints.restorePreview`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestorePreviewResponse {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default, alias = "confirmToken")]
    pub confirm_token: Option<String>,
    #[serde(default)]
    pub preview: Option<CheckpointRestorePreviewBody>,
    #[serde(default)]
    pub affected_paths: Vec<String>,
    #[serde(default)]
    pub summary: Option<String>,
}

impl CheckpointRestorePreviewResponse {
    pub fn resolved_token(&self) -> Option<&str> {
        self.confirm_token
            .as_deref()
            .or(self.token.as_deref())
            .filter(|s| !s.is_empty())
    }

    pub fn display_summary(&self) -> String {
        if let Some(p) = &self.preview {
            if let Some(stat) = p.stat.as_deref().filter(|s| !s.is_empty()) {
                return format!("{} file(s) affected · {stat}", p.affected_path_count);
            }
            if p.affected_path_count > 0 {
                return format!("{} file(s) affected", p.affected_path_count);
            }
        }
        if !self.affected_paths.is_empty() {
            return format!("{} file(s) affected", self.affected_paths.len());
        }
        self.summary
            .clone()
            .unwrap_or_else(|| "Restore checkpoint with automatic safety snapshot".into())
    }
}

/// Daemon runtime metrics snapshot (`runtime.metrics.get`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeMetricsSummary {
    pub llm_started: u64,
    pub llm_success: u64,
    pub llm_error: u64,
    pub jev_decisions: u64,
    pub sandbox_executions: u64,
    pub http_2xx: u64,
}

impl RuntimeMetricsSummary {
    pub fn from_value(v: &Value) -> Self {
        let c = v.get("counters").unwrap_or(v);
        Self {
            llm_started: c
                .get("llm.requests.started")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            llm_success: c
                .get("llm.requests.total")
                .and_then(|x| x.get("success"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            llm_error: c
                .get("llm.requests.total")
                .and_then(|x| x.get("error"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            jev_decisions: c
                .get("jev.decisions.total")
                .and_then(|x| x.get("total"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            sandbox_executions: c
                .get("sandbox.executions.total")
                .and_then(|x| x.get("total"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            http_2xx: c
                .get("http.requests.total")
                .and_then(|x| x.get("2xx"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
        }
    }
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
