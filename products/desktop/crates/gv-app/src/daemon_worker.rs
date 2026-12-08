//! Background Tokio daemon runtime: dual-lane SSE streaming + full RPC dispatch
//! + off-thread local git diff/worktree inspection.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gv_client::DaemonClient;
use gv_diff::{DiffFile, LocalWorktreeInfo, load_local_git_diff, load_local_git_worktrees};
use gv_protocol::{
    ChatMessage, ChatRole, CheckpointSummary, CompanionChatSession, DaemonStatus, FleetProcessNode,
    HarnessCatalogEntry, HarnessSelectionId, McpDriftedTool, McpServerEntry, MemoryRecordItem,
    ModelCatalogItem, ModelsListResponse, PendingApproval, RewindPlanResponse, WorkspaceProject,
    extract_message_content_text,
};
use gv_state::SseLaneStatus;
use serde_json::{Value, json};
use tokio::sync::mpsc;

#[derive(Debug)]
pub enum DaemonUpdate {
    Snapshot {
        status: DaemonStatus,
        harnesses: Option<Vec<HarnessCatalogEntry>>,
        active_harness: Option<HarnessSelectionId>,
        fleet: Option<Vec<FleetProcessNode>>,
        approvals: Option<Vec<PendingApproval>>,
        projects: Option<Vec<WorkspaceProject>>,
        sessions: Option<Vec<CompanionChatSession>>,
        models: Option<Vec<ModelCatalogItem>>,
        current_model: Option<String>,
        mcp_servers: Option<Vec<McpServerEntry>>,
        mcp_drifted: Option<Vec<McpDriftedTool>>,
        memory_records: Option<Vec<MemoryRecordItem>>,
        checkpoints: Option<Vec<CheckpointSummary>>,
    },
    RewindPlanned(RewindPlanResponse),
    SessionCreated {
        session_id: String,
        harness: HarnessSelectionId,
    },
    SessionLoaded {
        session_id: String,
        messages: Vec<ChatMessage>,
        harness: Option<HarnessSelectionId>,
    },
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
    RefreshNow {
        active_project: Option<String>,
        active_session_id: Option<String>,
    },
    NewChat {
        project: Option<String>,
        harness: HarnessSelectionId,
    },
    SelectSession {
        session_id: String,
    },
    SendMessage {
        session_id: Option<String>,
        project: Option<String>,
        harness: HarnessSelectionId,
        content: String,
    },
    CancelTurn {
        session_id: String,
    },
    SelectSessionHarness {
        session_id: Option<String>,
        harness: HarnessSelectionId,
    },
    SelectFleetHarness(HarnessSelectionId),
    SelectModel(String),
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
    StopFleetNode(String),
    CleanFleet,
    RepinMcpServer(String),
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
                // Spawn live SSE stream task with exponential backoff & Last-Event-ID resume.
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
                                        "Daemon closed event stream (check operator token / daemon status).".into(),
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

                poll_all(
                    &rpc_client,
                    tracked_project.as_deref(),
                    tracked_session.as_deref(),
                    &update_tx,
                )
                .await;

                let mut ticker = tokio::time::interval(Duration::from_secs(6));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tokio::select! {
                        _ = ticker.tick() => {
                            poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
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
                            poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                        }
                        maybe_cmd = cmd_rx.recv() => {
                            let Some(cmd) = maybe_cmd else { break };
                            match cmd {
                                DaemonCommand::RefreshNow { active_project, active_session_id } => {
                                    if active_project.is_some() {
                                        tracked_project = active_project;
                                        rpc_client.set_project(tracked_project.clone());
                                    }
                                    if active_session_id.is_some() {
                                        tracked_session = active_session_id;
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::NewChat { project, harness } => {
                                    if project.is_some() {
                                        tracked_project = project.clone();
                                        rpc_client.set_project(tracked_project.clone());
                                    }
                                    match rpc_client.chat_sessions_create(Some("Desktop chat"), project.as_deref()).await {
                                        Ok(session) => {
                                            if harness != HarnessSelectionId::Native {
                                                let _ = rpc_client.harnesses_select(&session.id, harness).await;
                                            }
                                            tracked_session = Some(session.id.clone());
                                            let _ = update_tx.send(DaemonUpdate::SessionLoaded {
                                                session_id: session.id,
                                                messages: Vec::new(),
                                                harness: Some(harness),
                                            });
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Started new chat on {}",
                                                harness.display_name()
                                            )));
                                            poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Could not create chat session: {err}"
                                            )));
                                        }
                                    }
                                }
                                DaemonCommand::SelectSession { session_id } => {
                                    match load_session_messages(&rpc_client, &session_id, &update_tx).await {
                                        Ok(()) => {
                                            tracked_session = Some(session_id);
                                            poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Could not load session: {err}"
                                            )));
                                        }
                                    }
                                }
                                DaemonCommand::SendMessage { session_id, project, harness, content } => {
                                    if project.is_some() {
                                        tracked_project = project.clone();
                                        rpc_client.set_project(tracked_project.clone());
                                    }
                                    let active_id = match session_id {
                                        Some(id) => Some(id),
                                        None => {
                                            match rpc_client.chat_sessions_create(Some(&summarize_title(&content)), project.as_deref()).await {
                                                Ok(created) => {
                                                    if harness != HarnessSelectionId::Native {
                                                        let _ = rpc_client.harnesses_select(&created.id, harness).await;
                                                    }
                                                    tracked_session = Some(created.id.clone());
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
                                                // Turn streams live over SSE; refresh session list without
                                                // clobbering the active streaming buffer.
                                                poll_all(&rpc_client, tracked_project.as_deref(), Some(&sid), &update_tx).await;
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
                                DaemonCommand::CancelTurn { session_id } => {
                                    match rpc_client.chat_turns_cancel(&session_id).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::TurnFinished {
                                                session_id: Some(session_id),
                                                error: None,
                                            });
                                            let _ = update_tx.send(DaemonUpdate::Notice("Cancelled active turn.".into()));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Cancel failed: {err}")));
                                        }
                                    }
                                }
                                DaemonCommand::SelectSessionHarness { session_id, harness } => {
                                    let res = if let Some(sid) = session_id {
                                        rpc_client.harnesses_select(&sid, harness).await.map(|_| ())
                                    } else {
                                        rpc_client.config_set("provider.harness", json!(harness.as_str())).await.map(|_| ())
                                    };
                                    match res {
                                        Ok(()) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Session harness switched to {} (mid-thread handoff ready)",
                                                harness.display_name()
                                            )));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Could not switch session harness: {err}"
                                            )));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::SelectFleetHarness(harness) => {
                                    match rpc_client.set_worker_harness(harness.as_str()).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "agents.harness set to {} on daemon",
                                                harness.display_name()
                                            )));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Could not update agents.harness: {err}"
                                            )));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::SelectModel(model) => {
                                    match rpc_client.models_current_set(&model).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Active model set to {model}")));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Could not set model: {err}")));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::SetPermissionMode(mode) => {
                                    match rpc_client.config_set("permissions.mode", json!(mode)).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Permission mode set to {mode}")));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Could not update permission mode: {err}")));
                                        }
                                    }
                                }
                                DaemonCommand::ApproveItem { id, expected_revision, remember } => {
                                    match rpc_client.approvals_approve(&id, expected_revision, remember).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Approved {} ({})",
                                                id,
                                                if remember { "remembered" } else { "once" }
                                            )));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Approve failed: {err}")));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::DenyItem { id, expected_revision } => {
                                    match rpc_client.approvals_deny(&id, expected_revision, None).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Denied {id}")));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Deny failed: {err}")));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::SteerFleetNode { id, text } => {
                                    match rpc_client.fleet_steer(&id, &text).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Steer queued for {id}")));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Steer failed for {id}: {err}")));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::StopFleetNode(id) => {
                                    match rpc_client.fleet_stop(&id).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Stop requested for {id}")));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Stop failed for {id}: {err}")));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::CleanFleet => {
                                    let _ = rpc_client.fleet_clean().await;
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::RepinMcpServer(server) => {
                                    match rpc_client.mcp_repin_server(&server).await {
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("Repinned MCP server tools for {server}")));
                                        }
                                        Err(err) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!("MCP repin failed: {err}")));
                                        }
                                    }
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
                                }
                                DaemonCommand::RefreshLocalGit(project_path) => {
                                    tracked_project = Some(project_path.clone());
                                    rpc_client.set_project(tracked_project.clone());
                                    refresh_local_git(&project_path, &update_tx).await;
                                    poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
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
                                            let _ = update_tx.send(DaemonUpdate::Notice(format!(
                                                "Rewind applied ({scope})"
                                            )));
                                            let _ = load_session_messages(&rpc_client, &session_id, &update_tx).await;
                                            poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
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
                                        Ok(_) => {
                                            let _ = update_tx.send(DaemonUpdate::Notice(
                                                "Starting local goodvibes-daemon…".to_string(),
                                            ));
                                            tokio::time::sleep(Duration::from_millis(1200)).await;
                                            poll_all(&rpc_client, tracked_project.as_deref(), tracked_session.as_deref(), &update_tx).await;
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
                    }
                }
            });
        })
        .expect("failed to spawn daemon runtime thread");
}

fn summarize_title(content: &str) -> String {
    let trimmed = content.trim();
    let short: String = trimmed.chars().take(48).collect();
    if short.is_empty() {
        "Desktop chat".to_string()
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

async fn poll_all(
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
                approvals_res,
                projects_res,
                sessions_res,
                models_res,
                current_model_res,
                mcp_servers_res,
                mcp_drifted_res,
                memory_res,
                checkpoints_res,
            ) = tokio::join!(
                client.harnesses_list(active_session),
                client.fleet_snapshot(),
                client.approvals_list(),
                client.workspaces_projects_list(),
                client.chat_sessions_list(),
                client.models_list(),
                client.models_current_get(),
                client.mcp_servers_list(),
                client.mcp_drifted_list(),
                client.memory_list(),
                client.checkpoints_list(active_session),
            );

            let current_model = current_model_res.ok().and_then(|c| c.resolved_key());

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

            let _ = tx.send(DaemonUpdate::Snapshot {
                status,
                harnesses: harnesses_res.as_ref().ok().map(|h| h.harnesses.clone()),
                active_harness: harnesses_res.as_ref().ok().map(|h| h.active_harness),
                fleet: fleet_res.ok().map(|f| f.nodes),
                approvals: approvals_res.ok().map(|a| a.approvals),
                projects: projects_res.ok().map(|p| p.projects),
                sessions: sessions_res.ok().map(|s| s.sessions),
                models: models_res.ok().map(ModelsListResponse::all_models),
                current_model,
                mcp_servers: mcp_servers_res.ok().map(|m| m.servers),
                mcp_drifted: mcp_drifted_res.ok().map(|m| m.drifted),
                memory_records: memory_res.ok().map(|m| m.records),
                checkpoints: checkpoints_res.ok().map(|c| c.checkpoints),
            });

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
