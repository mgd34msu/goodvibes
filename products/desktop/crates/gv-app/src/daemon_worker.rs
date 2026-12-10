//! Background Tokio daemon runtime: dual-lane SSE streaming + full operator RPC
//! dispatch across every GoodVibes domain (Chat, Work/Fleet, Library, Personal,
//! Places/MCP/Devices, Settings, Checkpoints/Rewind) + off-thread local git diff.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gv_client::{DaemonClient, lookup_config_path};
use gv_diff::{DiffFile, LocalWorktreeInfo, load_local_git_diff, load_local_git_worktrees};
use gv_protocol::{
    AccountProviderEntry, AutomationJobItem, CalendarEventItem, CapabilityItem, ChatMessage,
    ChatRole, ChatSearchHit, CheckinReceipt, CheckpointRestorePreviewResponse, CheckpointSummary,
    CiWatchItem, CompanionChatSession, DaemonStatus, EmailInboxMessage, EmailReadResponse,
    FleetProcessNode, HarnessAuthFlowSnapshot, HarnessAuthStatusResponse, HarnessCatalogEntry,
    HarnessModelsResponse, HarnessSelectionId, HarnessUsageLimitsResponse, KnowledgeNodeItem,
    KnowledgeStatus,
    McpDriftedTool, McpServerEntry, McpToolEntry, MemoryRecordItem, ModelCatalogItem,
    ModelsListResponse, OccasionItem, PendingApproval, PowerStatusResponse, PrincipalItem,
    QueuedMessageItem, RemotePairRequestItem, RemotePeerItem, ReviewSnapshot, RewindPlanResponse,
    RouteBindingItem, RuntimeMetricsSummary, SecuritySettingItem, VoiceStatusResponse, WorkItem,
    WorkspaceProject, extract_message_content_text,
};
use gv_state::{
    LiveToolActivity, PendingHunkRevert, SseLaneStatus, canonicalize_harness_provider_id,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

#[derive(Debug)]
pub struct CoreSnapshotData {
    pub status: DaemonStatus,
    pub harnesses: Option<Vec<HarnessCatalogEntry>>,
    pub active_harness: Option<HarnessSelectionId>,
    pub active_harness_session_id: Option<String>,
    pub default_harness: Option<HarnessSelectionId>,
    pub fleet: Option<Vec<FleetProcessNode>>,
    pub work_items: Option<Vec<WorkItem>>,
    pub approvals: Option<Vec<PendingApproval>>,
    pub projects: Option<Vec<WorkspaceProject>>,
    pub sessions: Option<Vec<CompanionChatSession>>,
    pub models: Option<Vec<ModelCatalogItem>>,
    pub current_model: Option<String>,
    pub current_model_route: Option<String>,
    pub current_model_effort: Option<String>,
    pub permission_mode: Option<String>,
    pub provider_harnesses: Option<std::collections::BTreeMap<String, HarnessSelectionId>>,
    pub checkpoints: Option<Vec<CheckpointSummary>>,
    pub ci_watches: Option<Vec<CiWatchItem>>,
}

#[derive(Debug)]
pub struct ExtendedSnapshotData {
    pub mcp_servers: Option<Vec<McpServerEntry>>,
    pub mcp_tools: Option<Vec<McpToolEntry>>,
    pub mcp_drifted: Option<Vec<McpDriftedTool>>,
    pub capabilities: Option<Vec<CapabilityItem>>,
    pub memory_records: Option<Vec<MemoryRecordItem>>,
    pub knowledge_status: Option<KnowledgeStatus>,
    pub knowledge_nodes: Option<Vec<KnowledgeNodeItem>>,
    pub review_snapshot: Option<ReviewSnapshot>,
    pub calendar_events: Option<Vec<CalendarEventItem>>,
    pub email_messages: Option<Vec<EmailInboxMessage>>,
    pub occasions: Option<Vec<OccasionItem>>,
    pub checkin_receipts: Option<Vec<CheckinReceipt>>,
    pub remote_peers: Option<Vec<RemotePeerItem>>,
    pub remote_pair_requests: Option<Vec<RemotePairRequestItem>>,
    pub security_settings: Option<Vec<SecuritySettingItem>>,
    pub account_providers: Option<Vec<AccountProviderEntry>>,
    pub principals: Option<Vec<PrincipalItem>>,
    pub route_bindings: Option<Vec<RouteBindingItem>>,
    pub automation_jobs: Option<Vec<AutomationJobItem>>,
    pub power_status: Option<PowerStatusResponse>,
    pub voice_status: Option<VoiceStatusResponse>,
    pub runtime_metrics: Option<RuntimeMetricsSummary>,
    pub runtime_tasks: Option<Vec<Value>>,
    pub contract_summaries: Option<Vec<Value>>,
    pub inbox_questions: Option<Vec<Value>>,
    pub work_plan_tasks: Option<Vec<Value>>,
    pub memory_review_queue: Option<Vec<MemoryRecordItem>>,
    pub memory_snapshots: Option<Vec<Value>>,
    pub consolidation_receipts: Option<Vec<Value>>,
    pub knowledge_candidates: Option<Vec<Value>>,
    pub checkin_config: Option<Value>,
    pub pairing_tokens: Option<Vec<Value>>,
    pub relay_codes: Option<Vec<Value>>,
    pub permission_rules: Option<Vec<Value>>,
    pub credentials_snapshot: Option<Value>,
    pub owner_profile_text: Option<String>,
    pub memory_vector_stats: Option<String>,
    pub automation_schedules: Option<Vec<Value>>,
    pub daemon_update_info: Option<String>,
    pub tailscale_info: Option<String>,
    pub cloudflare_info: Option<String>,
    pub payment_cards: Option<Vec<Value>>,
    pub cost_attribution_summary: Option<String>,
    pub email_uid_validity: Option<u64>,
    pub blocked_mcp_tools: Option<std::collections::HashSet<String>>,
    pub mcp_server_trust: Option<std::collections::HashMap<String, String>>,
}

#[derive(Debug)]
pub enum DaemonUpdate {
    CoreSnapshot(Box<CoreSnapshotData>),
    ExtendedSnapshot(Box<ExtendedSnapshotData>),
    MemoryUpdated(Vec<MemoryRecordItem>),
    CapabilitiesUpdated(Vec<CapabilityItem>),
    CapabilityResult {
        id: String,
        output: String,
    },
    AttachmentCreated {
        artifact_id: String,
        name: String,
    },
    ContextUsageUpdated {
        pct: Option<f64>,
        label: Option<String>,
    },
    KnowledgeDetailLoaded(String),
    SessionModelUpdated {
        model: String,
        effort: Option<String>,
    },
    GlobalModelUpdated,
    RewindApplied {
        undo_snapshot_id: Option<String>,
    },
    ConfigInspected(String),
    ProviderHarnessesUpdated(std::collections::BTreeMap<String, HarnessSelectionId>),
    HarnessAuthStatusUpdated(HarnessAuthStatusResponse),
    HarnessAuthFlowUpdated(HarnessAuthFlowSnapshot),
    HarnessUsageUpdated(HarnessUsageLimitsResponse),
    HarnessModelsUpdated(HarnessModelsResponse),
    HarnessLoggedOut(HarnessSelectionId),
    HarnessFlowCleared(HarnessSelectionId),
    SessionHarnessSynced(HarnessSelectionId),
    RewindPlanned(RewindPlanResponse),
    HunkRevertPlanned(PendingHunkRevert),
    CheckpointDiffLoaded(String),
    CheckpointRestorePlanned(CheckpointRestorePreviewResponse),
    EmailBodyLoaded(EmailReadResponse),
    KnowledgeResult(String),
    ChatSearchResults(Vec<ChatSearchHit>),
    QueuedMessagesLoaded(Vec<QueuedMessageItem>),
    ToolActivity {
        session_id: Option<String>,
        activity: LiveToolActivity,
    },
    SessionCreated {
        session_id: String,
        harness: Option<HarnessSelectionId>,
    },
    SendFailedRestorePrompt {
        prompt: String,
        error: String,
    },
    SessionLoaded {
        session_id: String,
        messages: Vec<ChatMessage>,
        harness: Option<HarnessSelectionId>,
    },
    SessionDeleted(String),
    LocalGitUpdated {
        diff_files: Vec<DiffFile>,
        worktrees: Vec<LocalWorktreeInfo>,
    },
    SseStatus(SseLaneStatus),
    StreamDelta {
        session_id: Option<String>,
        delta: String,
    },
    StreamReset {
        session_id: Option<String>,
        accumulated: Option<String>,
    },
    TurnFinished {
        session_id: Option<String>,
        error: Option<String>,
    },
    Unreachable(String),
    Notice(String),
}

#[derive(Debug)]
pub enum DaemonCommand {
    RefreshAll {
        active_project: Option<String>,
        active_session_id: Option<String>,
    },
    RefreshExtended,
    NewChat {
        project: Option<String>,
        harness: Option<HarnessSelectionId>,
    },
    SelectSession {
        session_id: String,
    },
    RenameSession {
        session_id: String,
        title: String,
    },
    DeleteSession {
        session_id: String,
    },
    SendMessage {
        session_id: Option<String>,
        project: Option<String>,
        harness: Option<HarnessSelectionId>,
        content: String,
        attachment_ids: Vec<String>,
    },
    CreateAttachment {
        name: String,
        content: String,
    },
    EditQueuedMessage {
        session_id: String,
        queued_id: String,
        content: String,
    },
    DeleteQueuedMessage {
        session_id: String,
        queued_id: String,
    },
    EditMessage {
        session_id: String,
        message_id: String,
        content: String,
    },
    SteerChat {
        session_id: String,
        content: String,
    },
    CancelTurn {
        session_id: String,
    },
    SelectSessionHarness {
        session_id: Option<String>,
        harness: HarnessSelectionId,
    },
    SetProviderHarness {
        provider: String,
        harness: HarnessSelectionId,
    },
    RefreshHarnessSubscription {
        harness: HarnessSelectionId,
        force_refresh: bool,
    },
    StartHarnessAuth {
        harness: HarnessSelectionId,
        method_id: Option<String>,
    },
    SubmitHarnessAuthCode {
        harness: HarnessSelectionId,
        flow_id: String,
        code: String,
    },
    CancelHarnessAuth {
        harness: HarnessSelectionId,
        flow_id: Option<String>,
    },
    LogoutHarnessAuth {
        harness: HarnessSelectionId,
    },
    SelectSessionModel {
        session_id: Option<String>,
        registry_key: String,
        effort: Option<String>,
    },
    SelectModel {
        registry_key: String,
        effort: Option<String>,
    },
    RefreshModels,
    RetryLastTurn {
        session_id: String,
        message_id: Option<String>,
    },
    SearchChatMessages(String),
    CreateCheckpoint {
        label: Option<String>,
        session_id: Option<String>,
    },
    LoadCheckpointDiff(String),
    PreviewRestoreCheckpoint {
        id: String,
        session_id: Option<String>,
    },
    ConfirmRestoreCheckpoint {
        id: String,
        confirm_token: Option<String>,
        session_id: Option<String>,
    },
    PreviewRevertHunk {
        path: String,
        hunk: String,
        session_id: Option<String>,
    },
    ConfirmRevertHunk {
        path: String,
        hunk: String,
        confirm_token: String,
        session_id: Option<String>,
    },
    ArchiveFinishedFleet,
    RunCiWatch(String),
    ApproveWorkPlan(String),
    DiscardWorkPlan(String),
    SearchKnowledge(String),
    AskKnowledge(String),
    IngestKnowledgeUrl(String),
    ReadEmailBody(u64),
    CreateCalendarEvent {
        title: String,
        start: String,
        end: String,
    },
    AcknowledgeOccasion(String),
    BlockMcpTool {
        server_name: String,
        tool_name: String,
    },
    UnblockMcpTool {
        server_name: String,
        tool_name: String,
    },
    RunWorktreeSetup {
        path: String,
        project: Option<String>,
    },
    DisconnectRemotePeer(String),
    RunCapability {
        id: String,
        working_directory: Option<String>,
    },
    SetPermissionMode(String),
    ApproveItem {
        id: String,
        expected_revision: u64,
        remember: bool,
        remember_tier: Option<String>,
    },
    DenyItem {
        id: String,
        expected_revision: u64,
        reason: Option<String>,
    },
    AnswerInboxQuestion {
        id: String,
        option: Option<String>,
        text: Option<String>,
        expected_revision: Option<u64>,
    },
    ResumeFleetNode(String),
    CreateTask {
        title: String,
        description: Option<String>,
    },
    CancelTask(String),
    RetryTask(String),
    CancelContract(String),
    CreateCiWatch(String),
    DeleteCiWatch(String),
    CreateWorkPlanTask(String),
    ToggleWorkPlanTask {
        id: String,
        done: bool,
    },
    DeleteWorkPlanTask(String),
    UpdateMemory {
        id: String,
        summary: String,
        detail: Option<String>,
    },
    ReviewMemory {
        id: String,
        state: String,
    },
    RestoreMemorySnapshot(String),
    DecideConsolidation {
        id: String,
        decision: String,
    },
    DecideKnowledgeCandidate {
        id: String,
        decision: String,
    },
    InspectKnowledgeItem(String),
    RebuildMemoryVectors,
    RunMemoryDoctor,
    DeleteCalendarEvent(String),
    UpdateEmailTriage {
        uid: u64,
        action: String,
        uid_validity: Option<u64>,
    },
    SendEmail {
        to: String,
        subject: String,
        text: String,
    },
    ProposeOccasion {
        title: String,
        date: String,
    },
    RemoveOccasion {
        id: String,
        line: String,
    },
    SetCheckinEnabled(bool),
    UpsertMcpServer {
        name: String,
        command: String,
    },
    RemoveMcpServer(String),
    SetMcpTrust {
        name: String,
        trust: String,
    },
    DiscardWorktree {
        path: String,
        project: Option<String>,
    },
    CreatePairingToken(String),
    DeletePairingToken(String),
    RevokeRelayCode(String),
    DeletePermissionRule(String),
    SetCredential {
        key: String,
        value: String,
    },
    DeleteCredential(String),
    SetProviderApiKey {
        provider: String,
        api_key: String,
    },
    SetOwnerProfile {
        key: String,
        value: String,
    },
    CreatePrincipal(String),
    DeletePrincipal(String),
    AutomationJobAction {
        id: String,
        action: String,
    },
    AutomationScheduleAction {
        id: String,
        action: String,
    },
    CheckDaemonUpdate,
    RestartDaemonService,
    ResetConfigKey(String),
    SteerFleetNode {
        id: String,
        text: String,
    },
    InterruptFleetNode(String),
    StopFleetNode(String),
    CleanFleet,
    ReloadMcpServers,
    RepinMcpServer(String),
    SearchCapabilities(String),
    SearchMemory(String),
    AddMemory {
        cls: String,
        summary: String,
        detail: Option<String>,
    },
    DeleteMemory(String),
    RunCheckInNow,
    ApprovePairRequest(String),
    RejectPairRequest(String),
    SetKeepAwake(bool),
    InspectConfigKey(String),
    SetConfigKey {
        key: String,
        raw_json: String,
    },
    RefreshLocalGit(String),
    PreviewRewind {
        session_id: String,
        scope: String,
        turn_id: Option<String>,
    },
    ApplyRewind {
        session_id: String,
        scope: String,
        confirm_token: String,
        turn_id: Option<String>,
    },
    UndoRewind {
        session_id: String,
        undo_snapshot_id: String,
    },
    StartLocalDaemon,
}

pub fn spawn_daemon_worker(
    client: Arc<DaemonClient>,
    initial_project: Option<String>,
    update_tx: mpsc::UnboundedSender<DaemonUpdate>,
    mut cmd_rx: mpsc::UnboundedReceiver<DaemonCommand>,
) {
    std::thread::Builder::new()
        .name("gv-daemon-runtime".into())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .build()
                .expect("failed to build Tokio runtime for daemon client");

            rt.block_on(async move {
                // Live SSE lane with valid runtime domains, Last-Event-ID resume, and bounded backoff.
                let sse_client = Arc::clone(&client);
                let sse_tx = update_tx.clone();
                let (sse_refresh_tx, mut sse_refresh_rx) = mpsc::unbounded_channel::<bool>();
                tokio::spawn(async move {
                    let mut backoff_secs = 1u64;
                    let mut last_id: Option<String> = None;
                    let domains = [
                        "agents",
                        "compaction",
                        "contracts",
                        "fleet",
                        "gate",
                        "session",
                        "tools",
                        "turn",
                    ];
                    loop {
                        let _ = sse_tx.send(DaemonUpdate::SseStatus(SseLaneStatus::Connecting));
                        let connected_at = Instant::now();
                        let mut saw_any = false;
                        let mut server_closed = false;
                        let resume_id = last_id.clone();
                        let res = sse_client
                            .stream_sse_lane(&domains, resume_id.as_deref(), |frame| {
                                if !saw_any {
                                    saw_any = true;
                                    let _ = sse_tx.send(DaemonUpdate::SseStatus(SseLaneStatus::Live));
                                }
                                if frame.event == "closed" {
                                    server_closed = true;
                                    let _ = sse_tx.send(DaemonUpdate::Notice(
                                        "Daemon closed event stream (verify operator token or reconnect).".into(),
                                    ));
                                    return false;
                                }
                                if let Some(id) = frame.id {
                                    last_id = Some(id);
                                }
                                handle_sse_frame(&frame.event, &frame.data, &sse_tx, &sse_refresh_tx);
                                true
                            })
                            .await;
                        if server_closed {
                            let _ = sse_tx.send(DaemonUpdate::SseStatus(SseLaneStatus::Reconnecting));
                            break;
                        }
                        if saw_any && connected_at.elapsed() >= Duration::from_secs(10) {
                            backoff_secs = 1;
                        }
                        if res.is_err() || saw_any {
                            let _ = sse_tx.send(DaemonUpdate::SseStatus(SseLaneStatus::Reconnecting));
                        }
                        tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                        backoff_secs = (backoff_secs * 2).min(30);
                    }
                });

                let mut tracked_project = initial_project;
                let mut tracked_session: Option<String> = None;
                let mut rpc_client = client
                    .as_ref()
                    .clone()
                    .with_project(tracked_project.clone());

                poll_core(
                    &rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    &update_tx,
                )
                .await;
                let mut harness_tracker = HarnessPollTracker::default();
                poll_extended(&rpc_client, &mut harness_tracker, &update_tx).await;

                let mut ticker = tokio::time::interval(Duration::from_secs(8));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut auth_ticker = tokio::time::interval(Duration::from_millis(1500));
                auth_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut tick_count: u64 = 0;

                loop {
                    tokio::select! {
                        _ = auth_ticker.tick(), if !harness_tracker.active_auth_harnesses.is_empty() => {
                            let polled: Vec<HarnessSelectionId> =
                                harness_tracker.active_auth_harnesses.iter().copied().collect();
                            for h in polled {
                                if let Ok(status) = rpc_client.harnesses_auth_status(h, None).await {
                                    harness_tracker.record_auth_status(&rpc_client, status, &update_tx);
                                }
                            }
                        }
                        _ = ticker.tick() => {
                            tick_count = tick_count.wrapping_add(1);
                            poll_core(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                            if tick_count.is_multiple_of(3) {
                                poll_extended(&rpc_client, &mut harness_tracker, &update_tx).await;
                            }
                        }
                        Some(reload_messages) = sse_refresh_rx.recv() => {
                            let mut should_reload = reload_messages;
                            while let Ok(more) = sse_refresh_rx.try_recv() {
                                should_reload |= more;
                            }
                            if should_reload
                                && let Some(sid) = tracked_session.as_deref()
                            {
                                let _ = load_session_messages(&rpc_client, sid, &update_tx).await;
                            }
                            poll_core(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                        }
                        maybe_cmd = cmd_rx.recv() => {
                            let Some(cmd) = maybe_cmd else { break };
                            handle_command(
                                cmd,
                                &mut rpc_client,
                                &mut tracked_project,
                                &mut tracked_session,
                                &mut harness_tracker,
                                &update_tx,
                            ).await;
                        }
                    }
                }
            });
        })
        .expect("failed to spawn daemon runtime thread");
}

#[derive(Default)]
struct HarnessPollTracker {
    active_auth_harnesses: std::collections::HashSet<HarnessSelectionId>,
    prev_logged_in: std::collections::HashMap<HarnessSelectionId, bool>,
    probe_gen: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<HarnessSelectionId, u64>>>,
    status_gen: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<HarnessSelectionId, u64>>>,
}

impl HarnessPollTracker {
    fn bump_gen(&self, harness: HarnessSelectionId) -> u64 {
        let mut map = self
            .probe_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = map.get(&harness).copied().unwrap_or(0).wrapping_add(1);
        map.insert(harness, next);
        next
    }

    fn bump_status_gen(&self, harness: HarnessSelectionId) -> u64 {
        let mut map = self
            .status_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = map.get(&harness).copied().unwrap_or(0).wrapping_add(1);
        map.insert(harness, next);
        next
    }

    fn current_status_gen(&self, harness: HarnessSelectionId) -> u64 {
        self.status_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&harness)
            .copied()
            .unwrap_or(0)
    }

    fn current_gen(&self, harness: HarnessSelectionId) -> u64 {
        self.probe_gen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&harness)
            .copied()
            .unwrap_or(0)
    }

    /// Reconcile a fresh `HarnessAuthStatusResponse` from any source (`auth_ticker`,
    /// `poll_extended`, `StartHarnessAuth`, `SubmitHarnessAuthCode`, or `LogoutHarnessAuth`).
    /// Keeps 1.5s polling active for pre-existing/WebUI-started flows and spawns a
    /// non-blocking background `usage`/`models` refresh on `false -> true` sign-in transitions.
    fn record_auth_status(
        &mut self,
        rpc_client: &DaemonClient,
        status: HarnessAuthStatusResponse,
        update_tx: &mpsc::UnboundedSender<DaemonUpdate>,
    ) {
        let h = status.harness_id;
        if h.is_paused() {
            return;
        }
        self.bump_status_gen(h);
        let still_active = status
            .active_flow
            .as_ref()
            .is_some_and(|f| matches!(f.phase.as_str(), "starting" | "waiting" | "verifying"));
        if still_active {
            self.active_auth_harnesses.insert(h);
        } else {
            self.active_auth_harnesses.remove(&h);
        }
        let now_logged_in = status.logged_in;
        let prev = self.prev_logged_in.insert(h, now_logged_in);
        let _ = update_tx.send(DaemonUpdate::HarnessAuthStatusUpdated(status));
        if prev == Some(false) && now_logged_in && h != HarnessSelectionId::Muse {
            self.spawn_probe(rpc_client.clone(), h, true, false, false, update_tx.clone());
        }
    }

    fn spawn_probe(
        &self,
        client: DaemonClient,
        harness: HarnessSelectionId,
        force_refresh: bool,
        include_status: bool,
        emit_notice: bool,
        update_tx: mpsc::UnboundedSender<DaemonUpdate>,
    ) {
        if harness.is_paused() {
            return;
        }
        let gen_map = std::sync::Arc::clone(&self.probe_gen);
        let status_gen_map = std::sync::Arc::clone(&self.status_gen);
        let my_gen = self.bump_gen(harness);
        let my_status_gen = self.current_status_gen(harness);
        tokio::spawn(async move {
            let is_current = || {
                gen_map
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get(&harness)
                    .copied()
                    .unwrap_or(0)
                    == my_gen
            };
            let is_status_current = || {
                status_gen_map
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get(&harness)
                    .copied()
                    .unwrap_or(0)
                    == my_status_gen
            };
            let mut failures: Vec<String> = Vec::new();
            if include_status {
                let (status_res, usage_res, models_res) = tokio::join!(
                    client.harnesses_auth_status(harness, None),
                    client.harnesses_usage(harness, None, force_refresh),
                    client.harnesses_models(harness, None, force_refresh),
                );
                if !is_current() {
                    return;
                }
                match status_res {
                    Ok(status) => {
                        if is_status_current() {
                            let _ = update_tx.send(DaemonUpdate::HarnessAuthStatusUpdated(status));
                        }
                    }
                    Err(err) => failures.push(format!("status: {err}")),
                }
                match usage_res {
                    Ok(usage) => {
                        let _ = update_tx.send(DaemonUpdate::HarnessUsageUpdated(usage));
                    }
                    Err(err) => failures.push(format!("limits: {err}")),
                }
                match models_res {
                    Ok(models) => {
                        let _ = update_tx.send(DaemonUpdate::HarnessModelsUpdated(models));
                    }
                    Err(err) => failures.push(format!("models: {err}")),
                }
            } else {
                let (usage_res, models_res) = tokio::join!(
                    client.harnesses_usage(harness, None, force_refresh),
                    client.harnesses_models(harness, None, force_refresh),
                );
                if !is_current() {
                    return;
                }
                if let Ok(usage) = usage_res {
                    let _ = update_tx.send(DaemonUpdate::HarnessUsageUpdated(usage));
                }
                if let Ok(models) = models_res {
                    let _ = update_tx.send(DaemonUpdate::HarnessModelsUpdated(models));
                }
            }
            if emit_notice && is_current() {
                if failures.is_empty() {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Refreshed {} subscription status, limits, and models",
                        harness.display_name()
                    )));
                } else {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "{} refresh failed ({})",
                        harness.display_name(),
                        failures.join("; ")
                    )));
                }
            }
        });
    }
}

async fn handle_command(
    cmd: DaemonCommand,
    rpc_client: &mut DaemonClient,
    tracked_project: &mut Option<String>,
    tracked_session: &mut Option<String>,
    harness_tracker: &mut HarnessPollTracker,
    update_tx: &mpsc::UnboundedSender<DaemonUpdate>,
) {
    match cmd {
        DaemonCommand::RefreshAll {
            active_project,
            active_session_id,
        } => {
            if active_project.is_some() {
                *tracked_project = active_project;
                rpc_client.set_project(tracked_project.clone());
            }
            if active_session_id.is_some() {
                *tracked_session = active_session_id;
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
            poll_extended(rpc_client, harness_tracker, update_tx).await;
        }
        DaemonCommand::RefreshExtended => {
            poll_extended(rpc_client, harness_tracker, update_tx).await;
        }
        DaemonCommand::NewChat { project, harness } => {
            if project.is_some() {
                *tracked_project = project.clone();
                rpc_client.set_project(tracked_project.clone());
            }
            match rpc_client
                .chat_sessions_create(Some("New chat"), project.as_deref())
                .await
            {
                Ok(session) => {
                    let applied_harness = if let Some(h) = harness.filter(|h| !h.is_paused()) {
                        match rpc_client.harnesses_select(&session.id, h).await {
                            Ok(_) => Some(h),
                            Err(err) => {
                                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                    "Could not select session harness {}: {err}",
                                    h.display_name()
                                )));
                                None
                            }
                        }
                    } else {
                        None
                    };
                    *tracked_session = Some(session.id.clone());
                    let _ = update_tx.send(DaemonUpdate::SessionLoaded {
                        session_id: session.id,
                        messages: Vec::new(),
                        harness: applied_harness,
                    });
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not create chat session: {err}"
                    )));
                }
            }
        }
        DaemonCommand::SelectSession { session_id } => {
            match load_session_messages(rpc_client, &session_id, update_tx).await {
                Ok(()) => {
                    *tracked_session = Some(session_id);
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not load session: {err}"
                    )));
                }
            }
        }
        DaemonCommand::RenameSession { session_id, title } => {
            match rpc_client.chat_sessions_rename(&session_id, &title).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Renamed chat to \"{title}\"")));
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Rename failed: {err}")));
                }
            }
        }
        DaemonCommand::DeleteSession { session_id } => {
            // Modern daemons return 409 SESSION_ACTIVE unless closed before delete.
            let _ = rpc_client.chat_sessions_close(&session_id).await;
            match rpc_client.chat_sessions_delete(&session_id).await {
                Ok(_) => {
                    if tracked_session.as_deref() == Some(session_id.as_str()) {
                        *tracked_session = None;
                    }
                    let _ = update_tx.send(DaemonUpdate::SessionDeleted(session_id));
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete failed: {err}")));
                }
            }
        }
        DaemonCommand::SendMessage {
            session_id,
            project,
            harness,
            content,
            attachment_ids,
        } => {
            if project.is_some() {
                *tracked_project = project.clone();
                rpc_client.set_project(tracked_project.clone());
            }
            let active_id = match session_id {
                Some(id) => Some(id),
                None => {
                    match rpc_client
                        .chat_sessions_create(Some(&summarize_title(&content)), project.as_deref())
                        .await
                    {
                        Ok(created) => {
                            let applied_harness = if let Some(h) = harness.filter(|h| !h.is_paused()) {
                                match rpc_client.harnesses_select(&created.id, h).await {
                                    Ok(_) => Some(h),
                                    Err(err) => {
                                        let msg = format!(
                                            "Could not select session harness {}: {err}",
                                            h.display_name()
                                        );
                                        let _ = rpc_client.chat_sessions_close(&created.id).await;
                                        let _ = rpc_client.chat_sessions_delete(&created.id).await;
                                        let _ = update_tx.send(DaemonUpdate::SendFailedRestorePrompt {
                                            prompt: content,
                                            error: msg,
                                        });
                                        return;
                                    }
                                }
                            } else {
                                None
                            };
                            *tracked_session = Some(created.id.clone());
                            let _ = update_tx.send(DaemonUpdate::SessionCreated {
                                session_id: created.id.clone(),
                                harness: applied_harness,
                            });
                            Some(created.id)
                        }
                        Err(err) => {
                            let _ = update_tx.send(DaemonUpdate::TurnFinished {
                                session_id: None,
                                error: Some(format!("Could not create chat session: {err}")),
                            });
                            None
                        }
                    }
                }
            };
            if let Some(sid) = active_id {
                match rpc_client
                    .chat_messages_create_with_attachments(&sid, &content, &attachment_ids)
                    .await
                {
                    Ok(_) => {
                        if let Ok(queued) = rpc_client.chat_queued_messages_list(&sid).await {
                            let _ = update_tx.send(DaemonUpdate::QueuedMessagesLoaded(queued.items));
                        }
                        poll_core(
                            rpc_client,
                            tracked_project.as_deref(),
                            Some(&sid),
                            update_tx,
                        )
                        .await;
                    }
                    Err(err) => {
                        let _ = update_tx.send(DaemonUpdate::TurnFinished {
                            session_id: Some(sid),
                            error: Some(format!("Send failed: {err}")),
                        });
                    }
                }
            }
        }
        DaemonCommand::CreateAttachment { name, content } => {
            match rpc_client.artifacts_create_text(&name, &content).await {
                Ok(val) => {
                    let aid = val
                        .get("artifact")
                        .and_then(|a| a.get("id"))
                        .or_else(|| val.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if !aid.is_empty() {
                        let _ = update_tx.send(DaemonUpdate::AttachmentCreated {
                            artifact_id: aid,
                            name: name.clone(),
                        });
                        let _ = update_tx.send(DaemonUpdate::Notice(format!("Attached {name}")));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::Notice(
                            "Daemon created artifact without an ID".into(),
                        ));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Attachment upload failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::EditQueuedMessage {
            session_id,
            queued_id,
            content,
        } => {
            match rpc_client
                .chat_queued_edit(&session_id, &queued_id, &content)
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Updated queued message".into()));
                    if let Ok(queued) = rpc_client.chat_queued_messages_list(&session_id).await {
                        let _ = update_tx.send(DaemonUpdate::QueuedMessagesLoaded(queued.items));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not edit queued message: {err}"
                    )));
                }
            }
        }
        DaemonCommand::DeleteQueuedMessage {
            session_id,
            queued_id,
        } => match rpc_client.chat_queued_delete(&session_id, &queued_id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Removed queued message".into()));
                if let Ok(queued) = rpc_client.chat_queued_messages_list(&session_id).await {
                    let _ = update_tx.send(DaemonUpdate::QueuedMessagesLoaded(queued.items));
                }
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Could not remove queued message: {err}"
                )));
            }
        },
        DaemonCommand::EditMessage {
            session_id,
            message_id,
            content,
        } => {
            match rpc_client
                .chat_messages_edit(&session_id, &message_id, &content)
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Branched conversation from edited message".into()));
                    let _ = load_session_messages(rpc_client, &session_id, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not edit message: {err}"
                    )));
                }
            }
        }
        DaemonCommand::SteerChat {
            session_id,
            content,
        } => match rpc_client.chat_messages_steer(&session_id, &content).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Steer message sent to active turn".into()));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Steer failed: {err}")));
            }
        },
        DaemonCommand::CancelTurn { session_id } => {
            match rpc_client.chat_turns_cancel(&session_id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::TurnFinished {
                        session_id: Some(session_id),
                        error: None,
                    });
                    let _ = update_tx.send(DaemonUpdate::Notice("Stopped active turn.".into()));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Cancel failed: {err}")));
                }
            }
        }
        DaemonCommand::SelectSessionHarness {
            session_id,
            harness,
        } => {
            if harness.is_paused() {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "{} is temporarily disabled to protect users from account bans.",
                    harness.display_name()
                )));
                return;
            }
            if let Some(sid) = session_id {
                *tracked_session = Some(sid.clone());
                match rpc_client.harnesses_select(&sid, harness).await {
                    Ok(_) => {
                        let _ = update_tx.send(DaemonUpdate::SessionHarnessSynced(harness));
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Session harness switched to {}",
                            harness.display_name()
                        )));
                    }
                    Err(err) => {
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Could not switch session harness: {err}"
                        )));
                    }
                }
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            } else {
                // Local draft override for the next new chat; never mutates global provider.harness.
                let _ = update_tx.send(DaemonUpdate::SessionHarnessSynced(harness));
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Draft session harness set to {}",
                    harness.display_name()
                )));
            }
        }
        DaemonCommand::SetProviderHarness { provider, harness } => {
            if harness.is_paused() {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "{} is temporarily disabled to protect users from account bans.",
                    harness.display_name()
                )));
                return;
            }
            // Serialized read-modify-write against the daemon so concurrent
            // polls, rapid clicks, or external WebUI/TUI edits are never clobbered.
            let canonical_target = canonicalize_harness_provider_id(&provider);
            match rpc_client.config_get("provider.harnesses").await {
                Ok(existing) => {
                    let mut raw_obj = match existing {
                        Value::Object(map) => map,
                        Value::Null => serde_json::Map::new(),
                        _ => serde_json::Map::new(),
                    };
                    // Strip all vendor aliases for this canonical provider (e.g. "gemini" + "google")
                    // and any legacy paused harnesses (e.g. "antigravity") so updating another
                    // provider never fails daemon validation on a stale paused entry.
                    raw_obj.retain(|k, v| {
                        canonicalize_harness_provider_id(k) != canonical_target
                            && !v
                                .as_str()
                                .and_then(HarnessSelectionId::from_str_id)
                                .is_some_and(HarnessSelectionId::is_paused)
                    });
                    raw_obj.insert(canonical_target.clone(), json!(harness.as_str()));
                    let next_value = Value::Object(raw_obj);
                    match rpc_client
                        .config_set("provider.harnesses", next_value.clone())
                        .await
                    {
                        Ok(_) => {
                            let parsed = parse_provider_harnesses_value(&next_value);
                            let _ = update_tx.send(DaemonUpdate::ProviderHarnessesUpdated(parsed));
                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                "{canonical_target} models routed to {}",
                                harness.display_name()
                            )));
                        }
                        Err(err) => {
                            let msg = err.to_string();
                            let notice = if msg.contains("Invalid config key") {
                                "Running goodvibes-daemon predates provider.harnesses — rebuild and restart goodvibes-daemon to configure per-provider harnesses.".to_string()
                            } else {
                                format!("Could not update provider.harnesses: {msg}")
                            };
                            let _ = update_tx.send(DaemonUpdate::Notice(notice));
                        }
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not read provider.harnesses before update: {err}"
                    )));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::RefreshHarnessSubscription {
            harness,
            force_refresh,
        } => {
            if harness.is_paused() {
                return;
            }
            // Run slow CLI probes off the main select! loop so chat/approvals/cancel never stall.
            let _ = harness_tracker.current_gen(harness);
            harness_tracker.spawn_probe(
                rpc_client.clone(),
                harness,
                force_refresh,
                true,
                true,
                update_tx.clone(),
            );
        }
        DaemonCommand::StartHarnessAuth { harness, method_id } => {
            if harness.is_paused() {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "{} is temporarily disabled to protect users from account bans.",
                    harness.display_name()
                )));
                return;
            }
            harness_tracker.bump_gen(harness);
            harness_tracker.bump_status_gen(harness);
            match rpc_client
                .harnesses_auth_start(harness, method_id.as_deref(), None)
                .await
            {
                Ok(flow) => {
                    if matches!(flow.phase.as_str(), "starting" | "waiting" | "verifying") {
                        harness_tracker.active_auth_harnesses.insert(harness);
                    } else {
                        harness_tracker.active_auth_harnesses.remove(&harness);
                        if flow.phase == "failed"
                            && let Some(msg) = flow.message.as_deref()
                        {
                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                "{} sign-in failed: {msg}",
                                harness.display_name()
                            )));
                        }
                    }
                    let _ = update_tx.send(DaemonUpdate::HarnessAuthFlowUpdated(flow));
                    if let Ok(status) = rpc_client.harnesses_auth_status(harness, None).await {
                        harness_tracker.record_auth_status(rpc_client, status, update_tx);
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not start {} sign-in: {err}",
                        harness.display_name()
                    )));
                }
            }
        }
        DaemonCommand::SubmitHarnessAuthCode {
            harness,
            flow_id,
            code,
        } => {
            if harness.is_paused() {
                return;
            }
            harness_tracker.bump_gen(harness);
            harness_tracker.bump_status_gen(harness);
            match rpc_client
                .harnesses_auth_submit_code(harness, &flow_id, &code, None)
                .await
            {
                Ok(flow) => {
                    let phase = flow.phase.clone();
                    let flow_msg = flow.message.clone();
                    if matches!(phase.as_str(), "starting" | "waiting" | "verifying") {
                        harness_tracker.active_auth_harnesses.insert(harness);
                    } else {
                        harness_tracker.active_auth_harnesses.remove(&harness);
                    }
                    let _ = update_tx.send(DaemonUpdate::HarnessAuthFlowUpdated(flow));
                    if phase == "failed" {
                        let detail = flow_msg.unwrap_or_else(|| "Sign-in code was rejected.".to_string());
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "{} sign-in failed: {detail}",
                            harness.display_name()
                        )));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Submitted sign-in code to {}",
                            harness.display_name()
                        )));
                    }
                    if let Ok(status) = rpc_client.harnesses_auth_status(harness, None).await {
                        harness_tracker.record_auth_status(rpc_client, status, update_tx);
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not submit {} sign-in code: {err}",
                        harness.display_name()
                    )));
                }
            }
        }
        DaemonCommand::CancelHarnessAuth { harness, flow_id } => {
            if harness.is_paused() {
                return;
            }
            harness_tracker.bump_gen(harness);
            harness_tracker.bump_status_gen(harness);
            match rpc_client
                .harnesses_auth_cancel(harness, flow_id.as_deref(), None)
                .await
            {
                Ok(_) => {
                    harness_tracker.active_auth_harnesses.remove(&harness);
                    let _ = update_tx.send(DaemonUpdate::HarnessFlowCleared(harness));
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Cancelled {} sign-in",
                        harness.display_name()
                    )));
                    if let Ok(status) = rpc_client.harnesses_auth_status(harness, None).await {
                        harness_tracker.record_auth_status(rpc_client, status, update_tx);
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not cancel {} sign-in: {err}",
                        harness.display_name()
                    )));
                }
            }
        }
        DaemonCommand::LogoutHarnessAuth { harness } => {
            if harness.is_paused() {
                return;
            }
            harness_tracker.bump_gen(harness);
            harness_tracker.bump_status_gen(harness);
            match rpc_client.harnesses_auth_logout(harness, None).await {
                Ok(res) => {
                    if res.ok {
                        harness_tracker.active_auth_harnesses.remove(&harness);
                        harness_tracker.prev_logged_in.insert(harness, false);
                        let _ = update_tx.send(DaemonUpdate::HarnessLoggedOut(harness));
                        let _ = update_tx.send(DaemonUpdate::Notice(res.message));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Could not sign out of {}: {}",
                            harness.display_name(),
                            res.message
                        )));
                    }
                    if let Ok(status) = rpc_client.harnesses_auth_status(harness, None).await {
                        harness_tracker.record_auth_status(rpc_client, status, update_tx);
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not sign out of {}: {err}",
                        harness.display_name()
                    )));
                }
            }
        }
        DaemonCommand::SelectSessionModel {
            session_id,
            registry_key,
            effort,
        } => {
            let res = if let Some(sid) = session_id.as_deref()
                && let Some((prov, model_bare)) = registry_key.split_once(':')
            {
                rpc_client
                    .chat_sessions_update_model(sid, prov, model_bare, effort.as_deref())
                    .await
            } else {
                rpc_client
                    .models_current_set_with_effort(&registry_key, effort.as_deref())
                    .await
            };
            match res {
                Ok(_) => {
                    if session_id.is_some() {
                        let _ = update_tx.send(DaemonUpdate::SessionModelUpdated {
                            model: registry_key.clone(),
                            effort: effort.clone(),
                        });
                    } else {
                        let _ = update_tx.send(DaemonUpdate::GlobalModelUpdated);
                    }
                    let msg = match effort {
                        Some(eff) => format!("Session model set to {registry_key} ({eff})"),
                        None => format!("Session model set to {registry_key}"),
                    };
                    let _ = update_tx.send(DaemonUpdate::Notice(msg));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not set session model: {err}"
                    )));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::SelectModel {
            registry_key,
            effort,
        } => {
            match rpc_client
                .models_current_set_with_effort(&registry_key, effort.as_deref())
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::GlobalModelUpdated);
                    let msg = match effort {
                        Some(eff) => format!("Active model set to {registry_key} (effort: {eff})"),
                        None => format!("Active model set to {registry_key}"),
                    };
                    let _ = update_tx.send(DaemonUpdate::Notice(msg));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not set model: {err}"
                    )));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::RefreshModels => match rpc_client.models_refresh().await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Model catalog refreshed".into()));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Model refresh failed: {err}"
                )));
            }
        },
        DaemonCommand::RetryLastTurn {
            session_id,
            message_id,
        } => {
            match rpc_client
                .chat_messages_retry_by_id(&session_id, message_id.as_deref())
                .await
            {
                Ok(val) => {
                    let started = val
                        .get("turnStarted")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let _ = update_tx.send(DaemonUpdate::Notice("Retrying last turn…".into()));
                    if !started {
                        let _ = update_tx.send(DaemonUpdate::TurnFinished {
                            session_id: Some(session_id.clone()),
                            error: None,
                        });
                        let _ = load_session_messages(rpc_client, &session_id, update_tx).await;
                    }
                }
                Err(err) => {
                    let msg = format!("Retry failed: {err}");
                    let _ = update_tx.send(DaemonUpdate::TurnFinished {
                        session_id: Some(session_id),
                        error: Some(msg),
                    });
                }
            }
        }
        DaemonCommand::SearchChatMessages(query) => {
            if query.trim().is_empty() {
                let _ = update_tx.send(DaemonUpdate::ChatSearchResults(Vec::new()));
            } else {
                match rpc_client.chat_messages_search(&query).await {
                    Ok(resp) => {
                        let _ = update_tx.send(DaemonUpdate::ChatSearchResults(resp.items));
                    }
                    Err(err) => {
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Chat search failed: {err}"
                        )));
                    }
                }
            }
        }
        DaemonCommand::CreateCheckpoint { label, session_id } => {
            match rpc_client
                .checkpoints_create(label.as_deref(), session_id.as_deref())
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Manual checkpoint created".into()));
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Checkpoint create failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::LoadCheckpointDiff(id) => match rpc_client.checkpoints_diff(&id).await {
            Ok(val) => {
                let text = val
                    .get("diff")
                    .and_then(|d| {
                        d.get("unifiedDiff")
                            .and_then(Value::as_str)
                            .or_else(|| d.as_str())
                    })
                    .or_else(|| val.get("patch").and_then(Value::as_str))
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string())
                    });
                let _ = update_tx.send(DaemonUpdate::CheckpointDiffLoaded(text));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Checkpoint diff failed: {err}"
                )));
            }
        },
        DaemonCommand::PreviewRestoreCheckpoint { id, session_id } => {
            match rpc_client
                .checkpoints_restore_preview(&id, session_id.as_deref())
                .await
            {
                Ok(preview) => {
                    let _ = update_tx.send(DaemonUpdate::CheckpointRestorePlanned(preview));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Restore preview failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::ConfirmRestoreCheckpoint {
            id,
            confirm_token,
            session_id,
        } => {
            match rpc_client
                .checkpoints_restore(&id, confirm_token.as_deref(), session_id.as_deref())
                .await
            {
                Ok(val) => {
                    if val.get("refused").and_then(Value::as_bool) == Some(true) {
                        let reason = val
                            .get("refusal")
                            .and_then(|r| r.get("reason").or_else(|| r.get("message")))
                            .and_then(Value::as_str)
                            .unwrap_or("Restore was refused by daemon");
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Checkpoint restore refused: {reason}"
                        )));
                    } else {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Checkpoint {id} restored")));
                    }
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Checkpoint restore failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::PreviewRevertHunk {
            path,
            hunk,
            session_id,
        } => {
            match rpc_client
                .checkpoints_revert_hunk_preview(&path, &hunk, session_id.as_deref())
                .await
            {
                Ok(preview) => {
                    let _ = update_tx.send(DaemonUpdate::HunkRevertPlanned(PendingHunkRevert {
                        path,
                        hunk,
                        preview,
                    }));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Hunk revert preview failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::ConfirmRevertHunk {
            path,
            hunk,
            confirm_token,
            session_id,
        } => {
            match rpc_client
                .checkpoints_revert_hunk(&path, &hunk, &confirm_token, session_id.as_deref())
                .await
            {
                Ok(val) => {
                    if val.get("refused").and_then(Value::as_bool) == Some(true) {
                        let reason = val
                            .get("refusal")
                            .and_then(|r| r.get("reason").or_else(|| r.get("message")))
                            .and_then(Value::as_str)
                            .unwrap_or("Revert hunk was refused by daemon");
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Hunk revert refused: {reason}")));
                    } else {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Reverted hunk in {path}")));
                    }
                    if let Some(dir) = tracked_project.as_deref() {
                        refresh_local_git(dir, update_tx).await;
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Hunk revert failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::ArchiveFinishedFleet => match rpc_client.fleet_archive_finished().await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Archived finished fleet rows".into()));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Archive failed: {err}"
                )));
            }
        },
        DaemonCommand::RunCiWatch(id) => match rpc_client.ci_watch_run(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Triggered CI watch {id}")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("CI watch run failed: {err}")));
            }
        },
        DaemonCommand::ApproveWorkPlan(id) => match rpc_client.work_plan_approve(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Approved plan for {id}")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Approve plan failed: {err}"
                )));
            }
        },
        DaemonCommand::DiscardWorkPlan(id) => match rpc_client.work_plan_discard(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Discarded plan for {id}")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Discard plan failed: {err}"
                )));
            }
        },
        DaemonCommand::SearchKnowledge(query) => match rpc_client.knowledge_search(&query).await {
            Ok(val) => {
                let pretty =
                    serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                let _ = update_tx.send(DaemonUpdate::KnowledgeResult(pretty));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Knowledge search failed: {err}"
                )));
            }
        },
        DaemonCommand::AskKnowledge(question) => match rpc_client.knowledge_ask(&question).await {
            Ok(val) => {
                let text = val
                    .get("answer")
                    .and_then(|a| a.get("text").and_then(Value::as_str).or_else(|| a.as_str()))
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string())
                    });
                let _ = update_tx.send(DaemonUpdate::KnowledgeResult(text));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Knowledge ask failed: {err}"
                )));
            }
        },
        DaemonCommand::IngestKnowledgeUrl(url) => {
            match rpc_client.knowledge_ingest_url(&url).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Ingested {url}")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Knowledge ingest failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::ReadEmailBody(uid) => match rpc_client.email_inbox_read(uid).await {
            Ok(body) => {
                let _ = update_tx.send(DaemonUpdate::EmailBodyLoaded(body));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Email read failed: {err}"
                )));
            }
        },
        DaemonCommand::CreateCalendarEvent { title, start, end } => {
            match rpc_client.calendar_events_create(&title, &start, &end).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Calendar event \"{title}\" created"
                    )));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Calendar event failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::AcknowledgeOccasion(id) => {
            match rpc_client.occasions_acknowledge(&id).await {
                Ok(val) => {
                    if val.get("ok").and_then(Value::as_bool) == Some(false)
                        || val.get("changed").and_then(Value::as_bool) == Some(false)
                    {
                        let reason = val
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Occasion not updated");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let _ =
                            update_tx.send(DaemonUpdate::Notice("Occasion acknowledged".into()));
                    }
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Occasion acknowledge failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::BlockMcpTool {
            server_name,
            tool_name,
        } => match rpc_client.mcp_tool_block(&server_name, &tool_name).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Blocked MCP tool {server_name}:{tool_name}"
                )));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Block MCP tool failed: {err}"
                )));
            }
        },
        DaemonCommand::UnblockMcpTool {
            server_name,
            tool_name,
        } => match rpc_client.mcp_tool_unblock(&server_name, &tool_name).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Unblocked MCP tool {server_name}:{tool_name}"
                )));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Unblock MCP tool failed: {err}"
                )));
            }
        },
        DaemonCommand::RunWorktreeSetup { path, project } => {
            match rpc_client
                .worktrees_setup_run(&path, project.as_deref())
                .await
            {
                Ok(val) => {
                    let state = val
                        .pointer("/setup/state")
                        .and_then(Value::as_str)
                        .unwrap_or("succeeded");
                    let err_msg = val.pointer("/setup/error").and_then(Value::as_str);
                    let not_used = val
                        .get("projectCommandsNotUsed")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty());
                    let mut notice = match (state, err_msg) {
                        ("failed", Some(e)) => format!("Worktree setup failed: {e}"),
                        ("failed", None) => format!("Worktree setup failed for {path}"),
                        ("skipped", _) => format!("Worktree setup skipped for {path}"),
                        _ => format!("Worktree setup succeeded for {path}"),
                    };
                    if let Some(reason) = not_used {
                        notice.push_str(&format!(" ({reason})"));
                    }
                    let _ = update_tx.send(DaemonUpdate::Notice(notice));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Worktree setup failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::DisconnectRemotePeer(peer_id) => {
            match rpc_client.remote_peers_disconnect(&peer_id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Disconnected peer {peer_id}"
                    )));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Disconnect peer failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::RunCapability {
            id,
            working_directory,
        } => match rpc_client
            .capabilities_run(&id, working_directory.as_deref())
            .await
        {
            Ok(val) => {
                let pretty = serde_json::to_string_pretty(&val)
                    .unwrap_or_else(|_| val.to_string());
                let _ = update_tx.send(DaemonUpdate::CapabilityResult {
                    id: id.clone(),
                    output: pretty,
                });
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Ran capability {id}")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!(
                    "Capability run failed: {err}"
                )));
            }
        },
        DaemonCommand::SetPermissionMode(mode) => {
            match rpc_client.config_set("permissions.mode", json!(mode)).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Permission mode set to {mode}")));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not update permission mode: {err}"
                    )));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::ApproveItem {
            id,
            expected_revision,
            remember,
            remember_tier,
        } => {
            match rpc_client
                .approvals_approve_with_tier(
                    &id,
                    expected_revision,
                    remember,
                    remember_tier.as_deref(),
                )
                .await
            {
                Ok(val) => {
                    if val.get("applied").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .pointer("/refusal/reason")
                            .or_else(|| val.get("reason"))
                            .and_then(Value::as_str)
                            .unwrap_or("Approval could not be applied");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let detail = match (remember, remember_tier.as_deref()) {
                            (true, Some(tier)) => format!("remembered: {tier}"),
                            (true, None) => "remembered".to_string(),
                            (false, _) => "once".to_string(),
                        };
                        let _ = update_tx.send(DaemonUpdate::Notice(format!("Approved ({detail})")));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Approve failed: {err}")));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::DenyItem {
            id,
            expected_revision,
            reason,
        } => {
            match rpc_client
                .approvals_deny(&id, expected_revision, reason.as_deref())
                .await
            {
                Ok(val) => {
                    if val.get("applied").and_then(Value::as_bool) == Some(false) {
                        let msg = val
                            .pointer("/refusal/reason")
                            .or_else(|| val.get("reason"))
                            .and_then(Value::as_str)
                            .unwrap_or("Denial could not be applied");
                        let _ = update_tx.send(DaemonUpdate::Notice(msg.to_string()));
                    } else {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice("Denied approval request".into()));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Deny failed: {err}")));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::AnswerInboxQuestion {
            id,
            option,
            text,
            expected_revision,
        } => {
            match rpc_client
                .inbox_answer(&id, option.as_deref(), text.as_deref(), expected_revision)
                .await
            {
                Ok(val) => {
                    if val.get("applied").and_then(Value::as_bool) == Some(false) {
                        let msg = val
                            .pointer("/refusal/reason")
                            .or_else(|| val.get("reason"))
                            .and_then(Value::as_str)
                            .unwrap_or("Answer could not be applied");
                        let _ = update_tx.send(DaemonUpdate::Notice(msg.to_string()));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::Notice("Answer sent".into()));
                    }
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Answer failed: {err}")));
                }
            }
        }
        DaemonCommand::ResumeFleetNode(id) => match rpc_client.fleet_resume(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Resumed {id}")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Resume failed: {err}")));
            }
        },
        DaemonCommand::CreateTask { title, description } => {
            match rpc_client.tasks_create(&title, description.as_deref()).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Created task \"{title}\"")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Create task failed: {err}")));
                }
            }
        }
        DaemonCommand::CancelTask(id) => match rpc_client.tasks_cancel(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Cancelled task {id}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Cancel task failed: {err}")));
            }
        },
        DaemonCommand::RetryTask(id) => match rpc_client.tasks_retry(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Retrying task {id}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Retry task failed: {err}")));
            }
        },
        DaemonCommand::CancelContract(id) => match rpc_client.contracts_cancel(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Cancelled contract {id}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Cancel contract failed: {err}")));
            }
        },
        DaemonCommand::CreateCiWatch(target) => match rpc_client.ci_watches_create(&target).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Created CI watch for {target}")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Create CI watch failed: {err}")));
            }
        },
        DaemonCommand::DeleteCiWatch(id) => match rpc_client.ci_watches_delete(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Deleted CI watch".into()));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete CI watch failed: {err}")));
            }
        },
        DaemonCommand::CreateWorkPlanTask(title) => {
            match rpc_client.work_plan_task_create(&title).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Added work plan task \"{title}\"")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Add plan task failed: {err}")));
                }
            }
        }
        DaemonCommand::ToggleWorkPlanTask { id, done } => {
            let status = if done { "done" } else { "pending" };
            match rpc_client.work_plan_task_status(&id, status).await {
                Ok(_) => {
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Update plan task failed: {err}")));
                }
            }
        }
        DaemonCommand::DeleteWorkPlanTask(id) => match rpc_client.work_plan_task_delete(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Deleted work plan task".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete plan task failed: {err}")));
            }
        },
        DaemonCommand::UpdateMemory {
            id,
            summary,
            detail,
        } => match rpc_client.memory_update(&id, &summary, detail.as_deref()).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Updated memory record".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Memory update failed: {err}")));
            }
        },
        DaemonCommand::ReviewMemory { id, state } => {
            match rpc_client.memory_update_review(&id, &state).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Marked memory as {state}")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Memory review failed: {err}")));
                }
            }
        }
        DaemonCommand::RestoreMemorySnapshot(snapshot_id) => {
            match rpc_client.memory_snapshots_restore(&snapshot_id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Restored memory snapshot".into()));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Snapshot restore failed: {err}")));
                }
            }
        }
        DaemonCommand::DecideConsolidation { id, decision } => {
            match rpc_client.memory_consolidation_decide(&id, &decision).await {
                Ok(val) => {
                    if val.get("decided").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .pointer("/refusal/reason")
                            .or_else(|| val.pointer("/refusal/code"))
                            .and_then(Value::as_str)
                            .unwrap_or("Consolidation decision refused");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Consolidation: {decision}")));
                    }
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Consolidation decision failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::DecideKnowledgeCandidate { id, decision } => {
            match rpc_client.knowledge_candidate_decide(&id, &decision).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Knowledge candidate {decision}")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Candidate decision failed: {err}")));
                }
            }
        }
        DaemonCommand::InspectKnowledgeItem(id) => match rpc_client.knowledge_item_get(&id).await {
            Ok(val) => {
                let pretty = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                let _ = update_tx.send(DaemonUpdate::KnowledgeDetailLoaded(pretty));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Could not load item: {err}")));
            }
        },
        DaemonCommand::RebuildMemoryVectors => match rpc_client.memory_vector_rebuild().await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Memory vector index rebuilt".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Vector rebuild failed: {err}")));
            }
        },
        DaemonCommand::RunMemoryDoctor => match rpc_client.memory_doctor().await {
            Ok(val) => {
                let active = val
                    .pointer("/embeddings/activeProviderId")
                    .and_then(Value::as_str)
                    .unwrap_or("none");
                let warnings = val
                    .pointer("/embeddings/warnings")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                let vec_enabled = val
                    .pointer("/vector/enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let vec_avail = val
                    .pointer("/vector/available")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let vec_err = val.pointer("/vector/error").and_then(Value::as_str);
                let vec_state = match (vec_enabled, vec_avail, vec_err) {
                    (_, _, Some(err)) => format!("error ({err})"),
                    (false, _, None) => "disabled".to_string(),
                    (true, true, None) => "available".to_string(),
                    (true, false, None) => "unavailable".to_string(),
                };
                let summary =
                    format!("embeddings={active}, vector={vec_state}, warnings={warnings}");
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Memory doctor: {summary}")));
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Memory doctor failed: {err}")));
            }
        },
        DaemonCommand::DeleteCalendarEvent(id) => match rpc_client.calendar_events_delete(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Deleted calendar event".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete event failed: {err}")));
            }
        },
        DaemonCommand::UpdateEmailTriage {
            uid,
            action,
            uid_validity,
        } => {
            let resolved_uv = match uid_validity {
                Some(uv) => Some(uv),
                None => rpc_client
                    .email_inbox_list()
                    .await
                    .ok()
                    .and_then(|r| r.uid_validity),
            };
            match resolved_uv {
                Some(uv) => match rpc_client.email_inbox_update(uid, &action, uv).await {
                    Ok(_) => {
                        let _ =
                            update_tx.send(DaemonUpdate::Notice(format!("Email marked: {action}")));
                        poll_extended(rpc_client, harness_tracker, update_tx).await;
                    }
                    Err(err) => {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Email update failed: {err}")));
                    }
                },
                None => {
                    let _ = update_tx.send(DaemonUpdate::Notice(
                        "Email update unavailable: mailbox uidValidity missing".into(),
                    ));
                }
            }
        }
        DaemonCommand::SendEmail { to, subject, text } => {
            match rpc_client.email_send(&to, &subject, &text).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Sent email to {to}")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Send email failed: {err}")));
                }
            }
        }
        DaemonCommand::ProposeOccasion { title, date } => {
            match rpc_client.occasions_confirm(&title, &date).await {
                Ok(val) => {
                    if val.get("ok").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Occasion could not be saved");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Added occasion \"{title}\"")));
                    }
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Add occasion failed: {err}")));
                }
            }
        }
        DaemonCommand::RemoveOccasion { id, line } => {
            match rpc_client.occasions_remove(&id, &line).await {
                Ok(val) => {
                    if val.get("ok").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Occasion could not be removed");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::Notice("Removed occasion".into()));
                    }
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx
                        .send(DaemonUpdate::Notice(format!("Remove occasion failed: {err}")));
                }
            }
        }
        DaemonCommand::SetCheckinEnabled(enabled) => {
            match rpc_client
                .checkin_config_set(json!({ "enabled": enabled }))
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Proactive check-ins {}",
                        if enabled { "enabled" } else { "paused" }
                    )));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Check-in update failed: {err}")));
                }
            }
        }
        DaemonCommand::UpsertMcpServer { name, command } => {
            match rpc_client.mcp_servers_upsert(&name, &command).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Saved MCP server {name}")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("MCP server save failed: {err}")));
                }
            }
        }
        DaemonCommand::RemoveMcpServer(name) => match rpc_client.mcp_servers_remove(&name).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Removed MCP server {name}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Remove MCP failed: {err}")));
            }
        },
        DaemonCommand::SetMcpTrust { name, trust } => {
            match rpc_client.mcp_servers_trust_set(&name, &trust).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Set {name} trust to {trust}"
                    )));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Trust update failed: {err}")));
                }
            }
        }
        DaemonCommand::DiscardWorktree { path, project } => {
            let proj = project.as_deref().or(tracked_project.as_deref());
            match rpc_client.worktrees_discard(&path, proj).await {
                Ok(val) => {
                    if val.get("ok").and_then(Value::as_bool) == Some(false) {
                        let detail = val
                            .get("detail")
                            .and_then(Value::as_str)
                            .unwrap_or("Worktree could not be discarded");
                        let _ = update_tx.send(DaemonUpdate::Notice(detail.to_string()));
                    } else {
                        let _ = update_tx
                            .send(DaemonUpdate::Notice(format!("Discarded worktree {path}")));
                    }
                    if let Some(p) = proj {
                        refresh_local_git(p, update_tx).await;
                    }
                }
                Err(err) => {
                    let _ = update_tx
                        .send(DaemonUpdate::Notice(format!("Discard worktree failed: {err}")));
                }
            }
        }
        DaemonCommand::CreatePairingToken(label) => {
            match rpc_client.pairing_tokens_create(&label).await {
                Ok(val) => {
                    let tok = val
                        .pointer("/token/token")
                        .or_else(|| val.get("token"))
                        .and_then(Value::as_str)
                        .unwrap_or("created");
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Created pairing token ({label}): {tok}"
                    )));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Create token failed: {err}")));
                }
            }
        }
        DaemonCommand::DeletePairingToken(id) => match rpc_client.pairing_tokens_delete(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Deleted pairing token".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete token failed: {err}")));
            }
        },
        DaemonCommand::RevokeRelayCode(code) => match rpc_client.relay_codes_revoke(&code).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Revoked relay code".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Revoke relay code failed: {err}")));
            }
        },
        DaemonCommand::DeletePermissionRule(id) => {
            match rpc_client.permissions_rules_delete(&id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Revoked permission rule".into()));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Revoke rule failed: {err}")));
                }
            }
        }
        DaemonCommand::SetCredential { key, value } => {
            match rpc_client.credentials_set(&key, &value).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Saved credential {key}")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Save credential failed: {err}")));
                }
            }
        }
        DaemonCommand::DeleteCredential(key) => match rpc_client.credentials_delete(&key).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Deleted credential {key}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete credential failed: {err}")));
            }
        },
        DaemonCommand::SetProviderApiKey { provider, api_key } => {
            match rpc_client.providers_api_key_set(&provider, &api_key).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Saved API key for {provider}"
                    )));
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Save API key failed: {err}")));
                }
            }
        }
        DaemonCommand::SetOwnerProfile { key, value } => {
            match rpc_client.profile_set(&key, &value).await {
                Ok(val) => {
                    if val.get("ok").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Profile update refused");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::Notice("Updated owner profile".into()));
                    }
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Profile update failed: {err}")));
                }
            }
        }
        DaemonCommand::CreatePrincipal(name) => match rpc_client.principals_create(&name).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Added principal {name}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Add principal failed: {err}")));
            }
        },
        DaemonCommand::DeletePrincipal(id) => match rpc_client.principals_delete(&id).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice("Removed principal".into()));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Remove principal failed: {err}")));
            }
        },
        DaemonCommand::AutomationJobAction { id, action } => {
            match rpc_client.automation_jobs_action(&id, &action).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Job {action} succeeded")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Job {action} failed: {err}")));
                }
            }
        }
        DaemonCommand::AutomationScheduleAction { id, action } => {
            match rpc_client.automation_schedules_action(&id, &action).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Schedule {action} succeeded")));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Schedule {action} failed: {err}")));
                }
            }
        }
        DaemonCommand::CheckDaemonUpdate => match rpc_client.update_check().await {
            Ok(val) => {
                let pending = val.get("pendingVersion").and_then(Value::as_str);
                let check = val.get("check").and_then(Value::as_str);
                let off_reason = val.get("offReason").and_then(Value::as_str);
                let last_fail = val.get("lastCheckFailure").and_then(Value::as_str);
                let summary = if let Some(ver) = pending {
                    format!("update available ({ver})")
                } else if let Some(fail) = last_fail {
                    format!("failed ({fail})")
                } else if check == Some("loop-off") {
                    match off_reason {
                        Some(r) => format!("disabled ({r})"),
                        None => "update loop disabled".to_string(),
                    }
                } else if let Some(st) = check {
                    if st == "ran" {
                        "up to date".to_string()
                    } else {
                        st.to_string()
                    }
                } else {
                    "up to date".to_string()
                };
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Update check: {summary}")));
                poll_extended(rpc_client, harness_tracker, update_tx).await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Update check failed: {err}")));
            }
        },
        DaemonCommand::RestartDaemonService => match rpc_client.services_restart().await {
            Ok(val) => {
                if let Some(err_msg) = val
                    .get("actionError")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Daemon restart unavailable: {err_msg}"
                    )));
                } else {
                    let _ = update_tx
                        .send(DaemonUpdate::Notice("Daemon restart requested…".into()));
                }
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Restart failed: {err}")));
            }
        },
        DaemonCommand::ResetConfigKey(key) => match rpc_client.config_reset(&key).await {
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Reset {key} to default")));
                poll_core(
                    rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    update_tx,
                )
                .await;
            }
            Err(err) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Config reset failed: {err}")));
            }
        },
        DaemonCommand::SteerFleetNode { id, text } => {
            match rpc_client.fleet_steer(&id, &text).await {
                Ok(val) => {
                    if val.get("queued").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("Node rejected steer");
                        let _ = update_tx.send(DaemonUpdate::Notice(format!(
                            "Steer rejected: {reason}"
                        )));
                    } else {
                        let _ =
                            update_tx.send(DaemonUpdate::Notice(format!("Steer queued for {id}")));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Steer failed: {err}")));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::InterruptFleetNode(id) => {
            match rpc_client.fleet_interrupt(&id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Interrupt sent to {id}")));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Interrupt failed: {err}")));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::StopFleetNode(id) => {
            match rpc_client.fleet_stop(&id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Stop requested for {id}")));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Stop failed: {err}")));
                }
            }
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::CleanFleet => {
            let _ = rpc_client.fleet_clean().await;
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::ReloadMcpServers => {
            match rpc_client.mcp_servers_reload().await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Reloaded MCP servers".into()));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("MCP reload failed: {err}")));
                }
            }
            poll_extended(rpc_client, harness_tracker, update_tx).await;
        }
        DaemonCommand::RepinMcpServer(server) => {
            match rpc_client.mcp_repin_server(&server).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Approved & repinned tools for MCP server {server}"
                    )));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("MCP repin failed: {err}")));
                }
            }
            poll_extended(rpc_client, harness_tracker, update_tx).await;
        }
        DaemonCommand::SearchCapabilities(query) => {
            let res = if query.trim().is_empty() {
                rpc_client.capabilities_list().await
            } else {
                rpc_client.capabilities_find(query.trim()).await
            };
            if let Ok(caps) = res {
                let _ = update_tx.send(DaemonUpdate::CapabilitiesUpdated(caps.capabilities));
            }
        }
        DaemonCommand::SearchMemory(query) => {
            let res = if query.trim().is_empty() {
                rpc_client.memory_list().await
            } else {
                rpc_client.memory_search(query.trim()).await
            };
            if let Ok(m) = res {
                let _ = update_tx.send(DaemonUpdate::MemoryUpdated(m.records));
            }
        }
        DaemonCommand::AddMemory {
            cls,
            summary,
            detail,
        } => {
            match rpc_client
                .memory_add(&cls, &summary, detail.as_deref())
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Added memory record".into()));
                    if let Ok(m) = rpc_client.memory_list().await {
                        let _ = update_tx.send(DaemonUpdate::MemoryUpdated(m.records));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Add memory failed: {err}")));
                }
            }
        }
        DaemonCommand::DeleteMemory(id) => {
            match rpc_client.memory_delete(&id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Deleted memory record".into()));
                    if let Ok(m) = rpc_client.memory_list().await {
                        let _ = update_tx.send(DaemonUpdate::MemoryUpdated(m.records));
                    }
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Delete memory failed: {err}")));
                }
            }
        }
        DaemonCommand::RunCheckInNow => {
            match rpc_client.checkin_run().await {
                Ok(val) => {
                    let outcome = val
                        .get("outcome")
                        .and_then(Value::as_str)
                        .unwrap_or("delivered");
                    let err_msg = val
                        .get("error")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty());
                    let summary = val
                        .get("summary")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty());
                    let detail = err_msg.or(summary).unwrap_or("");
                    let notice = match outcome {
                        "error" if !detail.is_empty() => format!("Check-in error: {detail}"),
                        "error" => "Check-in failed".to_string(),
                        "skipped" if !detail.is_empty() => format!("Check-in skipped: {detail}"),
                        "skipped" => "Check-in skipped".to_string(),
                        "quiet" => "Check-in completed (quiet)".to_string(),
                        _ => match err_msg {
                            Some(err) => format!("Check-in delivered with warning: {err}"),
                            None => "Check-in completed".to_string(),
                        },
                    };
                    let _ = update_tx.send(DaemonUpdate::Notice(notice));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Check-in failed: {err}")));
                }
            }
        }
        DaemonCommand::ApprovePairRequest(req_id) => {
            match rpc_client.remote_pair_approve(&req_id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Approved device pairing request".into()));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Pair approve failed: {err}")));
                }
            }
        }
        DaemonCommand::RejectPairRequest(req_id) => {
            match rpc_client.remote_pair_reject(&req_id).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Rejected device pairing request".into()));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Pair reject failed: {err}")));
                }
            }
        }
        DaemonCommand::SetKeepAwake(enabled) => {
            match rpc_client.power_keep_awake_set(enabled).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Keep awake {}",
                        if enabled { "enabled" } else { "disabled" }
                    )));
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Keep awake failed: {err}")));
                }
            }
        }
        DaemonCommand::InspectConfigKey(key) => {
            match rpc_client.config_get(key.trim()).await {
                Ok(val) => {
                    let pretty =
                        serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                    let _ = update_tx.send(DaemonUpdate::ConfigInspected(format!(
                        "{} = {}",
                        key.trim(),
                        pretty
                    )));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::ConfigInspected(format!(
                        "Error reading {}: {err}",
                        key.trim()
                    )));
                }
            }
        }
        DaemonCommand::SetConfigKey { key, raw_json } => {
            let parsed = serde_json::from_str::<Value>(raw_json.trim())
                .unwrap_or_else(|_| Value::String(raw_json.trim().to_string()));
            match rpc_client.config_set(key.trim(), parsed).await {
                Ok(val) => {
                    let pretty =
                        serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                    let _ = update_tx.send(DaemonUpdate::ConfigInspected(format!(
                        "Saved {} = {}",
                        key.trim(),
                        pretty
                    )));
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Updated {}", key.trim())));
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Failed saving {}: {err}",
                        key.trim()
                    )));
                }
            }
        }
        DaemonCommand::RefreshLocalGit(project_path) => {
            *tracked_project = Some(project_path.clone());
            rpc_client.set_project(tracked_project.clone());
            refresh_local_git(&project_path, update_tx).await;
            poll_core(
                rpc_client,
                tracked_project.as_deref(),
                tracked_session.as_deref(),
                update_tx,
            )
            .await;
        }
        DaemonCommand::PreviewRewind {
            session_id,
            scope,
            turn_id,
        } => {
            match rpc_client
                .rewind_plan(&session_id, &scope, turn_id.as_deref())
                .await
            {
                Ok(plan) => {
                    let _ = update_tx.send(DaemonUpdate::RewindPlanned(plan));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Rewind preview failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::ApplyRewind {
            session_id,
            scope,
            confirm_token,
            turn_id,
        } => {
            match rpc_client
                .rewind_apply(&session_id, &scope, &confirm_token, turn_id.as_deref())
                .await
            {
                Ok(res) if res.refused => {
                    let reason = res
                        .refusal
                        .as_ref()
                        .and_then(|v| v.get("reason"))
                        .and_then(Value::as_str)
                        .unwrap_or("Rewind refused by daemon");
                    let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                }
                Ok(res) => {
                    let undo_snapshot_id = res
                        .receipt
                        .as_ref()
                        .and_then(|r| r.pointer("/undo/conversation/undoSnapshotId"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let _ = update_tx.send(DaemonUpdate::RewindApplied { undo_snapshot_id });
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Rewind applied ({scope})"
                    )));
                    let _ = load_session_messages(rpc_client, &session_id, update_tx).await;
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Rewind apply failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::UndoRewind {
            session_id,
            undo_snapshot_id,
        } => {
            match rpc_client.rewind_undo(&session_id, &undo_snapshot_id).await {
                Ok(val) => {
                    if val.get("undone").and_then(Value::as_bool) == Some(false) {
                        let reason = val
                            .pointer("/refusal/reason")
                            .or_else(|| val.pointer("/refusal/code"))
                            .and_then(Value::as_str)
                            .unwrap_or("Rewind undo refused by daemon");
                        let _ = update_tx.send(DaemonUpdate::Notice(reason.to_string()));
                    } else {
                        let _ = update_tx.send(DaemonUpdate::RewindApplied {
                            undo_snapshot_id: None,
                        });
                        let _ = update_tx.send(DaemonUpdate::Notice("Rewind undone".into()));
                        let _ = load_session_messages(rpc_client, &session_id, update_tx).await;
                    }
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Undo rewind failed: {err}"
                    )));
                }
            }
        }
        DaemonCommand::StartLocalDaemon => {
            let spawned = std::process::Command::new("goodvibes-daemon")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
            match spawned {
                Ok(mut child) => {
                    let _ = std::thread::Builder::new()
                        .name("gv-daemon-reaper".into())
                        .spawn(move || {
                            let _ = child.wait();
                        });
                    let _ = update_tx.send(DaemonUpdate::Notice(
                        "Starting local goodvibes-daemon…".to_string(),
                    ));
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                    poll_core(
                        rpc_client,
                        tracked_project.as_deref(),
                        tracked_session.as_deref(),
                        update_tx,
                    )
                    .await;
                    poll_extended(rpc_client, harness_tracker, update_tx).await;
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not start goodvibes-daemon: {err}"
                    )));
                }
            }
        }
    }
}

fn summarize_title(content: &str) -> String {
    let trimmed = content.trim();
    let short: String = trimmed.chars().take(48).collect();
    if short.is_empty() {
        "New chat".to_string()
    } else {
        short
    }
}

fn handle_sse_frame(
    event_name: &str,
    data: &str,
    tx: &mpsc::UnboundedSender<DaemonUpdate>,
    refresh_tx: &mpsc::UnboundedSender<bool>,
) {
    let Ok(val) = serde_json::from_str::<Value>(data) else {
        if matches!(
            event_name,
            "fleet" | "gate" | "approval-update" | "agents" | "contracts" | "session" | "gap"
        ) {
            let _ = refresh_tx.send(event_name == "gap");
        }
        return;
    };
    let payload = val.get("payload").unwrap_or(&val);
    let event_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or(event_name);
    let session_id = val
        .get("sessionId")
        .or_else(|| payload.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::to_string);

    match event_type {
        "STREAM_DELTA" => {
            if let Some(acc) = payload.get("accumulated").and_then(Value::as_str) {
                let _ = tx.send(DaemonUpdate::StreamReset {
                    session_id,
                    accumulated: Some(acc.to_string()),
                });
            } else if let Some(delta) = payload
                .get("content")
                .or_else(|| payload.get("delta"))
                .and_then(Value::as_str)
            {
                let _ = tx.send(DaemonUpdate::StreamDelta {
                    session_id,
                    delta: delta.to_string(),
                });
            }
        }
        "DRAFT_WITHDRAWN" => {
            let _ = tx.send(DaemonUpdate::StreamReset {
                session_id,
                accumulated: None,
            });
        }
        "TOOL_STARTED" | "TOOL_CALL_STARTED" | "TOOL_EXECUTING" | "tool.started" => {
            let call_id = payload
                .get("callId")
                .or_else(|| payload.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_name = payload
                .get("tool")
                .or_else(|| payload.get("toolName"))
                .or_else(|| payload.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let detail = payload
                .get("summary")
                .or_else(|| payload.get("command"))
                .or_else(|| payload.get("path"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let _ = tx.send(DaemonUpdate::ToolActivity {
                session_id,
                activity: LiveToolActivity {
                    call_id,
                    tool_name,
                    status: "running".into(),
                    detail,
                },
            });
        }
        "TOOL_SUCCEEDED" | "TOOL_COMPLETED" | "TOOL_CALL_COMPLETED" | "TOOL_RESULT"
        | "tool.completed" => {
            let call_id = payload
                .get("callId")
                .or_else(|| payload.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_name = payload
                .get("tool")
                .or_else(|| payload.get("toolName"))
                .or_else(|| payload.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(true);
            let detail = payload
                .get("result")
                .and_then(|r| r.get("preview").and_then(Value::as_str))
                .or_else(|| payload.get("summary").and_then(Value::as_str))
                .or_else(|| payload.get("error").and_then(Value::as_str))
                .map(str::to_string);
            let _ = tx.send(DaemonUpdate::ToolActivity {
                session_id,
                activity: LiveToolActivity {
                    call_id,
                    tool_name,
                    status: if ok { "done".into() } else { "error".into() },
                    detail,
                },
            });
        }
        "TOOL_FAILED" | "TOOL_CANCELLED" => {
            let call_id = payload
                .get("callId")
                .or_else(|| payload.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_name = payload
                .get("tool")
                .or_else(|| payload.get("toolName"))
                .or_else(|| payload.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let detail = payload
                .get("error")
                .or_else(|| payload.get("reason"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let _ = tx.send(DaemonUpdate::ToolActivity {
                session_id,
                activity: LiveToolActivity {
                    call_id,
                    tool_name,
                    status: "error".into(),
                    detail,
                },
            });
        }
        "TURN_COMPLETED" | "TURN_CANCEL" => {
            let _ = tx.send(DaemonUpdate::TurnFinished {
                session_id,
                error: None,
            });
            let _ = refresh_tx.send(true);
        }
        "TURN_ERROR" | "PREFLIGHT_FAIL" => {
            let err = payload
                .get("error")
                .or_else(|| payload.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("Turn failed")
                .to_string();
            let _ = tx.send(DaemonUpdate::TurnFinished {
                session_id,
                error: Some(err),
            });
            let _ = refresh_tx.send(false);
        }
        _ => {
            if matches!(
                event_name,
                "fleet" | "gate" | "approval-update" | "agents" | "contracts" | "session" | "gap"
            ) {
                let _ = refresh_tx.send(event_name == "gap");
            }
        }
    }
}

async fn load_session_messages(
    client: &DaemonClient,
    session_id: &str,
    tx: &mpsc::UnboundedSender<DaemonUpdate>,
) -> Result<(), String> {
    let resp = client
        .chat_messages_list(session_id)
        .await
        .map_err(|e| e.to_string())?;
    let messages = resp
        .messages
        .into_iter()
        .filter_map(|m| {
            let role = match m.role.as_str() {
                "user" => ChatRole::User,
                "assistant" => ChatRole::Assistant,
                "system" => ChatRole::System,
                _ => return None,
            };
            let text = extract_message_content_text(&m.content);
            if text.trim().is_empty() {
                return None;
            }
            Some(ChatMessage {
                id: m.id,
                role,
                content: text,
                harness: None,
                tool_summary: None,
            })
        })
        .collect();
    let harnesses = client.harnesses_list(Some(session_id)).await.ok();
    if let Ok(queued) = client.chat_queued_messages_list(session_id).await {
        let _ = tx.send(DaemonUpdate::QueuedMessagesLoaded(queued.items));
    }
    if let Ok(ctx_val) = client.sessions_context_usage_get(session_id).await {
        let pct = ctx_val
            .get("contextUsagePct")
            .or_else(|| ctx_val.get("percentUsed"))
            .or_else(|| ctx_val.get("usagePercent"))
            .and_then(Value::as_f64);
        let used = ctx_val
            .get("estimatedContextTokens")
            .or_else(|| ctx_val.get("usedTokens"))
            .and_then(Value::as_u64);
        let max = ctx_val
            .get("contextWindow")
            .or_else(|| ctx_val.get("maxTokens"))
            .and_then(Value::as_u64);
        let label = match (used, max) {
            (Some(u), Some(m)) if m > 0 => Some(format!("{}k / {}k", u / 1000, m / 1000)),
            _ => pct.map(|p| format!("{p:.0}% ctx")),
        };
        let _ = tx.send(DaemonUpdate::ContextUsageUpdated { pct, label });
    }
    let _ = tx.send(DaemonUpdate::SessionLoaded {
        session_id: session_id.to_string(),
        messages,
        harness: harnesses.map(|h| h.active_harness),
    });
    Ok(())
}

async fn refresh_local_git(project_path: &str, tx: &mpsc::UnboundedSender<DaemonUpdate>) {
    let dir = PathBuf::from(project_path);
    let result = tokio::task::spawn_blocking(move || {
        let diffs = load_local_git_diff(&dir).unwrap_or_default();
        let worktrees = load_local_git_worktrees(&dir).unwrap_or_default();
        (diffs, worktrees)
    })
    .await;
    if let Ok((diff_files, worktrees)) = result {
        let _ = tx.send(DaemonUpdate::LocalGitUpdated {
            diff_files,
            worktrees,
        });
    }
}

fn extract_config_string(val: Option<Value>) -> Option<String> {
    let v = val?;
    v.get("value")
        .and_then(Value::as_str)
        .or_else(|| v.as_str())
        .map(str::to_string)
}

async fn poll_core(
    client: &DaemonClient,
    active_project: Option<&str>,
    active_session: Option<&str>,
    tx: &mpsc::UnboundedSender<DaemonUpdate>,
) {
    match client.status().await {
        Ok(status) => {
            let (
                harnesses_res,
                fleet_res,
                work_res,
                approvals_res,
                projects_res,
                sessions_res,
                models_res,
                current_model_res,
                config_all_res,
                checkpoints_res,
                ci_watches_res,
            ) = tokio::join!(
                client.harnesses_list(active_session),
                client.fleet_snapshot(),
                client.work_list(),
                client.approvals_list(),
                client.workspaces_projects_list(),
                client.chat_sessions_list(),
                client.models_list(),
                client.models_current_get(),
                client.config_get_all(),
                client.checkpoints_list(active_session),
                client.ci_watches_list(),
            );

            let current_model_ok = current_model_res.ok();
            let current_model = current_model_ok.as_ref().and_then(|c| c.resolved_key());
            let current_model_route = current_model_ok
                .as_ref()
                .and_then(|c| c.configured_via.clone());
            let current_model_effort = current_model_ok
                .as_ref()
                .and_then(|c| c.reasoning_effort.clone());
            let cfg_root = config_all_res.ok();
            let permission_mode = cfg_root
                .as_ref()
                .map(|r| lookup_config_path(r, "permissions.mode"))
                .and_then(|v| extract_config_string(Some(v)));
            // Distinguish RPC failure (`None`) from empty/absent key (`Some(BTreeMap::new())`)
            // so failed updates or cleared maps always reconcile UI state cleanly.
            let provider_harnesses = cfg_root
                .as_ref()
                .map(|r| parse_provider_harnesses_value(&lookup_config_path(r, "provider.harnesses")));
            let default_harness = cfg_root.as_ref().map(|r| {
                extract_config_string(Some(lookup_config_path(r, "provider.harness")))
                    .as_deref()
                    .and_then(HarnessSelectionId::from_str_id)
                    .filter(|h| !h.is_paused())
                    .unwrap_or(HarnessSelectionId::Native)
            });

            let active_approvals = approvals_res.ok().map(|a| {
                a.approvals
                    .into_iter()
                    .filter(|item| matches!(item.status.as_deref(), None | Some("pending" | "claimed")))
                    .collect()
            });

            let project_for_git = active_project
                .map(str::to_string)
                .or_else(|| {
                    projects_res
                        .as_ref()
                        .ok()
                        .and_then(|p| p.projects.first().map(|proj| proj.path.clone()))
                })
                .or_else(|| {
                    std::env::current_dir()
                        .ok()
                        .map(|p| p.to_string_lossy().to_string())
                });

            let _ = tx.send(DaemonUpdate::CoreSnapshot(Box::new(CoreSnapshotData {
                status,
                harnesses: harnesses_res.as_ref().ok().map(|h| h.harnesses.clone()),
                active_harness: harnesses_res.as_ref().ok().map(|h| h.active_harness),
                active_harness_session_id: harnesses_res
                    .as_ref()
                    .ok()
                    .and_then(|h| h.session_id.clone()),
                default_harness,
                fleet: fleet_res.ok().map(|f| f.nodes),
                work_items: work_res.ok().map(|w| w.works),
                approvals: active_approvals,
                projects: projects_res.ok().map(|p| p.projects),
                sessions: sessions_res.ok().map(|s| s.sessions),
                models: models_res.ok().map(ModelsListResponse::all_models),
                current_model,
                current_model_route,
                current_model_effort,
                permission_mode,
                provider_harnesses,
                checkpoints: checkpoints_res.ok().map(|c| c.checkpoints),
                ci_watches: ci_watches_res.ok().map(|c| c.watches),
            })));

            if let Some(dir) = project_for_git {
                refresh_local_git(&dir, tx).await;
            }
        }
        Err(err) => {
            let _ = tx.send(DaemonUpdate::Unreachable(err.to_string()));
            if let Some(dir) = active_project {
                refresh_local_git(dir, tx).await;
            }
        }
    }
}

async fn poll_extended(
    client: &DaemonClient,
    harness_tracker: &mut HarnessPollTracker,
    tx: &mpsc::UnboundedSender<DaemonUpdate>,
) {
    let (
        mcp_servers_res,
        mcp_tools_res,
        mcp_drifted_res,
        caps_res,
        memory_res,
        know_status_res,
        know_nodes_res,
        review_res,
        calendar_res,
        email_res,
        occasions_res,
        checkin_res,
        peers_res,
        pair_reqs_res,
        sec_res,
        accounts_res,
        principals_res,
        routes_res,
        auto_jobs_res,
        power_res,
        voice_res,
        metrics_res,
    ) = tokio::join!(
        client.mcp_servers_list(),
        client.mcp_tools_list(),
        client.mcp_drifted_list(),
        client.capabilities_list(),
        client.memory_list(),
        client.knowledge_status(),
        client.knowledge_nodes_list(),
        client.review_snapshot(),
        client.calendar_events_list(),
        client.email_inbox_list(),
        client.occasions_list(),
        client.checkin_receipts_list(),
        client.remote_peers_list(),
        client.remote_pair_requests_list(),
        client.security_settings(),
        client.accounts_snapshot(),
        client.principals_list(),
        client.routes_snapshot(),
        client.automation_jobs_list(),
        client.power_status_get(),
        client.voice_status(),
        client.runtime_metrics_get(),
    );
    let (claude_auth_res, muse_auth_res) = tokio::join!(
        client.harnesses_auth_status(HarnessSelectionId::ClaudeCode, None),
        client.harnesses_auth_status(HarnessSelectionId::Muse, None),
    );
    if let Ok(claude_auth) = claude_auth_res {
        harness_tracker.record_auth_status(client, claude_auth, tx);
    }
    if let Ok(muse_auth) = muse_auth_res {
        harness_tracker.record_auth_status(client, muse_auth, tx);
    }

    let (
        tasks_res,
        contracts_res,
        inbox_res,
        work_plan_res,
        mem_review_res,
        mem_snaps_res,
        consol_res,
        know_cands_res,
        checkin_cfg_res,
        pair_toks_res,
        relay_res,
    ) = tokio::join!(
        client.tasks_list(),
        client.contracts_summaries(),
        client.inbox_list(),
        client.work_plan_snapshot(),
        client.memory_review_queue(),
        client.memory_snapshots_list(),
        client.memory_consolidation_receipts(),
        client.knowledge_candidates_list(),
        client.checkin_config_get(),
        client.pairing_tokens_list(),
        client.relay_codes_list(),
    );
    let (
        perm_rules_res,
        creds_res,
        profile_res,
        vec_stats_res,
        schedules_res,
        update_res,
        ts_res,
        cf_res,
        cards_res,
        cost_res,
        mcp_cfg_res,
    ) = tokio::join!(
        client.permissions_rules_list(),
        client.credentials_get(),
        client.profile_read(),
        client.memory_vector_stats(),
        client.automation_schedules_list(),
        client.update_status(),
        client.tailscale_get(),
        client.cloudflare_status(),
        client.payments_cards_list(),
        client.cost_attribution_get(),
        client.mcp_config_get(),
    );

    let extract_arr = |res: Result<Value, _>, keys: &[&str]| -> Option<Vec<Value>> {
        let v = res.ok()?;
        for k in keys {
            if let Some(arr) = v.get(*k).and_then(Value::as_array) {
                return Some(arr.clone());
            }
        }
        v.as_array().cloned()
    };

    let (blocked_mcp_tools, mcp_server_trust) = match mcp_cfg_res.ok() {
        Some(cfg) => {
            let mut blocked = std::collections::HashSet::new();
            let mut trust_map = std::collections::HashMap::new();
            if let Some(srvs) = cfg.get("servers").and_then(Value::as_array) {
                for srv in srvs {
                    if let Some(name) = srv.get("name").and_then(Value::as_str) {
                        if let Some(tm) = srv.get("trustMode").and_then(Value::as_str) {
                            trust_map.insert(name.to_string(), tm.to_string());
                        }
                        if let Some(denied) = srv.get("deniedTools").and_then(Value::as_array) {
                            for dt in denied {
                                if let Some(tn) = dt.as_str() {
                                    blocked.insert(format!("{name}:{tn}"));
                                }
                            }
                        }
                    }
                }
            }
            (Some(blocked), Some(trust_map))
        }
        None => (None, None),
    };

    let email_ok = email_res.ok();
    let email_uid_validity = email_ok.as_ref().and_then(|e| e.uid_validity);
    let email_messages = email_ok.map(|e| e.messages);

    let inbox_questions = extract_arr(inbox_res, &["items", "questions", "inbox"]).map(|items| {
        items
            .into_iter()
            .filter(|item| {
                item.get("kind")
                    .and_then(Value::as_str)
                    .is_none_or(|k| k != "approval")
            })
            .collect()
    });

    let _ = tx.send(DaemonUpdate::ExtendedSnapshot(Box::new(
        ExtendedSnapshotData {
            mcp_servers: mcp_servers_res.ok().map(|m| m.servers),
            mcp_tools: mcp_tools_res.ok().map(|m| m.tools),
            mcp_drifted: mcp_drifted_res.ok().map(|m| m.drifted),
            capabilities: caps_res.ok().map(|c| c.capabilities),
            memory_records: memory_res.ok().map(|m| m.records),
            knowledge_status: know_status_res.ok(),
            knowledge_nodes: know_nodes_res.ok().map(|n| n.into_nodes()),
            review_snapshot: review_res.ok(),
            calendar_events: calendar_res.ok().map(|c| c.events),
            email_messages,
            occasions: occasions_res.ok().map(|o| o.occasions),
            checkin_receipts: checkin_res.ok().map(|r| r.receipts),
            remote_peers: peers_res.ok().map(|p| p.peers),
            remote_pair_requests: pair_reqs_res.ok().map(|p| p.requests),
            security_settings: sec_res.ok().map(|s| s.settings),
            account_providers: accounts_res.ok().map(|a| a.providers),
            principals: principals_res.ok().map(|p| p.principals),
            route_bindings: routes_res.ok().map(|r| r.bindings),
            automation_jobs: auto_jobs_res.ok().map(|j| j.items),
            power_status: power_res.ok(),
            voice_status: voice_res.ok(),
            runtime_metrics: metrics_res.ok(),
            runtime_tasks: extract_arr(tasks_res, &["tasks", "items"]),
            contract_summaries: extract_arr(contracts_res, &["contracts", "summaries", "items"]),
            inbox_questions,
            work_plan_tasks: extract_arr(work_plan_res, &["tasks", "items"]),
            memory_review_queue: mem_review_res.ok().map(|r| r.records),
            memory_snapshots: extract_arr(mem_snaps_res, &["snapshots", "items"]),
            consolidation_receipts: extract_arr(consol_res, &["pendingProposals", "proposals"]),
            knowledge_candidates: extract_arr(know_cands_res, &["candidates", "items"]),
            checkin_config: checkin_cfg_res.ok(),
            pairing_tokens: extract_arr(pair_toks_res, &["tokens", "items"]),
            relay_codes: extract_arr(relay_res, &["codes", "items"]),
            permission_rules: extract_arr(perm_rules_res, &["rules", "items"]),
            credentials_snapshot: creds_res.ok(),
            owner_profile_text: profile_res.ok().map(|v| {
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            }),
            memory_vector_stats: vec_stats_res.ok().map(|v| {
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            }),
            automation_schedules: extract_arr(schedules_res, &["jobs", "schedules", "items"]),
            daemon_update_info: update_res.ok().map(|v| {
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            }),
            tailscale_info: ts_res.ok().map(|v| {
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            }),
            cloudflare_info: cf_res.ok().map(|v| {
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            }),
            payment_cards: extract_arr(cards_res, &["cards", "items"]),
            cost_attribution_summary: cost_res.ok().map(|v| {
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            }),
            email_uid_validity,
            blocked_mcp_tools,
            mcp_server_trust,
        },
    )));
}

fn parse_provider_harnesses_value(
    value: &Value,
) -> std::collections::BTreeMap<String, HarnessSelectionId> {
    let mut map = std::collections::BTreeMap::new();
    if let Some(obj) = value.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str()
                && let Some(hid) = HarnessSelectionId::SELECTABLE
                    .into_iter()
                    .find(|h| h.as_str() == s)
            {
                map.insert(canonicalize_harness_provider_id(k), hid);
            }
        }
    }
    map
}
