//! End-to-end HTTP RPC & Dual-Lane SSE loopback integration tests for `gv-client`.
//!
//! Spins up an in-process Tokio loopback TCP server (no external network, no
//! clock waits) and verifies:
//! 1. Exact control-plane RPC path, bearer auth, project encoding, explicit
//!    user-request header, and idempotency key.
//! 2. Real chunked SSE streaming with `Last-Event-ID` resume and multi-frame
//!    delivery.
//! 3. Oversized SSE frame protection recovers cleanly on the next valid frame.

use std::sync::Arc;

use gv_auth::SecretToken;
use gv_client::{DaemonClient, SseStreamParser};
use gv_protocol::HarnessSelectionId;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use url::Url;

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 1024];
    loop {
        let n = stream.read(&mut tmp).await.expect("read request");
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(hdr_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&buf[..hdr_end]);
            let content_len = headers
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.eq_ignore_ascii_case("content-length") {
                        v.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            if buf.len() >= hdr_end + 4 + content_len {
                break;
            }
        }
    }
    String::from_utf8_lossy(&buf).to_string()
}

#[tokio::test]
async fn rpc_invoke_sends_exact_control_plane_headers_and_body() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(String::new()));
    let captured_srv = Arc::clone(&captured);

    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        let req = read_http_request(&mut socket).await;
        *captured_srv.lock().await = req;

        let body = r#"{"sessionId":"sess-42","harness":"claude-code","previousHarness":"native","available":true,"binaryPath":"/usr/bin/claude"}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        socket.write_all(resp.as_bytes()).await.expect("write resp");
    });

    let synthetic_token = format!("desktop-loopback-{}", 7781);
    let client = DaemonClient::new(
        Url::parse(&format!("http://{addr}")).unwrap(),
        Some(SecretToken::new(synthetic_token.clone())),
    )
    .expect("build client")
    .with_project(Some("/tmp/demo proj".to_string()));

    let res = client
        .harnesses_select("sess-42", HarnessSelectionId::ClaudeCode)
        .await
        .expect("harnesses.select succeeds");
    server.await.unwrap();

    assert_eq!(res.session_id, "sess-42");
    assert_eq!(res.harness, HarnessSelectionId::ClaudeCode);
    assert_eq!(res.previous_harness, HarnessSelectionId::Native);
    assert!(res.available);

    let raw_req = captured.lock().await.clone();
    assert!(
        raw_req.starts_with("POST /api/control-plane/methods/harnesses.select/invoke HTTP/1.1"),
        "unexpected request line: {raw_req}"
    );
    let lower = raw_req.to_ascii_lowercase();
    assert!(
        raw_req.contains(&format!("Bearer {synthetic_token}")),
        "missing bearer auth header"
    );
    assert!(
        lower.contains("x-goodvibes-project: %2ftmp%2fdemo%20proj"),
        "project header must be percent-encoded: {raw_req}"
    );
    assert!(
        lower.contains("x-goodvibes-explicit-user-request: true"),
        "missing explicit-user-request header"
    );
    assert!(
        lower.contains("idempotency-key: desktop:"),
        "missing desktop idempotency key"
    );
    assert!(
        raw_req.contains(r#""harness":"claude-code""#) && raw_req.contains(r#""sessionId":"sess-42""#),
        "request body must carry wrapped body fields: {raw_req}"
    );
}

#[tokio::test]
async fn sse_lane_streams_chunked_frames_and_forwards_last_event_id() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().unwrap();
    let captured = Arc::new(Mutex::new(String::new()));
    let captured_srv = Arc::clone(&captured);

    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        let req = read_http_request(&mut socket).await;
        *captured_srv.lock().await = req;

        let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        socket.write_all(headers.as_bytes()).await.unwrap();

        let chunk1 = "id: 100\nevent: turn\ndata: {\"type\":\"STREAM_DELTA\",\"delta\":\"hi \"}\n\n";
        let frame1 = format!("{:x}\r\n{}\r\n", chunk1.len(), chunk1);
        socket.write_all(frame1.as_bytes()).await.unwrap();
        socket.flush().await.unwrap();

        let chunk2 = "id: 101\nevent: fleet\ndata: {\"type\":\"FLEET_UPDATED\"}\n\n";
        let frame2 = format!("{:x}\r\n{}\r\n0\r\n\r\n", chunk2.len(), chunk2);
        socket.write_all(frame2.as_bytes()).await.unwrap();
        socket.flush().await.unwrap();
    });

    let synthetic_token = format!("desktop-sse-{}", 9901);
    let client = DaemonClient::new(
        Url::parse(&format!("http://{addr}")).unwrap(),
        Some(SecretToken::new(synthetic_token.clone())),
    )
    .expect("build client");

    let mut received = Vec::new();
    client
        .stream_sse_lane(&["turn", "fleet"], Some("evt-99"), |frame| {
            received.push(frame);
            true
        })
        .await
        .expect("SSE stream completes cleanly");
    server.await.unwrap();

    assert_eq!(received.len(), 2);
    assert_eq!(received[0].id.as_deref(), Some("100"));
    assert_eq!(received[0].event, "turn");
    assert!(received[0].data.contains("STREAM_DELTA"));
    assert_eq!(received[1].id.as_deref(), Some("101"));
    assert_eq!(received[1].event, "fleet");

    let raw_req = captured.lock().await.clone();
    assert!(
        raw_req.starts_with("GET /api/control-plane/events?domains=turn,fleet HTTP/1.1"),
        "unexpected SSE path: {raw_req}"
    );
    let lower = raw_req.to_ascii_lowercase();
    assert!(lower.contains("accept: text/event-stream"));
    assert!(lower.contains("last-event-id: evt-99"));
    assert!(raw_req.contains(&format!("Bearer {synthetic_token}")));
}

#[test]
fn sse_parser_drops_oversized_frame_and_recovers_for_next_frame() {
    let mut parser = SseStreamParser::default();
    let giant = "x".repeat(2 * 1024 * 1024 + 64);
    assert!(parser.push(&format!("event: huge\ndata: {giant}")).is_empty());
    // Trailing line of the SAME oversized frame must also be dropped (not emitted after \n)
    assert!(
        parser
            .push("\ndata: tail-of-oversized-frame\n\n")
            .is_empty()
    );

    let frames = parser.push("id: 2\nevent: turn\ndata: {\"ok\":true}\n\n");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].id.as_deref(), Some("2"));
    assert_eq!(frames[0].event, "turn");
    assert_eq!(frames[0].data, "{\"ok\":true}");
}

#[test]
fn sse_parser_reassembles_split_multibyte_utf8_across_tcp_chunks() {
    let mut parser = SseStreamParser::default();
    let raw = "id: 7\nevent: turn\ndata: hello 🚀 world\n\n".as_bytes();
    // Split right in the middle of the 4-byte 🚀 UTF-8 sequence
    let rocket_pos = raw.windows(4).position(|w| w == "🚀".as_bytes()).unwrap();
    let mut frames = parser.push_bytes(&raw[..rocket_pos + 2]);
    frames.extend(parser.push_bytes(&raw[rocket_pos + 2..]));
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].data, "hello 🚀 world");
}
