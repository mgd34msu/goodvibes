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
    FleetProcessNode, HarnessCatalogEntry, HarnessSelectionId, KnowledgeNodeItem, KnowledgeStatus,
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
}

#[derive(Debug)]
pub enum DaemonUpdate {
    CoreSnapshot(Box<CoreSnapshotData>),
    ExtendedSnapshot(Box<ExtendedSnapshotData>),
    MemoryUpdated(Vec<MemoryRecordItem>),
    CapabilitiesUpdated(Vec<CapabilityItem>),
    ConfigInspected(String),
    ProviderHarnessesUpdated(std::collections::BTreeMap<String, HarnessSelectionId>),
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
        harness: HarnessSelectionId,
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
        harness: HarnessSelectionId,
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
        harness: HarnessSelectionId,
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
    SetDefaultHarness(HarnessSelectionId),
    SetProviderHarness {
        provider: String,
        harness: HarnessSelectionId,
    },
    SelectModel {
        registry_key: String,
        effort: Option<String>,
    },
    RefreshModels,
    RetryLastTurn {
        session_id: String,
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
    },
    DenyItem {
        id: String,
        expected_revision: u64,
    },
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
    },
    ApplyRewind {
        session_id: String,
        scope: String,
        confirm_token: String,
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
                poll_extended(&rpc_client, &update_tx).await;

                let mut ticker = tokio::time::interval(Duration::from_secs(8));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut tick_count: u64 = 0;

                loop {
                    tokio::select! {
                        _ = ticker.tick() => {
                            tick_count = tick_count.wrapping_add(1);
                            poll_core(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                            if tick_count.is_multiple_of(3) {
                                poll_extended(&rpc_client, &update_tx).await;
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
                                &update_tx,
                            ).await;
                        }
                    }
                }
            });
        })
        .expect("failed to spawn daemon runtime thread");
}

async fn handle_command(
    cmd: DaemonCommand,
    rpc_client: &mut DaemonClient,
    tracked_project: &mut Option<String>,
    tracked_session: &mut Option<String>,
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
            poll_extended(rpc_client, update_tx).await;
        }
        DaemonCommand::RefreshExtended => {
            poll_extended(rpc_client, update_tx).await;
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
                    if harness != HarnessSelectionId::Native {
                        let _ = rpc_client.harnesses_select(&session.id, harness).await;
                    }
                    *tracked_session = Some(session.id.clone());
                    let _ = update_tx.send(DaemonUpdate::SessionLoaded {
                        session_id: session.id,
                        messages: Vec::new(),
                        harness: Some(harness),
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
                            if harness != HarnessSelectionId::Native {
                                let _ = rpc_client.harnesses_select(&created.id, harness).await;
                            }
                            *tracked_session = Some(created.id.clone());
                            let _ = update_tx.send(DaemonUpdate::SessionCreated {
                                session_id: created.id.clone(),
                                harness,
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
                match rpc_client.chat_messages_create(&sid, &content).await {
                    Ok(_) => {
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
            if let Some(sid) = session_id {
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
        DaemonCommand::SetDefaultHarness(harness) => {
            match rpc_client
                .config_set("provider.harness", json!(harness.as_str()))
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Default session harness (provider.harness) set to {}",
                        harness.display_name()
                    )));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Could not set provider.harness: {err}"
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
        DaemonCommand::SetProviderHarness { provider, harness } => {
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
                    // so alphabetical ordering in the JSON object can never shadow the new choice.
                    raw_obj.retain(|k, _| canonicalize_harness_provider_id(k) != canonical_target);
                    if harness != HarnessSelectionId::Native {
                        raw_obj.insert(canonical_target.clone(), json!(harness.as_str()));
                    }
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
        DaemonCommand::SelectModel {
            registry_key,
            effort,
        } => {
            match rpc_client
                .models_current_set_with_effort(&registry_key, effort.as_deref())
                .await
            {
                Ok(_) => {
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
        DaemonCommand::RetryLastTurn { session_id } => {
            match rpc_client.chat_messages_retry(&session_id).await {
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
                    poll_extended(rpc_client, update_tx).await;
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
                    poll_extended(rpc_client, update_tx).await;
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
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Occasion acknowledged".into()));
                    poll_extended(rpc_client, update_tx).await;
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
                poll_extended(rpc_client, update_tx).await;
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
                poll_extended(rpc_client, update_tx).await;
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
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Worktree setup triggered for {path}"
                    )));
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
                    poll_extended(rpc_client, update_tx).await;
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
            Ok(_) => {
                let _ = update_tx.send(DaemonUpdate::Notice(format!("Started capability {id}")));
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
        } => {
            match rpc_client
                .approvals_approve(&id, expected_revision, remember)
                .await
            {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!(
                        "Approved ({})",
                        if remember { "remembered" } else { "once" }
                    )));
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
        } => {
            match rpc_client.approvals_deny(&id, expected_revision, None).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Denied approval request".into()));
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
        DaemonCommand::SteerFleetNode { id, text } => {
            match rpc_client.fleet_steer(&id, &text).await {
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Steer queued for {id}")));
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
            poll_extended(rpc_client, update_tx).await;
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
            poll_extended(rpc_client, update_tx).await;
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
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice("Check-in completed".into()));
                    poll_extended(rpc_client, update_tx).await;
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
                    poll_extended(rpc_client, update_tx).await;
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
                    poll_extended(rpc_client, update_tx).await;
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
                    poll_extended(rpc_client, update_tx).await;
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
        DaemonCommand::PreviewRewind { session_id, scope } => {
            match rpc_client.rewind_plan(&session_id, &scope, None).await {
                Ok(plan) => {
                    let _ = update_tx.send(DaemonUpdate::RewindPlanned(plan));
                }
                Err(err) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Rewind preview failed: {err}")));
                }
            }
        }
        DaemonCommand::ApplyRewind {
            session_id,
            scope,
            confirm_token,
        } => {
            match rpc_client
                .rewind_apply(&session_id, &scope, &confirm_token, None)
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
                Ok(_) => {
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Rewind applied ({scope})")));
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
                    let _ = update_tx.send(DaemonUpdate::Notice(format!("Rewind apply failed: {err}")));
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
                    poll_extended(rpc_client, update_tx).await;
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

async fn poll_extended(client: &DaemonClient, tx: &mpsc::UnboundedSender<DaemonUpdate>) {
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
            email_messages: email_res.ok().map(|e| e.messages),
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
                && let Some(hid) = HarnessSelectionId::ALL
                    .into_iter()
                    .find(|h| h.as_str() == s)
            {
                map.insert(canonicalize_harness_provider_id(k), hid);
            }
        }
    }
    map
}
