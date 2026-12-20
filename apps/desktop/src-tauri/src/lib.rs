use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

struct PendingDeepLink(Mutex<Option<String>>);

static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);
static SETUP_COMPLETE: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonDiscovery {
    pub pid: u32,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub ws_url: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub version: String,
    pub platform: String,
    pub state_dir: String,
    pub is_desktop: bool,
}

/// Resolve the isolated GoodVibes v4 state directory (`GOODVIBES_HOME` or `~/.goodvibes/v4`).
pub fn resolve_v4_home() -> PathBuf {
    if let Ok(explicit) = std::env::var("GOODVIBES_HOME") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".goodvibes").join("v4")
}

/// Normalize a host string for comparison (trim whitespace, strip IPv6 brackets, lowercase).
fn normalize_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase()
}

/// Returns true iff `host` is a strict local loopback address.
pub fn is_loopback_host(host: &str) -> bool {
    let normalized = normalize_host(host);
    normalized == "localhost" || normalized == "127.0.0.1" || normalized == "::1"
}

/// Parse an authority string (`host[:port]` or `[ipv6][:port]`) rejecting userinfo (`@`),
/// empty hosts, malformed brackets, or port 0 / non-numeric ports.
fn parse_authority(authority: &str) -> Result<(String, Option<u16>), String> {
    if authority.is_empty() || authority.contains('@') {
        return Err("URL authority is empty or contains disallowed userinfo (@)".to_string());
    }
    let (raw_host, port_opt) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((h, tail)) = after_bracket.split_once(']') else {
            return Err("Malformed IPv6 bracket in URL authority".to_string());
        };
        if tail.is_empty() {
            (h, None)
        } else if let Some(p) = tail.strip_prefix(':') {
            (h, Some(p))
        } else {
            return Err("Unexpected characters after IPv6 bracket in URL authority".to_string());
        }
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        // Reject unbracketed IPv6 literals (more than one colon)
        if h.contains(':') {
            return Err("IPv6 literals must be bracketed".to_string());
        }
        (h, Some(p))
    } else {
        (authority, None)
    };

    if raw_host.is_empty()
        || raw_host.starts_with('.')
        || raw_host.ends_with('.')
        || raw_host.contains("..")
    {
        return Err("URL must include a valid host".to_string());
    }

    let port = match port_opt {
        Some(p_str) => {
            let parsed = p_str
                .parse::<u16>()
                .map_err(|_| "URL contains invalid port".to_string())?;
            if parsed == 0 {
                return Err("URL port must be non-zero".to_string());
            }
            Some(parsed)
        }
        None => None,
    };

    Ok((normalize_host(raw_host), port))
}

/// Parse a strict loopback URL with an explicit non-zero port, returning normalized `(host, port)`.
fn parse_loopback_url_host_port(url: &str, allowed_schemes: &[&str]) -> Option<(String, u16)> {
    if url.is_empty() || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let rest = allowed_schemes
        .iter()
        .find_map(|scheme| url.strip_prefix(scheme))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let (host, port_opt) = parse_authority(authority).ok()?;
    let port = port_opt?;
    if !is_loopback_host(&host) {
        return None;
    }
    Some((host, port))
}

/// Returns true iff `url` uses one of `allowed_schemes` and targets a strict loopback `host:port`
/// with zero userinfo (`@`), control chars, or whitespace.
pub fn is_valid_loopback_url(url: &str, allowed_schemes: &[&str]) -> bool {
    parse_loopback_url_host_port(url, allowed_schemes).is_some()
}

#[cfg(target_os = "linux")]
fn parse_proc_real_uid(status_text: &str) -> Option<u32> {
    status_text.lines().find_map(|line| {
        let rest = line.strip_prefix("Uid:")?;
        rest.split_whitespace().next()?.parse::<u32>().ok()
    })
}

/// Verify that a `daemon.json` PID refers to a live process owned by the current user
/// (and matching a GoodVibes/Bun/Node runtime where inspectable). Prevents stale `daemon.json`
/// files from trusting a different process that later reused the loopback port.
pub fn is_daemon_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        let status_path = format!("/proc/{pid}/status");
        let Ok(status_text) = fs::read_to_string(&status_path) else {
            return false;
        };
        if let Some(state) = status_text.lines().find_map(|line| {
            let rest = line.strip_prefix("State:")?;
            rest.split_whitespace().next()
        }) {
            if state == "Z" || state == "X" {
                return false;
            }
        }
        if let (Ok(self_status), Some(target_uid)) = (
            fs::read_to_string("/proc/self/status"),
            parse_proc_real_uid(&status_text),
        ) {
            if let Some(self_uid) = parse_proc_real_uid(&self_status) {
                if target_uid != self_uid {
                    return false;
                }
            }
        }
        if let Ok(cmdline_bytes) = fs::read(format!("/proc/{pid}/cmdline")) {
            if !cmdline_bytes.is_empty() {
                let cmdline = String::from_utf8_lossy(&cmdline_bytes)
                    .replace('\0', " ")
                    .to_ascii_lowercase();
                let is_self_in_test = cfg!(test) && pid == std::process::id();
                if !is_self_in_test
                    && !cmdline.contains("goodvibes")
                    && !cmdline.contains("bun")
                    && !cmdline.contains("node")
                {
                    return false;
                }
            }
        }
        true
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let self_uid = Command::new("/bin/ps")
            .args(["-p", &std::process::id().to_string(), "-o", "uid="])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u32>().ok());
        let Ok(out) = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "stat=,uid=,command="])
            .output()
        else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return false;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(stat_str) = parts.next() else {
            return false;
        };
        if stat_str.starts_with('Z') {
            return false;
        }
        let Some(uid_str) = parts.next() else {
            return false;
        };
        if let (Some(expected_uid), Ok(actual_uid)) = (self_uid, uid_str.parse::<u32>()) {
            if actual_uid != expected_uid {
                return false;
            }
        }
        let cmdline = parts.collect::<Vec<_>>().join(" ").to_ascii_lowercase();
        let is_self_in_test = cfg!(test) && pid == std::process::id();
        if !is_self_in_test
            && !cmdline.is_empty()
            && !cmdline.contains("goodvibes")
            && !cmdline.contains("bun")
            && !cmdline.contains("node")
        {
            return false;
        }
        true
    }
    #[cfg(windows)]
    {
        if cfg!(test) && pid == std::process::id() {
            return true;
        }
        let Ok(out) = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
        else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
        text.contains(&format!("\"{pid}\""))
            && (text.contains("goodvibes") || text.contains("bun") || text.contains("node"))
    }
}

/// Read daemon discovery metadata from `<data_dir>/daemon.json`, verifying loopback binding,
/// live daemon PID ownership/identity, AND strict cross-field `host:port` consistency between
/// `host`, `port`, `url`, and `ws_url`.
pub fn read_daemon_discovery_from(data_dir: &Path) -> Result<DaemonDiscovery, String> {
    let path = data_dir.join("daemon.json");
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let mut parsed = serde_json::from_str::<DaemonDiscovery>(&raw)
        .map_err(|e| format!("Invalid daemon.json: {e}"))?;
    if parsed.pid == 0 || !is_daemon_pid_alive(parsed.pid) {
        return Err(format!(
            "Refusing stale or foreign daemon.json PID {}",
            parsed.pid
        ));
    }
    if parsed.port == 0 {
        return Err("Refusing port 0 in daemon.json".to_string());
    }
    let normalized_host = normalize_host(&parsed.host);
    let expected_host = match normalized_host.as_str() {
        "0.0.0.0" => "127.0.0.1".to_string(),
        "::" => "::1".to_string(),
        h if is_loopback_host(h) => h.to_string(),
        _ => {
            return Err(format!(
                "Refusing non-loopback daemon discovery host: {}",
                parsed.host
            ));
        }
    };
    let Some((ws_host, ws_port)) = parse_loopback_url_host_port(&parsed.ws_url, &["ws://"]) else {
        return Err("Refusing non-loopback daemon WebSocket URL in daemon.json".to_string());
    };
    let Some((http_host, http_port)) = parse_loopback_url_host_port(&parsed.url, &["http://"]) else {
        return Err("Refusing non-loopback daemon HTTP URL in daemon.json".to_string());
    };
    if ws_host != expected_host || ws_port != parsed.port {
        return Err(format!(
            "Refusing mismatched daemon.json wsUrl ({ws_host}:{ws_port}) vs host:port ({expected_host}:{})",
            parsed.port
        ));
    }
    if http_host != expected_host || http_port != parsed.port {
        return Err(format!(
            "Refusing mismatched daemon.json url ({http_host}:{http_port}) vs host:port ({expected_host}:{})",
            parsed.port
        ));
    }
    validate_daemon_token(&parsed.token)?;
    parsed.host = expected_host;
    Ok(parsed)
}

/// Reject control characters and CR/LF in daemon bearer tokens before HTTP header interpolation.
fn validate_daemon_token(token: &str) -> Result<(), String> {
    if token.chars().any(|c| c.is_control()) {
        return Err("Daemon token contains disallowed control characters or line breaks".to_string());
    }
    Ok(())
}

/// Case-insensitive ASCII prefix strip that never panics on multi-byte UTF-8 char boundaries.
fn strip_ascii_prefix_ignore_case<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    let prefix_bytes = prefix.as_bytes();
    let head = input.as_bytes().get(..prefix_bytes.len())?;
    if head.eq_ignore_ascii_case(prefix_bytes) {
        input.get(prefix_bytes.len()..)
    } else {
        None
    }
}

/// Returns true when a discovered daemon endpoint requires TLS (`https://` or `wss://`).
fn is_tls_discovery(discovery: &DaemonDiscovery) -> bool {
    let url = discovery.url.trim();
    let ws_url = discovery.ws_url.trim();
    strip_ascii_prefix_ignore_case(url, "https://").is_some()
        || strip_ascii_prefix_ignore_case(ws_url, "wss://").is_some()
}

/// Derive the `/health` request path from `discovery.url`, preserving any configured path prefix.
fn extract_health_path(raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Ok("/health".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Daemon URL contains disallowed whitespace or control characters".to_string());
    }
    let rest = strip_ascii_prefix_ignore_case(trimmed, "http://")
        .or_else(|| strip_ascii_prefix_ignore_case(trimmed, "https://"))
        .ok_or_else(|| "Daemon URL must start with http:// or https://".to_string())?;
    let raw_path = match rest.split_once('/') {
        Some((_, path)) => format!("/{path}"),
        None => String::new(),
    };
    let without_qf = raw_path.split(['?', '#']).next().unwrap_or("");
    let trimmed_path = without_qf.trim_end_matches('/');
    let base_path = trimmed_path.strip_suffix("/ws").unwrap_or(trimmed_path);
    if base_path.is_empty() {
        Ok("/health".to_string())
    } else if base_path.ends_with("/health") {
        Ok(base_path.to_string())
    } else {
        Ok(format!("{base_path}/health"))
    }
}

/// Decode an RFC 9112 `Transfer-Encoding: chunked` HTTP/1.1 body from raw bytes.
fn decode_chunked_bytes(mut remaining: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf_pos) = remaining.windows(2).position(|w| w == b"\r\n") else {
            return Err("Malformed chunked HTTP response from daemon /health".to_string());
        };
        let size_line = std::str::from_utf8(&remaining[..crlf_pos])
            .map_err(|_| "Invalid UTF-8 chunk size in daemon /health response".to_string())?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        if size_hex.is_empty() {
            return Err("Empty chunk size in daemon /health response".to_string());
        }
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| "Invalid hex chunk size in daemon /health response".to_string())?;
        remaining = &remaining[crlf_pos + 2..];
        if chunk_len == 0 {
            break;
        }
        let Some(payload) = remaining.get(..chunk_len) else {
            return Err("Truncated chunk payload in daemon /health response".to_string());
        };
        if remaining.get(chunk_len..chunk_len + 2) != Some(b"\r\n") {
            return Err("Missing CRLF after chunk payload in daemon /health response".to_string());
        }
        out.extend_from_slice(payload);
        remaining = &remaining[chunk_len + 2..];
    }
    Ok(out)
}

/// Perform a real loopback plaintext HTTP GET `<base_path>/health` probe against a discovered daemon and parse JSON.
pub fn probe_daemon_health(discovery: &DaemonDiscovery) -> Result<serde_json::Value, String> {
    if is_tls_discovery(discovery) {
        return Err(
            "Refusing plaintext TCP health probe against TLS (https://) daemon override".to_string(),
        );
    }
    if discovery.port == 0 {
        return Err("Cannot TCP-probe remote daemon override without explicit loopback port".to_string());
    }
    if discovery.pid > 0 && !is_daemon_pid_alive(discovery.pid) {
        return Err(format!(
            "Refusing health probe for stale or foreign daemon PID {}",
            discovery.pid
        ));
    }
    validate_daemon_token(&discovery.token)?;
    let health_path = extract_health_path(&discovery.url)?;
    let normalized = normalize_host(&discovery.host);
    if !is_loopback_host(&normalized) {
        return Err(format!("Refusing non-loopback health probe host: {}", discovery.host));
    }
    let addr = if normalized == "::1" {
        SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), discovery.port)
    } else {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), discovery.port)
    };
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500))
        .map_err(|e| format!("Failed connecting to daemon health endpoint: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let host_hdr = if normalized == "::1" {
        format!("[::1]:{}", discovery.port)
    } else {
        format!("{}:{}", normalized, discovery.port)
    };
    // Never transmit the daemon bearer token on the unauthenticated /health liveness probe.
    let req = format!("GET {health_path} HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Failed writing health request: {e}"))?;
    let mut resp_bytes = Vec::new();
    stream
        .take(64 * 1024)
        .read_to_end(&mut resp_bytes)
        .map_err(|e| format!("Failed reading health response: {e}"))?;
    let Some(header_end) = resp_bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("Malformed HTTP response from daemon /health".to_string());
    };
    let head = String::from_utf8_lossy(&resp_bytes[..header_end]);
    let raw_body = &resp_bytes[header_end + 4..];
    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    if !(200..300).contains(&status_code) {
        return Err(format!("Daemon /health returned HTTP {status_code}"));
    }
    let is_chunked = head.lines().skip(1).any(|line| {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        name.trim().eq_ignore_ascii_case("transfer-encoding")
            && value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("chunked"))
    });
    let decoded_body: Vec<u8>;
    let body_bytes = if is_chunked {
        decoded_body = decode_chunked_bytes(raw_body)?;
        decoded_body.as_slice()
    } else {
        raw_body
    };
    let body = std::str::from_utf8(body_bytes)
        .map_err(|e| format!("Daemon /health returned non-UTF8 body: {e}"))?;
    serde_json::from_str::<serde_json::Value>(body.trim())
        .map_err(|e| format!("Daemon /health returned invalid JSON: {e}"))
}

/// Check whether a discovered local daemon is actively serving a healthy `/health` response
/// on loopback. Prevents stale `daemon.json` files (left behind after a crash/reboot, or when
/// another unrelated local service occupies the port) from skipping daemon startup.
pub fn is_daemon_reachable(discovery: &DaemonDiscovery) -> bool {
    if discovery.port == 0 || is_tls_discovery(discovery) {
        // Explicit remote or TLS GOODVIBES_DAEMON_URL override does not use plaintext local TCP probe / autostart
        return true;
    }
    match probe_daemon_health(discovery) {
        Ok(json) => json.get("ok").and_then(|v| v.as_bool()) == Some(true),
        Err(_) => false,
    }
}

/// Resolve daemon discovery checking explicit URL/token override before `<data_dir>/daemon.json`.
/// Rejects plaintext `http://` overrides targeting non-loopback hosts and normalizes paths cleanly
/// without mangling query strings or doubling `/ws`.
pub fn resolve_daemon_discovery_with_env(
    data_dir: &Path,
    url_override: Option<&str>,
    token_override: Option<&str>,
) -> Result<DaemonDiscovery, String> {
    if let Some(raw_url) = url_override {
        let trimmed = raw_url.trim();
        if !trimmed.is_empty() {
            let safe = validate_external_url(trimmed)?;
            if safe.contains('?') || safe.contains('#') {
                return Err(
                    "GOODVIBES_DAEMON_URL must be a base origin/path without query strings or fragments"
                        .to_string(),
                );
            }
            let (is_tls, rest) = if let Some(r) = safe.strip_prefix("https://") {
                (true, r)
            } else if let Some(r) = safe.strip_prefix("http://") {
                (false, r)
            } else {
                return Err("GOODVIBES_DAEMON_URL must start with http:// or https://".to_string());
            };
            let (authority, path_tail) = match rest.split_once('/') {
                Some((auth, path)) => (auth, format!("/{path}")),
                None => (rest, String::new()),
            };
            let (host, port_opt) = parse_authority(authority)?;
            let loopback = is_loopback_host(&host);
            if !is_tls && !loopback {
                return Err(format!(
                    "Refusing plaintext non-loopback GOODVIBES_DAEMON_URL ({host}); use https:// for remote daemons"
                ));
            }
            let base_path = path_tail.trim_end_matches('/');
            let ws_path = if base_path.ends_with("/ws") {
                base_path.to_string()
            } else {
                format!("{base_path}/ws")
            };
            let ws_scheme = if is_tls { "wss" } else { "ws" };
            let http_scheme = if is_tls { "https" } else { "http" };
            let normalized_url = format!("{http_scheme}://{authority}{base_path}");
            let ws_url = format!("{ws_scheme}://{authority}{ws_path}");
            let token = token_override.unwrap_or_default().to_string();
            validate_daemon_token(&token)?;
            let port = if loopback && !is_tls {
                port_opt.unwrap_or(0)
            } else {
                0
            };
            return Ok(DaemonDiscovery {
                pid: 0,
                host,
                port,
                url: normalized_url,
                ws_url,
                token,
            });
        }
    }
    read_daemon_discovery_from(data_dir)
}

/// Resolve daemon discovery checking `GOODVIBES_DAEMON_URL` override before `daemon.json`.
pub fn resolve_daemon_discovery(data_dir: &Path) -> Result<DaemonDiscovery, String> {
    let url_override = std::env::var("GOODVIBES_DAEMON_URL").ok();
    let token_override = std::env::var("GOODVIBES_DAEMON_TOKEN").ok();
    resolve_daemon_discovery_with_env(
        data_dir,
        url_override.as_deref(),
        token_override.as_deref(),
    )
}

/// Strict allowlist validator for opening external URLs from the desktop shell.
/// Permits standard query strings (`&`, `%`, `=`, `?`, `#`) while rejecting non-HTTP(S) schemes,
/// embedded userinfo (`@`), invalid authorities/ports, control characters, whitespace, and shell metacharacters.
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "Only http:// and https:// URLs may be opened externally".to_string())?;
    let host_part = rest.split(['/', '?', '#']).next().unwrap_or("");
    let _ = parse_authority(host_part)?;
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '$' | ';' | '|' | '<' | '>' | '^' | '\\')
    }) {
        return Err("URL contains unsafe characters".to_string());
    }
    Ok(trimmed.to_string())
}

/// Clamp saved window geometry to sane desktop display bounds.
pub fn clamp_window_state(state: WindowState) -> WindowState {
    WindowState {
        width: state.width.clamp(800, 7680),
        height: state.height.clamp(560, 4320),
        x: state.x.map(|v| v.clamp(-4096, 15360)),
        y: state.y.map(|v| v.clamp(-2160, 8640)),
        maximized: state.maximized,
    }
}

pub fn load_window_state_from(data_dir: &Path) -> Option<WindowState> {
    let path = data_dir.join("window-state.json");
    let raw = fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<WindowState>(&raw).ok()?;
    Some(clamp_window_state(parsed))
}

pub fn save_window_state_to(data_dir: &Path, state: WindowState) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed creating state dir: {e}"))?;
    let clamped = clamp_window_state(state);
    let path = data_dir.join("window-state.json");
    let serialized = serde_json::to_string_pretty(&clamped)
        .map_err(|e| format!("Failed serializing window state: {e}"))?;
    fs::write(path, serialized).map_err(|e| format!("Failed writing window state: {e}"))
}

fn spawn_and_reap(mut cmd: Command) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| format!("Spawn failed: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn sanitize_notification_text(raw: &str, max_len: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_len)
        .collect::<String>()
        .trim()
        .to_string()
}

fn discover_daemon_blocking() -> Result<DaemonDiscovery, String> {
    let disc = resolve_daemon_discovery(&resolve_v4_home())?;
    if !is_daemon_reachable(&disc) {
        return Err(format!("Local daemon on {}:{} is not reachable yet", disc.host, disc.port));
    }
    Ok(disc)
}

#[tauri::command]
async fn discover_daemon() -> Result<DaemonDiscovery, String> {
    tauri::async_runtime::spawn_blocking(discover_daemon_blocking)
        .await
        .map_err(|e| format!("Failed to join daemon discovery task: {e}"))?
}

#[tauri::command]
fn get_desktop_info() -> DesktopInfo {
    DesktopInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        state_dir: resolve_v4_home().display().to_string(),
        is_desktop: true,
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let safe = validate_external_url(&url)?;
    #[cfg(target_os = "linux")]
    let cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(&safe);
        c
    };
    #[cfg(target_os = "macos")]
    let cmd = {
        let mut c = Command::new("open");
        c.arg(&safe);
        c
    };
    #[cfg(target_os = "windows")]
    let cmd = {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &safe]);
        c
    };
    spawn_and_reap(cmd).map_err(|e| format!("Failed to open URL: {e}"))
}

#[tauri::command]
fn send_notification(title: String, body: String) -> Result<(), String> {
    let safe_title = sanitize_notification_text(&title, 120);
    let safe_body = sanitize_notification_text(&body, 300);
    if safe_title.is_empty() && safe_body.is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        let mut cmd = Command::new("notify-send");
        cmd.args([
            "--app-name=GoodVibes",
            "--",
            if safe_title.is_empty() {
                "GoodVibes"
            } else {
                &safe_title
            },
            &safe_body,
        ]);
        let _ = spawn_and_reap(cmd);
    }
    #[cfg(target_os = "macos")]
    {
        // Escape AppleScript double quotes and backslashes cleanly
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!(
            "display notification \"{}\" with title \"{}\"",
            esc(&safe_body),
            esc(if safe_title.is_empty() {
                "GoodVibes"
            } else {
                &safe_title
            })
        );
        let mut cmd = Command::new("osascript");
        cmd.args(["-e", &script]);
        let _ = spawn_and_reap(cmd);
    }
    #[cfg(target_os = "windows")]
    {
        let title_val = if safe_title.is_empty() {
            "GoodVibes"
        } else {
            &safe_title
        };
        // Never interpolate untrusted notification text into PowerShell -Command; pass via env vars + XML escape
        let ps = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; \
             $t = [System.Security.SecurityElement]::Escape($env:GV_TOAST_TITLE); \
             $b = [System.Security.SecurityElement]::Escape($env:GV_TOAST_BODY); \
             $xml = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]::new(); \
             $xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$t</text><text id='2'>$b</text></binding></visual></toast>\"); \
             $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
             [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('GoodVibes').Show($toast)";
        let mut cmd = Command::new("powershell");
        cmd.env("GV_TOAST_TITLE", title_val)
            .env("GV_TOAST_BODY", &safe_body)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                ps,
            ]);
        let _ = spawn_and_reap(cmd);
    }
    Ok(())
}

#[tauri::command]
fn load_window_state() -> Option<WindowState> {
    load_window_state_from(&resolve_v4_home())
}

#[tauri::command]
fn save_window_state(state: WindowState) -> Result<(), String> {
    save_window_state_to(&resolve_v4_home(), state)
}

/// Validate an allowlisted internal destination route for opening a secondary GoodVibes window.
pub fn validate_window_route(route: Option<&str>) -> Result<String, String> {
    let raw = route.map(str::trim).unwrap_or("");
    match raw {
        "" | "#/chat" | "/chat" | "index.html" => Ok("index.html#/chat".to_string()),
        "#/work" | "/work" => Ok("index.html#/work".to_string()),
        "#/library" | "/library" => Ok("index.html#/library".to_string()),
        "#/personal" | "/personal" => Ok("index.html#/personal".to_string()),
        "#/places" | "/places" => Ok("index.html#/places".to_string()),
        "#/phone" | "/phone" => Ok("index.html#/phone".to_string()),
        "#/settings" | "/settings" => Ok("index.html#/settings".to_string()),
        _ => {
            if let Some(id) = raw
                .strip_prefix("#/session/")
                .or_else(|| raw.strip_prefix("/session/"))
            {
                if !id.is_empty()
                    && id.len() <= 128
                    && id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                {
                    return Ok(format!("index.html#/session/{id}"));
                }
            }
            Err("Unsupported desktop window route".to_string())
        }
    }
}

/// Strictly map a `goodvibes://` deep-link URL to an allowlisted internal hash route.
pub fn parse_deep_link_route(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("goodvibes://")
        .ok_or_else(|| "Deep link must use goodvibes:// scheme".to_string())?;
    let host_or_path = rest.trim_matches('/');
    match host_or_path {
        "" | "chat" => Ok("index.html#/chat".to_string()),
        "work" => Ok("index.html#/work".to_string()),
        "library" => Ok("index.html#/library".to_string()),
        "personal" => Ok("index.html#/personal".to_string()),
        "places" => Ok("index.html#/places".to_string()),
        "phone" => Ok("index.html#/phone".to_string()),
        "settings" => Ok("index.html#/settings".to_string()),
        _ => {
            if let Some(id) = host_or_path.strip_prefix("session/") {
                if !id.is_empty()
                    && id.len() <= 128
                    && id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                {
                    return Ok(format!("index.html#/session/{id}"));
                }
            }
            Err(format!("Unsupported goodvibes:// deep-link target: {host_or_path}"))
        }
    }
}

#[tauri::command]
fn take_pending_deep_link(state: tauri::State<'_, PendingDeepLink>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

fn build_new_window(app: &tauri::AppHandle, route: Option<&str>) -> Result<String, String> {
    let safe_route = validate_window_route(route)?;
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("goodvibes-win-{seq}");
    let url = WebviewUrl::App(PathBuf::from(safe_route));
    WebviewWindowBuilder::new(app, &label, url)
        .title("GoodVibes")
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 580.0)
        .build()
        .map_err(|e| format!("Failed to open new window: {e}"))?;
    Ok(label)
}

/// Pick the preferred existing window label: `"main"` if present, otherwise the first live window
/// in deterministic lexicographical order.
pub fn select_primary_window_label<'a, I>(labels: I) -> Option<&'a str>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut fallback: Option<&'a str> = None;
    for label in labels {
        if label == "main" {
            return Some(label);
        }
        if !label.is_empty() && fallback.is_none_or(|cur| label < cur) {
            fallback = Some(label);
        }
    }
    fallback
}

fn find_primary_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(main) = app.get_webview_window("main") {
        return Some(main);
    }
    let windows = app.webview_windows();
    let label = select_primary_window_label(windows.keys().map(String::as_str))?;
    windows.get(label).cloned()
}

fn focus_window(win: &tauri::WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
}

fn show_or_open_window(app: &tauri::AppHandle) {
    if let Some(win) = find_primary_window(app) {
        focus_window(&win);
    } else {
        let handle = app.clone();
        std::thread::spawn(move || {
            let _ = build_new_window(&handle, None);
        });
    }
}

fn deliver_deep_link_to_window(app: &tauri::AppHandle, win: &tauri::WebviewWindow, hash_route: &str) {
    focus_window(win);
    if let Ok(js_hash) = serde_json::to_string(hash_route) {
        let _ = win.eval(format!(
            "window.location.hash = {js_hash}; window.dispatchEvent(new CustomEvent('goodvibes:deep-link', {{ detail: {js_hash} }}));"
        ));
    }
    let _ = app.emit("goodvibes:deep-link", hash_route);
}

#[tauri::command]
async fn open_deep_link(app: tauri::AppHandle, url: String) -> Result<String, String> {
    let route = parse_deep_link_route(&url)?;
    let hash_route = route.trim_start_matches("index.html").to_string();
    if let Some(win) = find_primary_window(&app) {
        deliver_deep_link_to_window(&app, &win, &hash_route);
        return Ok(hash_route);
    }
    tauri::async_runtime::spawn_blocking(move || build_new_window(&app, Some(&hash_route)))
        .await
        .map_err(|e| format!("Failed to join new window task: {e}"))?
}

#[tauri::command]
async fn open_new_window(app: tauri::AppHandle, route: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || build_new_window(&app, route.as_deref()))
        .await
        .map_err(|e| format!("Failed to join new window task: {e}"))?
}

/// Build ordered candidate `(binary_path, needs_daemon_subcommand)` list for local daemon auto-start.
/// Supports both Unix (`HOME`) and Windows (`USERPROFILE`, `.exe` binaries).
pub fn daemon_binary_candidates(
    exe_dir: Option<&Path>,
    home_dir: Option<&Path>,
    is_windows: bool,
) -> Vec<(PathBuf, bool)> {
    let mut candidates: Vec<(PathBuf, bool)> = Vec::new();
    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = exe_dir {
        search_dirs.push(dir.to_path_buf());
    }
    if let Some(home) = home_dir {
        search_dirs.push(home.join(".goodvibes").join("bin"));
        search_dirs.push(home.join(".local").join("bin"));
    }
    let bin_names: &[(&str, bool)] = if is_windows {
        &[
            ("goodvibes-daemon.exe", false),
            ("goodvibes.exe", true),
            ("goodvibes-daemon", false),
            ("goodvibes", true),
        ]
    } else {
        &[("goodvibes-daemon", false), ("goodvibes", true)]
    };

    for dir in &search_dirs {
        for &(name, needs_arg) in bin_names {
            let p = dir.join(name);
            if p.is_file() {
                candidates.push((p, needs_arg));
            }
        }
    }
    for &(name, needs_arg) in bin_names {
        candidates.push((PathBuf::from(name), needs_arg));
    }
    candidates
}

fn find_checkout_daemon_entry(start_dir: Option<&Path>) -> Option<PathBuf> {
    let mut cur = start_dir?.to_path_buf();
    for _ in 0..8 {
        let candidate = cur.join("apps").join("daemon").join("src").join("index.ts");
        if candidate.is_file() {
            return Some(candidate);
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn start_local_daemon_blocking() -> Result<String, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let home_dir = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .filter(|h| !h.trim().is_empty())
        .map(PathBuf::from);
    let candidates = daemon_binary_candidates(
        exe_dir.as_deref(),
        home_dir.as_deref(),
        cfg!(target_os = "windows"),
    );

    for (bin, needs_daemon_arg) in candidates {
        let mut cmd = Command::new(&bin);
        if needs_daemon_arg {
            cmd.arg("daemon");
        }
        if let Ok(mut child) = cmd
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            let pid = child.id();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(format!("Started {} (pid {pid})", bin.display()));
        }
    }

    // Checkout fallback: when launched from `apps/desktop/src-tauri/target/...` without
    // globally installed binaries, auto-start the workspace daemon via `bun`.
    if let Some(entry) = find_checkout_daemon_entry(exe_dir.as_deref()) {
        let mut bun_bins: Vec<PathBuf> = Vec::new();
        if let Some(home) = home_dir.as_deref() {
            let local_bun = home.join(".bun").join("bin").join(if cfg!(target_os = "windows") { "bun.exe" } else { "bun" });
            if local_bun.is_file() {
                bun_bins.push(local_bun);
            }
        }
        bun_bins.push(PathBuf::from(if cfg!(target_os = "windows") { "bun.exe" } else { "bun" }));
        for bun in bun_bins {
            let mut cmd = Command::new(&bun);
            cmd.arg(&entry);
            if let Ok(mut child) = cmd
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                let pid = child.id();
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(format!("Started {} {} (pid {pid})", bun.display(), entry.display()));
            }
        }
    }

    Err("Could not find `goodvibes-daemon` or `goodvibes` in sibling dir, ~/.goodvibes/bin, ~/.local/bin, or PATH".to_string())
}

#[tauri::command]
async fn start_local_daemon() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(start_local_daemon_blocking)
        .await
        .map_err(|e| format!("Failed to join daemon start task: {e}"))?
}

pub fn run() {
    let cold_deep_link = std::env::args()
        .skip(1)
        .find_map(|arg| parse_deep_link_route(&arg).ok())
        .map(|route| route.trim_start_matches("index.html").to_string());

    let app = tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(cold_deep_link)))
        .setup(|app| {
            // Auto-start local daemon on a background thread so UI creation never blocks on TCP health probes
            let no_autostart = std::env::var("GOODVIBES_NO_AUTOSTART_DAEMON")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            if !no_autostart {
                std::thread::spawn(|| {
                    let live_daemon = resolve_daemon_discovery(&resolve_v4_home())
                        .ok()
                        .filter(is_daemon_reachable)
                        .is_some();
                    if !live_daemon {
                        let _ = start_local_daemon_blocking();
                    }
                });
            }

            // Native App & Edit Menu (ensures macOS Cmd+C/V/X/A/Z and standard desktop menus work)
            let app_menu = SubmenuBuilder::new(app, "GoodVibes")
                .item(&MenuItemBuilder::with_id("new-window", "New Window").build(app)?)
                .separator()
                .item(&PredefinedMenuItem::quit(app, None)?)
                .build()?;
            let edit_menu = SubmenuBuilder::new(app, "Edit")
                .item(&PredefinedMenuItem::undo(app, None)?)
                .item(&PredefinedMenuItem::redo(app, None)?)
                .separator()
                .item(&PredefinedMenuItem::cut(app, None)?)
                .item(&PredefinedMenuItem::copy(app, None)?)
                .item(&PredefinedMenuItem::paste(app, None)?)
                .item(&PredefinedMenuItem::select_all(app, None)?)
                .build()?;
            let menu = MenuBuilder::new(app)
                .items(&[&app_menu, &edit_menu])
                .build()?;
            let _ = app.set_menu(menu);
            app.on_menu_event(|app_handle, event| {
                if event.id().as_ref() == "new-window" {
                    let handle = app_handle.clone();
                    std::thread::spawn(move || {
                        let _ = build_new_window(&handle, None);
                    });
                } else if event.id().as_ref() == "tray-show" {
                    show_or_open_window(app_handle);
                } else if event.id().as_ref() == "tray-quit" {
                    app_handle.exit(0);
                }
            });

            // System Tray with Show / New Window / Quit actions
            if let Ok(tray_menu) = MenuBuilder::new(app)
                .item(&MenuItemBuilder::with_id("tray-show", "Show GoodVibes").build(app)?)
                .item(&MenuItemBuilder::with_id("new-window", "New Window").build(app)?)
                .separator()
                .item(&MenuItemBuilder::with_id("tray-quit", "Quit").build(app)?)
                .build()
            {
                let mut tray_builder = TrayIconBuilder::with_id("goodvibes-tray")
                    .menu(&tray_menu)
                    .tooltip("GoodVibes")
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_or_open_window(tray.app_handle());
                        }
                    });
                if let Some(icon) = app.default_window_icon() {
                    tray_builder = tray_builder.icon(icon.clone());
                }
                let _ = tray_builder.build(app);
            }

            if let Some(win) = app.get_webview_window("main") {
                if let Some(saved) = load_window_state_from(&resolve_v4_home()) {
                    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                        saved.width as f64,
                        saved.height as f64,
                    )));
                    if let (Some(x), Some(y)) = (saved.x, saved.y) {
                        let _ = win.set_position(tauri::Position::Physical(
                            tauri::PhysicalPosition::new(x, y),
                        ));
                    }
                    if saved.maximized {
                        let _ = win.maximize();
                    }
                }
                let win_clone = win.clone();
                win.on_window_event(move |ev| {
                    if let tauri::WindowEvent::CloseRequested { .. } = ev {
                        if let Ok(size) = win_clone.inner_size() {
                            let scale = win_clone.scale_factor().unwrap_or(1.0);
                            let maximized = win_clone.is_maximized().unwrap_or(false);
                            let pos = win_clone.outer_position().ok();
                            let _ = save_window_state_to(
                                &resolve_v4_home(),
                                WindowState {
                                    width: ((size.width as f64) / scale).round() as u32,
                                    height: ((size.height as f64) / scale).round() as u32,
                                    x: pos.map(|p| p.x),
                                    y: pos.map(|p| p.y),
                                    maximized,
                                },
                            );
                        }
                    }
                });
            }
            SETUP_COMPLETE.store(true, Ordering::Release);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            discover_daemon,
            get_desktop_info,
            open_external_url,
            send_notification,
            load_window_state,
            save_window_state,
            open_new_window,
            open_deep_link,
            take_pending_deep_link,
            start_local_daemon,
        ])
        .build(tauri::generate_context!())
        .expect("error while building GoodVibes desktop");

    app.run(|_app_handle, _event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = _event {
            for u in urls {
                if let Ok(route) = parse_deep_link_route(u.as_str()) {
                    let hash_route = route.trim_start_matches("index.html").to_string();
                    if let Some(win) = find_primary_window(_app_handle) {
                        deliver_deep_link_to_window(_app_handle, &win, &hash_route);
                    } else if SETUP_COMPLETE.load(Ordering::Acquire) {
                        let handle = _app_handle.clone();
                        std::thread::spawn(move || {
                            let _ = build_new_window(&handle, Some(&hash_route));
                        });
                    } else if let Ok(mut pending) = _app_handle.state::<PendingDeepLink>().0.lock() {
                        *pending = Some(hash_route);
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("gv-tauri-{tag}-{}-{seq}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn validates_external_urls_strictly() {
        assert!(validate_external_url("https://github.com/goodvibes").is_ok());
        assert!(validate_external_url("https://example.com/search?q=hello%20world&tab=issues#top").is_ok());
        assert!(validate_external_url("http://127.0.0.1:4878").is_ok());
        assert!(validate_external_url("http://[::1]:4878/chat").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,<script>alert(1)</script>").is_err());
        assert!(validate_external_url("https://").is_err());
        assert!(validate_external_url("https://.evil.com").is_err());
        assert!(validate_external_url("https://trusted.com@evil.com/path").is_err());
        assert!(validate_external_url("https://user:pass@example.com").is_err());
        assert!(validate_external_url("https://example.com:0/path").is_err());
        assert!(validate_external_url("https://example.com:notaport/path").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
        assert!(validate_external_url("https://example.com/$(whoami)").is_err());
        assert!(validate_external_url("https://example.com/;rm").is_err());
        assert!(validate_external_url("https://example.com/`id`").is_err());
    }

    #[test]
    fn validates_loopback_host_and_url_matrix() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("LOCALHOST"));
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("[::1]"));
        assert!(!is_loopback_host("0.0.0.0"));
        assert!(!is_loopback_host("192.168.1.10"));
        assert!(!is_loopback_host("127.0.0.1.evil.test"));

        assert!(is_valid_loopback_url("ws://127.0.0.1:4878/ws", &["ws://"]));
        assert!(is_valid_loopback_url("ws://localhost:4878/ws", &["ws://"]));
        assert!(is_valid_loopback_url("ws://[::1]:4878/ws", &["ws://"]));
        assert!(is_valid_loopback_url("http://127.0.0.1:4878", &["http://"]));

        // Reject port 0, missing port, wrong scheme, userinfo, non-loopback, control chars
        assert!(!is_valid_loopback_url("ws://127.0.0.1:0/ws", &["ws://"]));
        assert!(!is_valid_loopback_url("ws://127.0.0.1/ws", &["ws://"]));
        assert!(!is_valid_loopback_url("wss://127.0.0.1:4878/ws", &["ws://"]));
        assert!(!is_valid_loopback_url("ws://127.0.0.1:4878@attacker.example/ws", &["ws://"]));
        assert!(!is_valid_loopback_url("ws://10.0.0.5:4878/ws", &["ws://"]));
        assert!(!is_valid_loopback_url("ws://127.0.0.1:4878/ws\r\n", &["ws://"]));
        assert!(!is_valid_loopback_url("ws://[::1:4878/ws", &["ws://"]));
    }

    #[test]
    fn resolves_daemon_discovery_with_env_override_and_fallback() {
        let dir = temp_test_dir("disc-env");
        let payload = DaemonDiscovery {
            pid: std::process::id(),
            host: "127.0.0.1".to_string(),
            port: 4878,
            url: "http://127.0.0.1:4878".to_string(),
            ws_url: "ws://127.0.0.1:4878/ws".to_string(),
            token: "tok_file".to_string(),
        };
        fs::write(
            dir.join("daemon.json"),
            serde_json::to_string(&payload).expect("serialize"),
        )
        .expect("write");

        // Fallback to daemon.json when no override
        let from_file = resolve_daemon_discovery_with_env(&dir, None, None).expect("file");
        assert_eq!(from_file, payload);

        // HTTPS override upgrades to wss:// and strips trailing slash
        let from_https = resolve_daemon_discovery_with_env(
            &dir,
            Some("https://gv.example.ts.net/"),
            Some("tok_env"),
        )
        .expect("https override");
        assert_eq!(from_https.ws_url, "wss://gv.example.ts.net/ws");
        assert_eq!(from_https.token, "tok_env");
        assert_eq!(from_https.port, 0);
        assert!(is_daemon_reachable(&from_https));

        // HTTP override allowed ONLY for loopback hosts and preserves explicit loopback port for probing
        let from_http = resolve_daemon_discovery_with_env(
            &dir,
            Some("http://127.0.0.1:4999"),
            None,
        )
        .expect("http loopback override");
        assert_eq!(from_http.host, "127.0.0.1");
        assert_eq!(from_http.port, 4999);
        assert_eq!(from_http.ws_url, "ws://127.0.0.1:4999/ws");
        assert_eq!(from_http.token, "");

        let from_http_v6 = resolve_daemon_discovery_with_env(
            &dir,
            Some("http://[::1]:4999"),
            None,
        )
        .expect("ipv6 loopback override");
        assert_eq!(from_http_v6.host, "::1");
        assert_eq!(from_http_v6.port, 4999);
        assert_eq!(from_http_v6.ws_url, "ws://[::1]:4999/ws");

        // Remote HTTPS override with explicit port keeps port 0 so local TCP autostart probe is skipped
        let from_https_port = resolve_daemon_discovery_with_env(
            &dir,
            Some("https://gv.example.ts.net:8443/"),
            Some("tok_port"),
        )
        .expect("https port override");
        assert_eq!(from_https_port.port, 0);
        assert!(is_daemon_reachable(&from_https_port));

        // Subpath override preserves path and avoids doubling /ws
        let from_subpath = resolve_daemon_discovery_with_env(
            &dir,
            Some("https://gv.example.ts.net/api/v4/"),
            Some("tok_sub"),
        )
        .expect("subpath override");
        assert_eq!(from_subpath.ws_url, "wss://gv.example.ts.net/api/v4/ws");

        let from_ws_path = resolve_daemon_discovery_with_env(
            &dir,
            Some("https://gv.example.ts.net/ws"),
            None,
        )
        .expect("already /ws path");
        assert_eq!(from_ws_path.ws_url, "wss://gv.example.ts.net/ws");

        // Reject plaintext non-loopback HTTP override (no ws:// token downgrade)
        assert!(resolve_daemon_discovery_with_env(&dir, Some("http://10.0.0.5:4878"), Some("tok")).is_err());
        assert!(resolve_daemon_discovery_with_env(&dir, Some("http://daemon.example.com:4878"), None).is_err());

        // Reject query/fragment or userinfo in daemon override URL
        assert!(resolve_daemon_discovery_with_env(&dir, Some("https://host.example/foo?bar=1"), None).is_err());
        assert!(resolve_daemon_discovery_with_env(&dir, Some("https://host.example/foo#frag"), None).is_err());
        assert!(resolve_daemon_discovery_with_env(&dir, Some("https://trusted@evil.example"), None).is_err());

        // Unsafe URL override fails closed
        assert!(resolve_daemon_discovery_with_env(&dir, Some("javascript:alert(1)"), None).is_err());

        // Reject tampered non-loopback, port-0, or mismatched host:port daemon.json
        let bad_host = DaemonDiscovery { host: "10.0.0.5".to_string(), ..payload.clone() };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_host).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        let bad_port = DaemonDiscovery { port: 0, ..payload.clone() };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_port).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        let bad_ws = DaemonDiscovery {
            ws_url: "ws://127.0.0.1:4878@attacker.example/ws".to_string(),
            ..payload.clone()
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_ws).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        // Cross-field port mismatch: host:port is 4878 but wsUrl redirects to rogue loopback port 9999
        let mismatched_ws_port = DaemonDiscovery {
            ws_url: "ws://127.0.0.1:9999/ws".to_string(),
            ..payload.clone()
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&mismatched_ws_port).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        // Cross-field HTTP URL port mismatch
        let mismatched_http_port = DaemonDiscovery {
            url: "http://127.0.0.1:9999".to_string(),
            ..payload.clone()
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&mismatched_http_port).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        // Cross-field host mismatch (127.0.0.1 vs localhost)
        let mismatched_host = DaemonDiscovery {
            ws_url: "ws://localhost:4878/ws".to_string(),
            ..payload
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&mismatched_host).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_wildcard_daemon_bind_hosts_to_loopback_and_rejects_non_loopback_urls() {
        let dir = temp_test_dir("disc-wildcard");

        // 0.0.0.0 bind host with 127.0.0.1 loopback URLs normalizes host -> 127.0.0.1
        let v4_wild = DaemonDiscovery {
            pid: std::process::id(),
            host: "0.0.0.0".to_string(),
            port: 4878,
            url: "http://127.0.0.1:4878".to_string(),
            ws_url: "ws://127.0.0.1:4878/ws".to_string(),
            token: "tok_v4".to_string(),
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&v4_wild).expect("ser")).expect("w");
        let parsed_v4 = read_daemon_discovery_from(&dir).expect("0.0.0.0 with 127.0.0.1 URLs");
        assert_eq!(parsed_v4.host, "127.0.0.1");
        assert_eq!(parsed_v4.port, 4878);
        assert_eq!(parsed_v4.ws_url, "ws://127.0.0.1:4878/ws");

        // :: and [::] bind hosts with [::1] loopback URLs normalize host -> ::1
        for raw_v6_host in ["::", "[::]"] {
            let v6_wild = DaemonDiscovery {
                pid: std::process::id(),
                host: raw_v6_host.to_string(),
                port: 4878,
                url: "http://[::1]:4878".to_string(),
                ws_url: "ws://[::1]:4878/ws".to_string(),
                token: "tok_v6".to_string(),
            };
            fs::write(dir.join("daemon.json"), serde_json::to_string(&v6_wild).expect("ser")).expect("w");
            let parsed_v6 = read_daemon_discovery_from(&dir).expect(":: with [::1] URLs");
            assert_eq!(parsed_v6.host, "::1");
            assert_eq!(parsed_v6.port, 4878);
            assert_eq!(parsed_v6.ws_url, "ws://[::1]:4878/ws");
        }

        // Reject 0.0.0.0 with non-loopback wsUrl (e.g. LAN IP or wildcard in wsUrl)
        let bad_v4_lan_ws = DaemonDiscovery {
            ws_url: "ws://10.0.0.5:4878/ws".to_string(),
            ..v4_wild.clone()
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_v4_lan_ws).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        let bad_v4_wild_ws = DaemonDiscovery {
            ws_url: "ws://0.0.0.0:4878/ws".to_string(),
            ..v4_wild.clone()
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_v4_wild_ws).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        // Reject 0.0.0.0 mismatched with [::1]
        let bad_v4_v6_mismatch = DaemonDiscovery {
            url: "http://[::1]:4878".to_string(),
            ws_url: "ws://[::1]:4878/ws".to_string(),
            ..v4_wild
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_v4_v6_mismatch).expect("ser")).expect("w");
        assert!(read_daemon_discovery_from(&dir).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn probes_real_loopback_health_endpoint_without_leaking_bearer_token_and_verifies_pid() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let leaked_auth = req.to_ascii_lowercase().contains("authorization:");
                let (status, body) = if req.starts_with("GET /health HTTP/1.1") && !leaked_auth {
                    ("200 OK", r#"{"ok":true,"status":"healthy","version":"4.0.0"}"#)
                } else {
                    ("400 Bad Request", r#"{"ok":false,"error":"unexpected auth header"}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let disc = DaemonDiscovery {
            pid: std::process::id(),
            host: "127.0.0.1".to_string(),
            port,
            url: format!("http://127.0.0.1:{port}"),
            ws_url: format!("ws://127.0.0.1:{port}/ws"),
            token: "tok_health_probe".to_string(),
        };

        let json = probe_daemon_health(&disc).expect("production health probe must succeed");
        assert_eq!(json["ok"], serde_json::Value::Bool(true));
        assert_eq!(json["status"], serde_json::Value::String("healthy".to_string()));

        // Stale/dead PID must be rejected before probing
        let dead_disc = DaemonDiscovery {
            pid: u32::MAX,
            ..disc.clone()
        };
        assert!(probe_daemon_health(&dead_disc).is_err());

        let _ = handle.join();
        assert!(!is_daemon_reachable(&disc));
        assert!(probe_daemon_health(&disc).is_err());
    }

    #[test]
    fn respects_base_path_skips_plaintext_tls_loopback_and_rejects_crlf_tokens() {
        // 1. Loopback HTTP override with base_path probes <base_path>/health
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = if req.starts_with("GET /api/v4/health HTTP/1.1") {
                    ("200 OK", r#"{"ok":true}"#)
                } else {
                    ("404 Not Found", r#"{"ok":false}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let dir = temp_test_dir("disc-tls-crlf");
        let sub_disc = resolve_daemon_discovery_with_env(
            &dir,
            Some(&format!("http://127.0.0.1:{port}/api/v4")),
            Some("tok_subpath"),
        )
        .expect("subpath loopback discovery");
        let json = probe_daemon_health(&sub_disc).expect("subpath health probe must succeed");
        assert_eq!(json["ok"], serde_json::Value::Bool(true));
        let _ = handle.join();

        // 2. Loopback TLS override skips plaintext TCP probe & avoids false-failing autostart
        for tls_url in [
            "https://127.0.0.1:4878",
            "https://localhost:8443/api/v4",
            "https://[::1]:8443",
        ] {
            let tls_disc = resolve_daemon_discovery_with_env(&dir, Some(tls_url), Some("tok_tls"))
                .expect("tls loopback discovery");
            assert_eq!(tls_disc.port, 0);
            assert!(is_daemon_reachable(&tls_disc));
            assert!(probe_daemon_health(&tls_disc).is_err());
        }
        // Even a manually-constructed TLS discovery with non-zero port refuses plaintext probe
        let manual_tls = DaemonDiscovery {
            pid: 0,
            host: "127.0.0.1".to_string(),
            port: 8443,
            url: "https://127.0.0.1:8443".to_string(),
            ws_url: "wss://127.0.0.1:8443/ws".to_string(),
            token: "tok_tls".to_string(),
        };
        assert!(probe_daemon_health(&manual_tls).is_err());
        assert!(is_daemon_reachable(&manual_tls));

        // 3. Reject CR/LF and control characters in tokens (prevents raw HTTP header injection)
        for bad_token in [
            "tok\r\nX-Injected: yes",
            "tok\nX-Injected: yes",
            "tok\x00evil",
        ] {
            assert!(
                resolve_daemon_discovery_with_env(&dir, Some("http://127.0.0.1:4999"), Some(bad_token)).is_err()
            );
            let bad_disc = DaemonDiscovery {
                pid: std::process::id(),
                host: "127.0.0.1".to_string(),
                port: 4999,
                url: "http://127.0.0.1:4999".to_string(),
                ws_url: "ws://127.0.0.1:4999/ws".to_string(),
                token: bad_token.to_string(),
            };
            assert!(probe_daemon_health(&bad_disc).is_err());
            fs::write(
                dir.join("daemon.json"),
                serde_json::to_string(&bad_disc).expect("serialize bad disc"),
            )
            .expect("write bad disc");
            assert!(read_daemon_discovery_from(&dir).is_err());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_unix_and_windows_daemon_binary_candidates() {
        let dir = temp_test_dir("win-bins");
        let exe_dir = dir.join("exe");
        let home_dir = dir.join("home");
        let gv_bin = home_dir.join(".goodvibes").join("bin");
        fs::create_dir_all(&exe_dir).expect("mkdir exe");
        fs::create_dir_all(&gv_bin).expect("mkdir bin");
        fs::write(exe_dir.join("goodvibes-daemon.exe"), b"stub").expect("write exe");
        fs::write(gv_bin.join("goodvibes.exe"), b"stub").expect("write cli exe");
        fs::write(gv_bin.join("goodvibes-daemon"), b"stub").expect("write unix daemon");

        let win_cands = daemon_binary_candidates(Some(&exe_dir), Some(&home_dir), true);
        assert_eq!(win_cands[0], (exe_dir.join("goodvibes-daemon.exe"), false));
        assert!(win_cands.contains(&(gv_bin.join("goodvibes.exe"), true)));
        assert!(win_cands.contains(&(PathBuf::from("goodvibes-daemon.exe"), false)));
        assert!(win_cands.contains(&(PathBuf::from("goodvibes.exe"), true)));

        let unix_cands = daemon_binary_candidates(Some(&exe_dir), Some(&home_dir), false);
        assert_eq!(unix_cands[0], (gv_bin.join("goodvibes-daemon"), false));
        assert!(!unix_cands.iter().any(|(p, _)| p.to_string_lossy().ends_with(".exe")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_deep_link_and_window_routes_matrix() {
        for (input, expected) in [
            (None, "index.html#/chat"),
            (Some(""), "index.html#/chat"),
            (Some("#/chat"), "index.html#/chat"),
            (Some("#/work"), "index.html#/work"),
            (Some("#/library"), "index.html#/library"),
            (Some("#/personal"), "index.html#/personal"),
            (Some("#/places"), "index.html#/places"),
            (Some("#/phone"), "index.html#/phone"),
            (Some("#/settings"), "index.html#/settings"),
            (Some("#/session/sess_01-ab"), "index.html#/session/sess_01-ab"),
        ] {
            assert_eq!(validate_window_route(input).expect("valid route"), expected);
        }

        let overlong_session = format!("#/session/{}", "a".repeat(129));
        for bad in [
            "/../../etc/passwd",
            "/index.html?ws=ws://evil",
            "#/session/",
            "#/session/bad/slash",
            &overlong_session,
        ] {
            assert!(validate_window_route(Some(bad)).is_err(), "should reject {bad}");
        }

        for (uri, expected) in [
            ("goodvibes://chat", "index.html#/chat"),
            ("goodvibes://work", "index.html#/work"),
            ("goodvibes://library", "index.html#/library"),
            ("goodvibes://personal", "index.html#/personal"),
            ("goodvibes://places", "index.html#/places"),
            ("goodvibes://phone", "index.html#/phone"),
            ("goodvibes://settings", "index.html#/settings"),
            ("goodvibes://session/sess_abc-123", "index.html#/session/sess_abc-123"),
        ] {
            assert_eq!(parse_deep_link_route(uri).expect("valid deep link"), expected);
        }

        for bad_uri in [
            "goodvibes://session/../etc",
            "https://goodvibes.dev/chat",
            "goodvibes://chat?ws=ws://evil",
            "goodvibes://unknown-dest",
        ] {
            assert!(parse_deep_link_route(bad_uri).is_err(), "should reject {bad_uri}");
        }
    }

    #[test]
    fn clamps_window_state_and_handles_corrupt_files() {
        let dir = temp_test_dir("win-state");
        assert!(load_window_state_from(&dir).is_none());

        save_window_state_to(
            &dir,
            WindowState {
                width: 200,
                height: 99999,
                x: Some(-99999),
                y: Some(99999),
                maximized: true,
            },
        )
        .expect("save");
        let loaded = load_window_state_from(&dir).expect("load");
        assert_eq!(loaded.width, 800);
        assert_eq!(loaded.height, 4320);
        assert_eq!(loaded.x, Some(-4096));
        assert_eq!(loaded.y, Some(8640));
        assert!(loaded.maximized);

        // Corrupt JSON fails gracefully to None
        fs::write(dir.join("window-state.json"), "{not valid json").expect("corrupt");
        assert!(load_window_state_from(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitizes_notification_text_safely() {
        assert_eq!(sanitize_notification_text("  Hello\x00\n\tWorld!  ", 50), "HelloWorld!");
        // Multi-byte UTF-8 truncation must never slice mid-codepoint
        let unicode = "🔥 GoodVibes — 日本語テスト";
        let truncated = sanitize_notification_text(unicode, 6);
        assert_eq!(truncated.chars().count(), 6);
        assert!(truncated.starts_with('🔥'));
    }

    #[test]
    fn selects_primary_window_with_fallback_when_main_is_closed() {
        assert_eq!(
            select_primary_window_label(["goodvibes-win-2", "main", "goodvibes-win-1"]),
            Some("main")
        );
        assert_eq!(
            select_primary_window_label(["goodvibes-win-2", "goodvibes-win-1"]),
            Some("goodvibes-win-1")
        );
        assert_eq!(select_primary_window_label(std::iter::empty::<&str>()), None);
    }

    #[test]
    fn verifies_async_daemon_commands_avoid_blocking_ui_thread() {
        let lib_src = fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
            .expect("read src/lib.rs");
        assert!(
            lib_src.contains("async fn discover_daemon()"),
            "discover_daemon must be async so blocking health/PID probes run off the UI thread"
        );
        assert!(
            lib_src.contains("async fn start_local_daemon()"),
            "start_local_daemon must be async so binary spawning runs off the UI thread"
        );
    }

    #[test]
    fn verifies_desktop_bridge_and_tauri_csp_conformance() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .expect("repo root");

        // 1. tauri.conf.json keeps strict CSP with base-uri, form-action, no unsafe-eval, and no broad http: img-src
        let tauri_conf = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let conf_json: serde_json::Value =
            serde_json::from_str(&tauri_conf).expect("parse tauri.conf.json");
        let csp = conf_json["app"]["security"]["csp"]
            .as_str()
            .expect("csp string");
        assert!(csp.contains("script-src 'self'"), "CSP must lock script-src to 'self'");
        assert!(csp.contains("font-src 'self'"), "CSP must lock font-src to 'self'");
        assert!(csp.contains("base-uri 'self'"), "CSP must lock base-uri to 'self'");
        assert!(csp.contains("form-action 'self'"), "CSP must lock form-action to 'self'");
        assert!(
            csp.contains("frame-src 'self' https: http://127.0.0.1:* http://localhost:* http://[::1]:*;"),
            "CSP frame-src must allow remote https: previews and IPv4/IPv6 loopback previews"
        );
        assert!(!csp.contains("unsafe-eval"), "CSP must not allow unsafe-eval");
        assert!(!csp.contains("img-src 'self' data: blob: https: http:;"), "CSP must not permit broad remote http: images");

        // 1b. Explicit Tauri v2 capability ACL manifest exists and scopes windows
        let cap_raw = fs::read_to_string(manifest_dir.join("capabilities/default.json"))
            .expect("read capabilities/default.json");
        let cap_json: serde_json::Value =
            serde_json::from_str(&cap_raw).expect("parse capabilities/default.json");
        assert_eq!(cap_json["identifier"], "default");
        let cap_windows = cap_json["windows"].as_array().expect("windows array");
        assert!(cap_windows.iter().any(|w| w.as_str() == Some("main")));
        let cap_perms = cap_json["permissions"].as_array().expect("permissions array");
        assert!(!cap_perms.is_empty());

        // 2. Every Tauri invokeTauri() command in desktop-bridge.ts is registered in lib.rs generate_handler!
        let bridge_src = fs::read_to_string(repo_root.join("apps/web/src/lib/desktop-bridge.ts"))
            .expect("read desktop-bridge.ts");
        let registered_cmds = [
            "discover_daemon",
            "get_desktop_info",
            "open_external_url",
            "send_notification",
            "load_window_state",
            "save_window_state",
            "open_new_window",
            "open_deep_link",
            "take_pending_deep_link",
            "start_local_daemon",
        ];
        let mut checked_cmds = 0usize;
        for line in bridge_src.lines() {
            if let Some(pos) = line.find("invokeTauri") {
                let tail = &line[pos + "invokeTauri".len()..];
                if let Some(paren) = tail.find('(') {
                    let after_paren = tail[paren + 1..].trim_start();
                    if let Some(rest) = after_paren.strip_prefix('\'') {
                        if let Some(end) = rest.find('\'') {
                            let cmd = &rest[..end];
                            assert!(
                                registered_cmds.contains(&cmd),
                                "desktop-bridge.ts invokes unregistered Tauri command: {cmd}"
                            );
                            checked_cmds += 1;
                        }
                    }
                }
            }
        }
        assert!(
            checked_cmds >= 6,
            "expected desktop-bridge.ts conformance check to inspect at least 6 Tauri commands, found {checked_cmds}"
        );

        // 3. Canonical @goodvibes/contracts defines all expected drivers, permission modes, and autonomy levels
        let contracts_src = fs::read_to_string(repo_root.join("packages/contracts/src/index.ts"))
            .expect("read packages/contracts/src/index.ts");
        for driver in ["'native'", "'claude-code'", "'codex'", "'opencode'", "'muse'", "'acp'", "'antigravity'"] {
            assert!(contracts_src.contains(driver), "contracts missing driver {driver}");
        }
        for mode in ["'ask'", "'jev-decides'", "'plan'", "'just-vibes'", "'yolo'"] {
            assert!(contracts_src.contains(mode), "contracts missing permission mode {mode}");
        }
        for level in ["'off'", "'low'", "'medium'", "'high'", "'max'", "'yolo'"] {
            assert!(contracts_src.contains(level), "contracts missing autonomy level {level}");
        }

        // 4. Daemon HTTP router & auth-principals expose /health, /api/rpc, /api/events, /ws, /mcp, and media-src CSP parity
        let daemon_router_src = fs::read_to_string(repo_root.join("apps/daemon/src/http-router.ts"))
            .expect("read apps/daemon/src/http-router.ts");
        let daemon_auth_src = fs::read_to_string(repo_root.join("apps/daemon/src/auth-principals.ts"))
            .expect("read apps/daemon/src/auth-principals.ts");
        assert!(daemon_router_src.contains("'/health'"));
        assert!(daemon_router_src.contains("'/api/rpc'"));
        assert!(daemon_router_src.contains("'/api/events'"));
        assert!(daemon_router_src.contains("'/ws'"));
        assert!(daemon_router_src.contains("'/mcp'"));
        assert!(daemon_auth_src.contains("media-src 'self' data: blob:"));
    }
}
