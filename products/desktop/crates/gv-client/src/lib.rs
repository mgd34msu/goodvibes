//! Async HTTP/HTTPS & Dual-Lane SSE control-plane client for `goodvibes-daemon`.
//!
//! Speaks the exact same operator RPC & SSE contract as `products/webui`:
//! - `GET /status`
//! - `POST /api/control-plane/methods/{methodId}/invoke` with `{ "body": ... }`
//! - `GET /api/control-plane/events?domains=...` (Server-Sent Events with `Last-Event-ID`)
//! - Required headers: `Authorization`, `x-goodvibes-project`,
//!   `x-goodvibes-explicit-user-request`, and `Idempotency-Key`.

use std::time::Duration;

use futures_util::StreamExt;
use gv_auth::{DiscoveredDaemon, SecretToken};
use gv_protocol::{
    ApprovalsListResponse, CheckpointsListResponse, CompanionChatMessagesListResponse,
    CompanionChatSession, CompanionChatSessionsListResponse, CurrentModelResponse, DaemonStatus,
    FleetSnapshotResponse, HarnessSelectionId, HarnessesListResponse, HarnessesSelectRequest,
    HarnessesSelectResponse, InvokeMethodRequest, McpDriftedToolsResponse, McpServersListResponse,
    MemoryRecordsListResponse, ModelsListResponse, RevertHunkPreviewResponse, RewindApplyResponse,
    RewindPlanResponse, SseFrame, WorkspacesProjectsListResponse,
};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use thiserror::Error;
use url::Url;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum DaemonClientError {
    #[error("daemon unreachable: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("daemon returned HTTP {status} for {method}: {body}")]
    Http {
        method: String,
        status: u16,
        body: String,
    },
    #[error("failed to decode daemon response for {method}: {source}")]
    Decode {
        method: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("invalid daemon url: {0}")]
    InvalidUrl(#[from] url::ParseError),
}

#[derive(Debug, Clone)]
pub struct DaemonClient {
    http: reqwest::Client,
    sse_http: reqwest::Client,
    base_url: Url,
    token: Option<SecretToken>,
    active_project: Option<String>,
}

impl DaemonClient {
    pub fn from_discovered(discovered: &DiscoveredDaemon) -> Result<Self, DaemonClientError> {
        Self::new(discovered.base_url.clone(), discovered.token.clone())
    }

    pub fn new(base_url: Url, token: Option<SecretToken>) -> Result<Self, DaemonClientError> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(25))
            .user_agent("GoodVibes-Desktop-Rust/0.1.0")
            .build()?;
        // Dedicated SSE client with no overall request timeout (long-lived stream).
        let sse_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .user_agent("GoodVibes-Desktop-Rust/0.1.0")
            .build()?;
        Ok(Self {
            http,
            sse_http,
            base_url,
            token,
            active_project: None,
        })
    }

    pub fn base_url(&self) -> &Url {
        &self.base_url
    }

    pub fn with_project(mut self, project: Option<String>) -> Self {
        self.active_project = project;
        self
    }

    pub fn set_project(&mut self, project: Option<String>) {
        self.active_project = project;
    }

    pub fn with_credentials(
        base_url: Url,
        token: Option<SecretToken>,
        project: Option<String>,
    ) -> Result<Self, DaemonClientError> {
        Ok(Self::new(base_url, token)?.with_project(project))
    }

    fn build_headers(&self, explicit_user_request: bool, idempotent: bool) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(token) = &self.token
            && !token.is_empty()
            && let Ok(val) = HeaderValue::from_str(&format!("Bearer {}", token.expose()))
        {
            headers.insert(AUTHORIZATION, val);
        }
        if let Some(project) = &self.active_project {
            let encoded = urlencoding_path(project);
            if let Ok(val) = HeaderValue::from_str(&encoded) {
                headers.insert("x-goodvibes-project", val);
            }
        }
        if explicit_user_request {
            headers.insert(
                "x-goodvibes-explicit-user-request",
                HeaderValue::from_static("true"),
            );
        }
        if idempotent {
            let key = format!("desktop:{}", Uuid::new_v4());
            if let Ok(val) = HeaderValue::from_str(&key) {
                headers.insert("idempotency-key", val);
            }
        }
        headers
    }

    /// Probe daemon liveness via `GET /status`.
    pub async fn status(&self) -> Result<DaemonStatus, DaemonClientError> {
        let url = self.base_url.join("/status")?;
        let resp = self
            .http
            .get(url)
            .headers(self.build_headers(false, false))
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(DaemonClientError::Http {
                method: "GET /status".into(),
                status: status.as_u16(),
                body: text,
            });
        }
        serde_json::from_str::<DaemonStatus>(&text).map_err(|source| DaemonClientError::Decode {
            method: "GET /status".into(),
            source,
        })
    }

    /// Invoke any cataloged operator method via `POST /api/control-plane/methods/{methodId}/invoke`.
    pub async fn invoke<TReq: Serialize, TResp: DeserializeOwned>(
        &self,
        method_id: &str,
        body: &TReq,
        explicit_user_request: bool,
        idempotent: bool,
    ) -> Result<TResp, DaemonClientError> {
        let path = format!("/api/control-plane/methods/{method_id}/invoke");
        let url = self.base_url.join(&path)?;
        let resp = self
            .http
            .post(url)
            .headers(self.build_headers(explicit_user_request, idempotent))
            .json(&InvokeMethodRequest { body })
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(DaemonClientError::Http {
                method: method_id.to_string(),
                status: status.as_u16(),
                body: text,
            });
        }
        let value: Value =
            serde_json::from_str(&text).map_err(|source| DaemonClientError::Decode {
                method: method_id.to_string(),
                source,
            })?;
        let payload = if let Some(data) = value.get("data") {
            data.clone()
        } else {
            value
        };
        serde_json::from_value::<TResp>(payload).map_err(|source| DaemonClientError::Decode {
            method: method_id.to_string(),
            source,
        })
    }

    /// Open a live Server-Sent Events lane on `GET /api/control-plane/events?domains=...`
    /// and deliver parsed `SseFrame` items into `on_frame` until closed or errored.
    pub async fn stream_sse_lane<F>(
        &self,
        domains: &[&str],
        last_event_id: Option<&str>,
        mut on_frame: F,
    ) -> Result<(), DaemonClientError>
    where
        F: FnMut(SseFrame) -> bool,
    {
        let query = format!("/api/control-plane/events?domains={}", domains.join(","));
        let url = self.base_url.join(&query)?;
        let mut headers = self.build_headers(false, false);
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        if let Some(id) = last_event_id
            && let Ok(val) = HeaderValue::from_str(id)
        {
            headers.insert("last-event-id", val);
        }

        let resp = self.sse_http.get(url).headers(headers).send().await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(DaemonClientError::Http {
                method: "GET /api/control-plane/events".into(),
                status: status.as_u16(),
                body,
            });
        }

        let mut parser = SseStreamParser::default();
        let mut bytes_stream = resp.bytes_stream();
        while let Some(chunk) = bytes_stream.next().await {
            let bytes = chunk?;
            for frame in parser.push_bytes(&bytes) {
                if !on_frame(frame) {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    // ── Harnesses ──────────────────────────────────────────────────────────
    pub async fn harnesses_list(
        &self,
        session_id: Option<&str>,
    ) -> Result<HarnessesListResponse, DaemonClientError> {
        let body = match session_id {
            Some(id) => json!({ "sessionId": id }),
            None => json!({}),
        };
        self.invoke("harnesses.list", &body, false, false).await
    }

    pub async fn harnesses_select(
        &self,
        session_id: &str,
        harness: HarnessSelectionId,
    ) -> Result<HarnessesSelectResponse, DaemonClientError> {
        let body = HarnessesSelectRequest {
            session_id: session_id.to_string(),
            harness,
        };
        self.invoke("harnesses.select", &body, true, true).await
    }

    // ── Companion Chat Sessions & Turns ────────────────────────────────────
    pub async fn chat_sessions_list(
        &self,
    ) -> Result<CompanionChatSessionsListResponse, DaemonClientError> {
        self.invoke("companion.chat.sessions.list", &json!({}), false, false)
            .await
    }

    pub async fn chat_sessions_create(
        &self,
        title: Option<&str>,
        project: Option<&str>,
    ) -> Result<CompanionChatSession, DaemonClientError> {
        let mut map = serde_json::Map::new();
        if let Some(t) = title {
            map.insert("title".into(), json!(t));
        }
        if let Some(p) = project {
            map.insert("workingDirectory".into(), json!(p));
        }
        let val: Value = self
            .invoke(
                "companion.chat.sessions.create",
                &Value::Object(map),
                true,
                true,
            )
            .await?;
        let session_val = val.get("session").cloned().unwrap_or(val);
        serde_json::from_value(session_val).map_err(|source| DaemonClientError::Decode {
            method: "companion.chat.sessions.create".into(),
            source,
        })
    }

    pub async fn chat_messages_list(
        &self,
        session_id: &str,
    ) -> Result<CompanionChatMessagesListResponse, DaemonClientError> {
        self.invoke(
            "companion.chat.messages.list",
            &json!({ "sessionId": session_id }),
            false,
            false,
        )
        .await
    }

    pub async fn chat_messages_create(
        &self,
        session_id: &str,
        content: &str,
    ) -> Result<Value, DaemonClientError> {
        self.invoke(
            "companion.chat.messages.create",
            &json!({ "sessionId": session_id, "content": content }),
            true,
            true,
        )
        .await
    }

    pub async fn chat_turns_cancel(&self, session_id: &str) -> Result<Value, DaemonClientError> {
        self.invoke(
            "companion.chat.turns.cancel",
            &json!({ "sessionId": session_id }),
            true,
            true,
        )
        .await
    }

    // ── Models & Config ────────────────────────────────────────────────────
    pub async fn models_list(&self) -> Result<ModelsListResponse, DaemonClientError> {
        self.invoke("models.list", &json!({}), false, false).await
    }

    pub async fn models_current_get(&self) -> Result<CurrentModelResponse, DaemonClientError> {
        self.invoke("models.current.get", &json!({}), false, false)
            .await
    }

    pub async fn models_current_set(&self, registry_key: &str) -> Result<Value, DaemonClientError> {
        self.invoke(
            "models.current.set",
            &json!({ "registryKey": registry_key }),
            true,
            true,
        )
        .await
    }

    pub async fn config_get(&self, key: &str) -> Result<Value, DaemonClientError> {
        self.invoke("config.get", &json!({ "key": key }), false, false)
            .await
    }

    pub async fn config_set(&self, key: &str, value: Value) -> Result<Value, DaemonClientError> {
        self.invoke(
            "config.set",
            &json!({ "key": key, "value": value }),
            true,
            true,
        )
        .await
    }

    pub async fn set_worker_harness(&self, harness: &str) -> Result<Value, DaemonClientError> {
        self.config_set("agents.harness", json!(harness)).await
    }

    // ── Fleet & Work ───────────────────────────────────────────────────────
    pub async fn fleet_snapshot(&self) -> Result<FleetSnapshotResponse, DaemonClientError> {
        self.invoke("fleet.snapshot", &json!({}), false, false)
            .await
    }

    pub async fn fleet_steer(&self, node_id: &str, text: &str) -> Result<Value, DaemonClientError> {
        self.invoke(
            "fleet.steer",
            &json!({ "id": node_id, "text": text }),
            true,
            true,
        )
        .await
    }

    pub async fn fleet_stop(&self, node_id: &str) -> Result<Value, DaemonClientError> {
        self.invoke("fleet.stop", &json!({ "id": node_id }), true, true)
            .await
    }

    pub async fn fleet_clean(&self) -> Result<Value, DaemonClientError> {
        self.invoke("fleet.clean", &json!({}), true, true).await
    }

    // ── Approvals ──────────────────────────────────────────────────────────
    pub async fn approvals_list(&self) -> Result<ApprovalsListResponse, DaemonClientError> {
        self.invoke("approvals.list", &json!({}), false, false)
            .await
    }

    pub async fn approvals_approve(
        &self,
        approval_id: &str,
        expected_revision: u64,
        remember: bool,
    ) -> Result<Value, DaemonClientError> {
        self.invoke(
            "approvals.approve",
            &json!({
                "approvalId": approval_id,
                "expectedRevision": expected_revision,
                "remember": remember,
            }),
            true,
            true,
        )
        .await
    }

    pub async fn approvals_deny(
        &self,
        approval_id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> Result<Value, DaemonClientError> {
        self.invoke(
            "approvals.deny",
            &json!({
                "approvalId": approval_id,
                "expectedRevision": expected_revision,
                "reason": reason.unwrap_or("Denied from GoodVibes Desktop"),
            }),
            true,
            true,
        )
        .await
    }

    // ── Workspaces, MCP & Memory ───────────────────────────────────────────
    pub async fn workspaces_projects_list(
        &self,
    ) -> Result<WorkspacesProjectsListResponse, DaemonClientError> {
        self.invoke("workspaces.projects.list", &json!({}), false, false)
            .await
    }

    pub async fn mcp_servers_list(&self) -> Result<McpServersListResponse, DaemonClientError> {
        self.invoke("mcp.servers.list", &json!({}), false, false)
            .await
    }

    pub async fn mcp_drifted_list(&self) -> Result<McpDriftedToolsResponse, DaemonClientError> {
        self.invoke("mcp.tools.drifted.list", &json!({}), false, false)
            .await
    }

    pub async fn mcp_repin_server(&self, server_name: &str) -> Result<Value, DaemonClientError> {
        self.invoke(
            "mcp.servers.tools.repin",
            &json!({ "serverName": server_name }),
            true,
            true,
        )
        .await
    }

    pub async fn memory_list(&self) -> Result<MemoryRecordsListResponse, DaemonClientError> {
        self.invoke("memory.records.list", &json!({ "limit": 50 }), false, false)
            .await
    }

    // ── Checkpoints, Rewind & Worktrees ────────────────────────────────────
    pub async fn checkpoints_list(
        &self,
        session_id: Option<&str>,
    ) -> Result<CheckpointsListResponse, DaemonClientError> {
        let body = match session_id {
            Some(sid) => json!({ "sessionId": sid, "limit": 20 }),
            None => json!({ "limit": 20 }),
        };
        self.invoke("checkpoints.list", &body, false, false).await
    }

    pub async fn checkpoints_revert_hunk_preview(
        &self,
        path: &str,
        hunk: &str,
        session_id: Option<&str>,
    ) -> Result<RevertHunkPreviewResponse, DaemonClientError> {
        let mut body = json!({ "path": path, "hunk": hunk });
        if let Some(sid) = session_id {
            body["sessionId"] = json!(sid);
        }
        self.invoke("checkpoints.revertHunkPreview", &body, false, false)
            .await
    }

    pub async fn checkpoints_revert_hunk(
        &self,
        path: &str,
        hunk: &str,
        confirm_token: &str,
        session_id: Option<&str>,
    ) -> Result<Value, DaemonClientError> {
        let mut body = json!({
            "path": path,
            "hunk": hunk,
            "confirmToken": confirm_token,
        });
        if let Some(sid) = session_id {
            body["sessionId"] = json!(sid);
        }
        self.invoke("checkpoints.revertHunk", &body, true, true)
            .await
    }

    pub async fn rewind_plan(
        &self,
        session_id: &str,
        scope: &str,
        turn_id: Option<&str>,
    ) -> Result<RewindPlanResponse, DaemonClientError> {
        let mut body = json!({
            "sessionId": session_id,
            "scope": scope,
        });
        if let Some(tid) = turn_id {
            body["turnId"] = json!(tid);
        }
        self.invoke("rewind.plan", &body, false, false).await
    }

    pub async fn rewind_apply(
        &self,
        session_id: &str,
        scope: &str,
        confirm_token: &str,
        turn_id: Option<&str>,
    ) -> Result<RewindApplyResponse, DaemonClientError> {
        let mut body = json!({
            "sessionId": session_id,
            "scope": scope,
            "confirmToken": confirm_token,
        });
        if let Some(tid) = turn_id {
            body["turnId"] = json!(tid);
        }
        self.invoke("rewind.apply", &body, true, true).await
    }

    pub async fn worktrees_snapshot(&self, project: Option<&str>) -> Result<Value, DaemonClientError> {
        let body = match project {
            Some(p) => json!({ "project": p }),
            None => json!({}),
        };
        self.invoke("worktrees.snapshot", &body, false, false).await
    }
}

/// Hard memory cap (2 MiB) per buffered SSE frame / unterminated line to
/// protect the desktop client against runaway or malformed event streams.
const MAX_SSE_BUFFER_BYTES: usize = 2 * 1024 * 1024;

/// Incremental RFC 8895 Server-Sent Events parser with streaming UTF-8
/// reassembly across chunk boundaries and strict bounded memory.
#[derive(Debug, Default)]
pub struct SseStreamParser {
    pending_utf8: Vec<u8>,
    buffer: String,
    event_id: Option<String>,
    event_name: Option<String>,
    data_lines: Vec<String>,
    data_bytes: usize,
    discarding_line: bool,
    discarding_frame: bool,
}

impl SseStreamParser {
    /// Push raw TCP/HTTP bytes without corrupting multi-byte UTF-8 sequences
    /// split across arbitrary chunk boundaries.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        let mut combined;
        let slice: &[u8] = if self.pending_utf8.is_empty() {
            bytes
        } else {
            combined = std::mem::take(&mut self.pending_utf8);
            combined.extend_from_slice(bytes);
            &combined
        };

        let mut offset = 0;
        while offset < slice.len() {
            match std::str::from_utf8(&slice[offset..]) {
                Ok(valid) => {
                    frames.extend(self.push(valid));
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        let valid = std::str::from_utf8(&slice[offset..offset + valid_up_to])
                            .expect("valid_up_to guarantees valid UTF-8");
                        frames.extend(self.push(valid));
                    }
                    offset += valid_up_to;
                    match err.error_len() {
                        Some(invalid_len) => {
                            frames.extend(self.push("\u{FFFD}"));
                            offset += invalid_len;
                        }
                        None => {
                            // Incomplete trailing UTF-8 sequence; retain up to 3 bytes for next chunk.
                            self.pending_utf8.extend_from_slice(&slice[offset..]);
                            break;
                        }
                    }
                }
            }
        }
        frames
    }

    fn reset_oversized_frame(&mut self) {
        self.buffer.clear();
        self.event_id = None;
        self.event_name = None;
        self.data_lines.clear();
        self.data_bytes = 0;
        self.discarding_frame = true;
    }

    fn process_line(&mut self, mut line: String, frames: &mut Vec<SseFrame>) {
        if line.ends_with('\r') {
            line.pop();
        }
        if line.is_empty() {
            if self.discarding_frame {
                self.discarding_frame = false;
                self.event_id = None;
                self.event_name = None;
                self.data_lines.clear();
                self.data_bytes = 0;
                return;
            }
            if !self.data_lines.is_empty() || self.event_name.is_some() {
                frames.push(SseFrame {
                    id: self.event_id.take(),
                    event: self
                        .event_name
                        .take()
                        .unwrap_or_else(|| "message".to_string()),
                    data: self.data_lines.join("\n"),
                });
                self.data_lines.clear();
                self.data_bytes = 0;
            }
            return;
        }
        if self.discarding_frame || line.starts_with(':') {
            return;
        }
        if let Some(rest) = line.strip_prefix("event:") {
            self.event_name = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("id:") {
            self.event_id = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("data:") {
            let value = rest.strip_prefix(' ').unwrap_or(rest);
            self.data_bytes = self.data_bytes.saturating_add(value.len());
            if self.data_bytes > MAX_SSE_BUFFER_BYTES {
                self.reset_oversized_frame();
            } else {
                self.data_lines.push(value.to_string());
            }
        }
    }

    pub fn push(&mut self, mut chunk: &str) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        while !chunk.is_empty() {
            if self.discarding_line {
                if let Some(nl) = chunk.find('\n') {
                    self.discarding_line = false;
                    chunk = &chunk[nl + 1..];
                    continue;
                }
                return frames;
            }

            if let Some(nl) = chunk.find('\n') {
                let seg = &chunk[..nl];
                chunk = &chunk[nl + 1..];
                if self.buffer.len().saturating_add(seg.len()) > MAX_SSE_BUFFER_BYTES {
                    self.reset_oversized_frame();
                    continue;
                }
                let line = if self.buffer.is_empty() {
                    seg.to_string()
                } else {
                    self.buffer.push_str(seg);
                    std::mem::take(&mut self.buffer)
                };
                self.process_line(line, &mut frames);
            } else {
                if self.buffer.len().saturating_add(chunk.len()) > MAX_SSE_BUFFER_BYTES {
                    self.reset_oversized_frame();
                    self.discarding_line = true;
                    return frames;
                }
                self.buffer.push_str(chunk);
                break;
            }
        }
        frames
    }
}

fn urlencoding_path(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_project_header_matching_encode_uri_component() {
        assert_eq!(
            urlencoding_path("/home/buzzkill/Projects/goodvibes-jev"),
            "%2Fhome%2Fbuzzkill%2FProjects%2Fgoodvibes-jev"
        );
    }

    #[test]
    fn sse_parser_reassembles_split_frames_and_multiline_data() {
        let mut parser = SseStreamParser::default();
        assert!(parser.push(": keepalive\n").is_empty());
        assert!(parser.push("id: 42\nevent: turn\ndata: {\"delta\":").is_empty());
        let frames = parser.push("\"hello\"}\ndata: line2\n\n");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].id.as_deref(), Some("42"));
        assert_eq!(frames[0].event, "turn");
        assert_eq!(frames[0].data, "{\"delta\":\"hello\"}\nline2");
    }
}
