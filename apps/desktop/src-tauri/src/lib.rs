use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

struct PendingDeepLink(Mutex<Option<String>>);
struct DaemonBootTracker(Mutex<Option<String>>);
struct WindowZoomState(Mutex<HashMap<String, f64>>);

static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);
static SETUP_COMPLETE: AtomicBool = AtomicBool::new(false);

const DAEMON_BOOT_LOG_MAX_BYTES: u64 = 1024 * 1024;
const DAEMON_BOOT_LOG_TAIL_LINES: usize = 40;
const DAEMON_BOOT_LOG_TAIL_BYTES: u64 = 16 * 1024;
const WINDOW_ZOOM_MIN: f64 = 0.5;
const WINDOW_ZOOM_MAX: f64 = 2.5;
const WINDOW_ZOOM_STEP: f64 = 0.1;
const HOST_MENU_ITEM_PREFIX: &str = "host-switch:";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostProfile {
    pub id: String,
    pub label: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    #[serde(default = "default_desktop_route_tier")]
    pub route_tier: String,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostsStore {
    pub active_host_id: String,
    pub hosts: Vec<DesktopHostProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwitchHostPayload {
    pub host_id: String,
}

fn default_desktop_route_tier() -> String {
    "local".to_string()
}

/// Strict safe host ID check (`^[a-zA-Z0-9._-]{1,64}$`, zero `.`/`..` traversal, zero control chars).
pub fn is_valid_safe_host_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 || id == "." || id == ".." || id.contains("..") {
        return false;
    }
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn normalize_desktop_route_tier(raw: &str) -> Result<String, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "local" | "loopback" => Ok("local".to_string()),
        "lan" => Ok("lan".to_string()),
        "tailscale" | "tailnet" => Ok("tailscale".to_string()),
        "relay" => Ok("relay".to_string()),
        "ssh" => Ok("ssh".to_string()),
        "public" => Ok("public".to_string()),
        other => Err(format!("Unsupported desktop host route tier: {other}")),
    }
}

fn validate_desktop_host_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return Err("Desktop host URL must be a valid base URL without whitespace, control chars, query, or fragment".to_string());
    }
    let (is_tls, rest) = if let Some(r) = strip_ascii_prefix_ignore_case(trimmed, "https://") {
        (true, r)
    } else if let Some(r) = strip_ascii_prefix_ignore_case(trimmed, "wss://") {
        (true, r)
    } else if let Some(r) = strip_ascii_prefix_ignore_case(trimmed, "http://") {
        (false, r)
    } else if let Some(r) = strip_ascii_prefix_ignore_case(trimmed, "ws://") {
        (false, r)
    } else {
        return Err("Desktop host URL must start with https://, wss://, or loopback http:// / ws://".to_string());
    };
    let authority = rest.split('/').next().unwrap_or("");
    let (host, _port) = parse_authority(authority)?;
    if !is_tls && !is_loopback_host(&host) {
        return Err(format!(
            "Refusing plaintext non-loopback desktop host URL ({host}); use https:// or wss://"
        ));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

fn validate_desktop_host_profile(profile: DesktopHostProfile) -> Result<DesktopHostProfile, String> {
    let id = profile.id.trim().to_string();
    if !is_valid_safe_host_id(&id) {
        return Err(format!(
            "Invalid desktop host id '{id}': must match ^[a-zA-Z0-9._-]{{1,64}}$ without path traversal"
        ));
    }
    let url = validate_desktop_host_url(&profile.url)?;
    let relay_url = match profile.relay_url {
        Some(ref r) if !r.trim().is_empty() => Some(validate_desktop_host_url(r)?),
        _ => None,
    };
    let route_tier = normalize_desktop_route_tier(&profile.route_tier)?;
    let cleaned_label = sanitize_notification_text(&profile.label, 80);
    let label = if cleaned_label.is_empty() {
        id.clone()
    } else {
        cleaned_label
    };
    Ok(DesktopHostProfile {
        id,
        label,
        url,
        relay_url,
        route_tier,
        is_default: profile.is_default,
    })
}

pub fn default_desktop_hosts_store() -> DesktopHostsStore {
    DesktopHostsStore {
        active_host_id: "local".to_string(),
        hosts: vec![DesktopHostProfile {
            id: "local".to_string(),
            label: "Local Daemon".to_string(),
            url: "http://127.0.0.1:4878".to_string(),
            relay_url: None,
            route_tier: "local".to_string(),
            is_default: true,
        }],
    }
}

pub fn format_desktop_window_title(profile: &DesktopHostProfile) -> String {
    let safe_label = sanitize_notification_text(&profile.label, 64);
    let safe_tier = sanitize_notification_text(&profile.route_tier, 24);
    if safe_label.is_empty() {
        "GoodVibes".to_string()
    } else if safe_tier.is_empty() {
        format!("GoodVibes — {safe_label}")
    } else {
        format!("GoodVibes — {safe_label} [{safe_tier}]")
    }
}

/// Load persisted multi-host profiles from `<data_dir>/desktop-hosts.json`.
pub fn load_desktop_hosts_from(data_dir: &Path) -> DesktopHostsStore {
    let path = data_dir.join("desktop-hosts.json");
    let Ok(meta) = fs::symlink_metadata(&path) else {
        return default_desktop_hosts_store();
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return default_desktop_hosts_store();
    }
    let Ok(raw) = fs::read_to_string(&path) else {
        return default_desktop_hosts_store();
    };
    let Ok(parsed) = serde_json::from_str::<DesktopHostsStore>(&raw) else {
        return default_desktop_hosts_store();
    };
    let mut hosts = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in parsed.hosts {
        if let Ok(valid) = validate_desktop_host_profile(item) {
            if seen.insert(valid.id.clone()) {
                hosts.push(valid);
            }
        }
    }
    if hosts.is_empty() {
        return default_desktop_hosts_store();
    }
    let active_host_id = if hosts.iter().any(|h| h.id == parsed.active_host_id) {
        parsed.active_host_id
    } else if let Some(def) = hosts.iter().find(|h| h.is_default) {
        def.id.clone()
    } else {
        hosts[0].id.clone()
    };
    DesktopHostsStore {
        active_host_id,
        hosts,
    }
}

fn ensure_safe_state_dir(data_dir: &Path, label: &str) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(data_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Refusing symlink or non-directory {label}: {}",
                data_dir.display()
            ));
        }
    }
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("Failed creating {label} {}: {e}", data_dir.display()))?;
    let post_meta = fs::symlink_metadata(data_dir)
        .map_err(|e| format!("Failed inspecting {label} {}: {e}", data_dir.display()))?;
    if post_meta.file_type().is_symlink() || !post_meta.is_dir() {
        return Err(format!(
            "Refusing symlink or non-directory {label}: {}",
            data_dir.display()
        ));
    }
    #[cfg(unix)]
    {
        fs::set_permissions(data_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "Failed enforcing 0700 permissions on {}: {e}",
                data_dir.display()
            )
        })?;
    }
    Ok(())
}

/// Atomically persist `<data_dir>/desktop-hosts.json` with strict `0600` permissions on Unix.
pub fn save_desktop_hosts_to(data_dir: &Path, store: &DesktopHostsStore) -> Result<(), String> {
    ensure_safe_state_dir(data_dir, "desktop hosts state dir")?;
    let path = data_dir.join("desktop-hosts.json");
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(format!(
                "Refusing to overwrite symlink or directory at {}",
                path.display()
            ));
        }
    }
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = data_dir.join(format!("desktop-hosts.{}.{seq}.tmp", std::process::id()));
    let serialized = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed serializing desktop-hosts.json: {e}"))?;
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| format!("Failed creating temp desktop-hosts.json: {e}"))?;
    file.write_all(serialized.as_bytes())
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.flush())
        .map_err(|e| format!("Failed writing temp desktop-hosts.json: {e}"))?;
    #[cfg(unix)]
    {
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    drop(file);
    fs::rename(&tmp_path, &path)
        .map_err(|e| format!("Failed replacing desktop-hosts.json: {e}"))?;
    Ok(())
}

pub fn save_desktop_host_in(
    data_dir: &Path,
    profile: DesktopHostProfile,
) -> Result<DesktopHostsStore, String> {
    let valid = validate_desktop_host_profile(profile)?;
    let mut store = load_desktop_hosts_from(data_dir);
    if valid.is_default {
        for h in &mut store.hosts {
            h.is_default = false;
        }
    }
    if let Some(slot) = store.hosts.iter_mut().find(|h| h.id == valid.id) {
        *slot = valid;
    } else {
        store.hosts.push(valid);
    }
    if !store.hosts.iter().any(|h| h.id == store.active_host_id) {
        store.active_host_id = store.hosts[0].id.clone();
    }
    save_desktop_hosts_to(data_dir, &store)?;
    Ok(store)
}

pub fn switch_desktop_host_in(
    data_dir: &Path,
    host_id: &str,
) -> Result<(DesktopHostsStore, DesktopHostProfile), String> {
    let clean_id = host_id.trim();
    if !is_valid_safe_host_id(clean_id) {
        return Err(format!("Invalid desktop host id '{clean_id}'"));
    }
    let mut store = load_desktop_hosts_from(data_dir);
    let Some(found) = store.hosts.iter().find(|h| h.id == clean_id).cloned() else {
        return Err(format!("Unknown desktop host id '{clean_id}'"));
    };
    store.active_host_id = found.id.clone();
    save_desktop_hosts_to(data_dir, &store)?;
    Ok((store, found))
}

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
pub struct DaemonReadyPayload {
    pub url: String,
    pub ws_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonBootErrorPayload {
    pub message: String,
    pub log_tail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonBootDiagnostics {
    pub log_path: String,
    pub last_error: Option<String>,
    pub tail_lines: Vec<String>,
    pub daemon_alive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRestartResult {
    pub ok: bool,
    pub message: String,
    pub url: Option<String>,
    pub ws_url: Option<String>,
    pub log_path: String,
    pub last_error: Option<String>,
    pub tail_lines: Vec<String>,
    pub daemon_alive: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub is_primary: bool,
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

#[cfg(unix)]
fn posix_pid_exists(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(raw_pid) = i32::try_from(pid) else {
        return false;
    };
    if raw_pid <= 0 {
        return false;
    }
    // SAFETY: `kill(pid, 0)` performs a POSIX signal-0 liveness check without delivering
    // any signal and has no memory safety preconditions.
    unsafe { kill(raw_pid, 0) == 0 }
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
        if !posix_pid_exists(pid) {
            return false;
        }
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
        // Do NOT treat EPERM as an owned live daemon; kill(pid, 0) must return 0.
        if !posix_pid_exists(pid) {
            return false;
        }
        extern "C" {
            fn getuid() -> u32;
        }
        // SAFETY: `getuid()` has no preconditions and returns the current process real UID.
        let self_uid = unsafe { getuid() };
        let Ok(out) = Command::new("ps")
            .args(["-o", "uid=,stat=,comm=,args=", "-p", &pid.to_string()])
            .output()
        else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let line = String::from_utf8_lossy(&out.stdout);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return false;
        }
        let mut parts = trimmed.split_whitespace();
        let Ok(target_uid) = parts.next().unwrap_or("").parse::<u32>() else {
            return false;
        };
        if target_uid != self_uid {
            return false;
        }
        let stat = parts.next().unwrap_or("");
        if stat.starts_with('Z') || stat.starts_with('X') {
            return false;
        }
        let is_self_in_test = cfg!(test) && pid == std::process::id();
        if is_self_in_test {
            return true;
        }
        let rest_lower = trimmed.to_ascii_lowercase();
        rest_lower.contains("goodvibes") || rest_lower.contains("bun") || rest_lower.contains("node")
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
    let meta = fs::symlink_metadata(&path)
        .map_err(|e| format!("Could not stat {}: {e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "Refusing symlink or non-regular daemon discovery file: {}",
            path.display()
        ));
    }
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

fn normalized_scale(scale_factor: f64) -> f64 {
    if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    }
}

/// Validate saved window geometry against currently attached monitors.
/// Keeps the saved rect if at least 25% of the saved window area (or 25% of the monitor area if
/// the window is larger than the monitor) intersects at least one available monitor. Otherwise
/// falls back to centering the window on the primary monitor (e.g. when an external display was
/// unplugged between runs).
pub fn clamp_window_state_to_monitors(
    state: WindowState,
    monitors: &[MonitorBounds],
) -> WindowState {
    let clamped = clamp_window_state(state);
    if monitors.is_empty() {
        return clamped;
    }

    if let (Some(wx), Some(wy)) = (clamped.x, clamped.y) {
        let intersects_valid_monitor = monitors.iter().any(|m| {
            if m.width == 0 || m.height == 0 {
                return false;
            }
            let scale = normalized_scale(m.scale_factor);
            let win_w = ((clamped.width as f64) * scale).round().max(1.0) as i128;
            let win_h = ((clamped.height as f64) * scale).round().max(1.0) as i128;
            let win_l = wx as i128;
            let win_t = wy as i128;
            let win_r = win_l + win_w;
            let win_b = win_t + win_h;

            let mon_l = m.x as i128;
            let mon_t = m.y as i128;
            let mon_r = mon_l + m.width as i128;
            let mon_b = mon_t + m.height as i128;

            let inter_w = (win_r.min(mon_r) - win_l.max(mon_l)).max(0);
            let inter_h = (win_b.min(mon_b) - win_t.max(mon_t)).max(0);
            let inter_area = inter_w * inter_h;
            let win_area = win_w * win_h;
            let mon_area = (m.width as i128) * (m.height as i128);
            let threshold_base = win_area.min(mon_area);
            threshold_base > 0 && inter_area * 4 >= threshold_base
        });

        if intersects_valid_monitor {
            return clamped;
        }
    }

    let primary = monitors
        .iter()
        .find(|m| m.is_primary && m.width > 0 && m.height > 0)
        .or_else(|| monitors.iter().find(|m| m.width > 0 && m.height > 0))
        .unwrap_or(&monitors[0]);

    let scale = normalized_scale(primary.scale_factor);
    let primary_logical_w = ((primary.width as f64) / scale).floor().max(1.0) as u32;
    let primary_logical_h = ((primary.height as f64) / scale).floor().max(1.0) as u32;
    let width = if primary_logical_w >= 800 {
        clamped.width.clamp(800, primary_logical_w)
    } else {
        primary_logical_w.max(1)
    };
    let height = if primary_logical_h >= 560 {
        clamped.height.clamp(560, primary_logical_h)
    } else {
        primary_logical_h.max(1)
    };

    let win_phys_w = ((width as f64) * scale).round() as i64;
    let win_phys_h = ((height as f64) * scale).round() as i64;
    let centered_x = primary.x as i64 + ((primary.width as i64 - win_phys_w).max(0) / 2);
    let centered_y = primary.y as i64 + ((primary.height as i64 - win_phys_h).max(0) / 2);

    WindowState {
        width,
        height,
        x: Some(centered_x.clamp(i32::MIN as i64, i32::MAX as i64) as i32),
        y: Some(centered_y.clamp(i32::MIN as i64, i32::MAX as i64) as i32),
        maximized: clamped.maximized,
    }
}

fn collect_window_monitors(win: &tauri::WebviewWindow) -> Vec<MonitorBounds> {
    let primary = win.primary_monitor().ok().flatten();
    let primary_key = primary.as_ref().map(|m| (*m.position(), *m.size()));
    let Ok(available) = win.available_monitors() else {
        return primary
            .into_iter()
            .map(|m| MonitorBounds {
                x: m.position().x,
                y: m.position().y,
                width: m.size().width,
                height: m.size().height,
                scale_factor: m.scale_factor(),
                is_primary: true,
            })
            .collect();
    };
    available
        .into_iter()
        .map(|m| {
            let pos = *m.position();
            let size = *m.size();
            MonitorBounds {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                scale_factor: m.scale_factor(),
                is_primary: primary_key == Some((pos, size)),
            }
        })
        .collect()
}

fn capture_window_state(win: &tauri::WebviewWindow) -> Option<WindowState> {
    if win.is_minimized().unwrap_or(false) {
        return None;
    }
    let size = win.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let scale = normalized_scale(win.scale_factor().unwrap_or(1.0));
    let maximized = win.is_maximized().unwrap_or(false);
    let pos = win.outer_position().ok();
    Some(WindowState {
        width: ((size.width as f64) / scale).round() as u32,
        height: ((size.height as f64) / scale).round() as u32,
        x: pos.map(|p| p.x),
        y: pos.map(|p| p.y),
        maximized,
    })
}

fn persist_window_state_now(win: &tauri::WebviewWindow) {
    if let Some(state) = capture_window_state(win) {
        let _ = save_window_state_to(&resolve_v4_home(), state);
    }
}

struct WindowStateDebouncer {
    seq: AtomicU64,
    pending: AtomicBool,
}

impl WindowStateDebouncer {
    fn new() -> Self {
        Self {
            seq: AtomicU64::new(0),
            pending: AtomicBool::new(false),
        }
    }

    fn cancel_pending(&self) {
        self.seq.fetch_add(1, Ordering::AcqRel);
    }

    fn schedule(self: &Arc<Self>, win: &tauri::WebviewWindow) {
        self.seq.fetch_add(1, Ordering::AcqRel);
        if self
            .pending
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let debouncer = Arc::clone(self);
        let win_clone = win.clone();
        std::thread::spawn(move || loop {
            let observed = debouncer.seq.load(Ordering::Acquire);
            std::thread::sleep(Duration::from_millis(400));
            if debouncer.seq.load(Ordering::Acquire) == observed {
                debouncer.pending.store(false, Ordering::Release);
                if debouncer.seq.load(Ordering::Acquire) != observed
                    && debouncer
                        .pending
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                {
                    continue;
                }
                persist_window_state_now(&win_clone);
                break;
            }
        });
    }
}

pub fn load_window_state_from(data_dir: &Path) -> Option<WindowState> {
    let path = data_dir.join("window-state.json");
    let meta = fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<WindowState>(&raw).ok()?;
    Some(clamp_window_state(parsed))
}

pub fn save_window_state_to(data_dir: &Path, state: WindowState) -> Result<(), String> {
    ensure_safe_state_dir(data_dir, "window state dir")?;
    let clamped = clamp_window_state(state);
    let path = data_dir.join("window-state.json");
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(format!(
                "Refusing to overwrite symlink or directory at {}",
                path.display()
            ));
        }
    }
    let serialized = serde_json::to_string_pretty(&clamped)
        .map_err(|e| format!("Failed serializing window state: {e}"))?;
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = data_dir.join(format!("window-state.{}.{seq}.tmp", std::process::id()));
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| format!("Failed creating temp window state: {e}"))?;
    file.write_all(serialized.as_bytes())
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.flush())
        .map_err(|e| format!("Failed writing temp window state: {e}"))?;
    #[cfg(unix)]
    {
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    drop(file);
    fs::rename(&tmp_path, &path).map_err(|e| format!("Failed replacing window state: {e}"))?;
    Ok(())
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

fn validate_session_segment(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn validate_plugin_route_key(key: &str) -> bool {
    if key.is_empty()
        || key.len() > 160
        || key.starts_with('/')
        || key.ends_with('/')
        || key.contains("..")
        || key.contains('\\')
        || key.contains('?')
        || key.contains('#')
    {
        return false;
    }
    let segments: Vec<&str> = key.split('/').collect();
    if segments.is_empty() || segments.len() > 2 {
        return false;
    }
    segments.into_iter().all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    })
}

fn validate_host_subroute(sub: &str) -> Result<String, String> {
    let trimmed = sub.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    match trimmed {
        "chat" | "work" | "library" | "personal" | "places" | "phone" | "settings" | "plugins" => {
            Ok(format!("/{trimmed}"))
        }
        _ => {
            if let Some(sid) = trimmed.strip_prefix("session/") {
                if validate_session_segment(sid) {
                    return Ok(format!("/session/{sid}"));
                }
            }
            if let Some(pkey) = trimmed.strip_prefix("plugins/") {
                if validate_plugin_route_key(pkey) {
                    return Ok(format!("/plugins/{pkey}"));
                }
            }
            Err(format!("Unsupported host subroute: {trimmed}"))
        }
    }
}

fn validate_host_route_tail(tail: &str) -> Result<String, String> {
    if tail.is_empty()
        || tail.chars().any(|c| c.is_control() || c.is_whitespace())
        || tail.contains('?')
        || tail.contains('#')
        || tail.contains('\\')
    {
        return Err("Host route contains disallowed characters".to_string());
    }
    let trimmed = tail.trim_end_matches('/');
    let (host_id, subroute) = match trimmed.split_once('/') {
        Some((id, rest)) => (id, rest),
        None => (trimmed, ""),
    };
    if !is_valid_safe_host_id(host_id) {
        return Err(format!("Invalid host route id: {host_id}"));
    }
    let suffix = validate_host_subroute(subroute)?;
    Ok(format!("index.html#/host/{host_id}{suffix}"))
}

/// Validate an allowlisted internal destination route for opening a secondary GoodVibes window.
pub fn validate_window_route(route: Option<&str>) -> Result<String, String> {
    let raw = route.map(str::trim).unwrap_or("");
    if raw.chars().any(|c| c.is_control()) {
        return Err("Desktop window route contains control characters".to_string());
    }
    match raw {
        "" | "#/chat" | "/chat" | "index.html" => Ok("index.html#/chat".to_string()),
        "#/work" | "/work" => Ok("index.html#/work".to_string()),
        "#/library" | "/library" => Ok("index.html#/library".to_string()),
        "#/personal" | "/personal" => Ok("index.html#/personal".to_string()),
        "#/places" | "/places" => Ok("index.html#/places".to_string()),
        "#/phone" | "/phone" => Ok("index.html#/phone".to_string()),
        "#/settings" | "/settings" => Ok("index.html#/settings".to_string()),
        "#/plugins" | "/plugins" => Ok("index.html#/plugins".to_string()),
        _ => {
            if let Some(id) = raw
                .strip_prefix("#/session/")
                .or_else(|| raw.strip_prefix("/session/"))
            {
                if validate_session_segment(id) {
                    return Ok(format!("index.html#/session/{id}"));
                }
            }
            if let Some(pkey) = raw
                .strip_prefix("#/plugins/")
                .or_else(|| raw.strip_prefix("/plugins/"))
            {
                if validate_plugin_route_key(pkey) {
                    return Ok(format!("index.html#/plugins/{pkey}"));
                }
            }
            if let Some(host_tail) = raw
                .strip_prefix("#/host/")
                .or_else(|| raw.strip_prefix("/host/"))
            {
                return validate_host_route_tail(host_tail);
            }
            Err("Unsupported desktop window route".to_string())
        }
    }
}

/// Strictly map a `goodvibes://` deep-link URL to an allowlisted internal hash route.
pub fn parse_deep_link_route(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Deep link contains disallowed control characters".to_string());
    }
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
        "plugins" => Ok("index.html#/plugins".to_string()),
        _ => {
            if let Some(id) = host_or_path.strip_prefix("session/") {
                if validate_session_segment(id) {
                    return Ok(format!("index.html#/session/{id}"));
                }
            }
            if let Some(pkey) = host_or_path.strip_prefix("plugins/") {
                if validate_plugin_route_key(pkey) {
                    return Ok(format!("index.html#/plugins/{pkey}"));
                }
            }
            if let Some(host_tail) = host_or_path.strip_prefix("host/") {
                return validate_host_route_tail(host_tail);
            }
            Err(format!("Unsupported goodvibes:// deep-link target: {host_or_path}"))
        }
    }
}

#[tauri::command]
fn take_pending_deep_link(state: tauri::State<'_, PendingDeepLink>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

fn active_host_window_title() -> String {
    let store = load_desktop_hosts_from(&resolve_v4_home());
    store
        .hosts
        .iter()
        .find(|h| h.id == store.active_host_id)
        .map(format_desktop_window_title)
        .unwrap_or_else(|| "GoodVibes".to_string())
}

fn cleanup_window_zoom_state(app: &tauri::AppHandle, label: &str) {
    if let Ok(mut map) = app.state::<WindowZoomState>().0.lock() {
        map.remove(label);
    }
}

fn build_new_window(app: &tauri::AppHandle, route: Option<&str>) -> Result<String, String> {
    let safe_route = validate_window_route(route)?;
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("goodvibes-win-{seq}");
    let url = WebviewUrl::App(PathBuf::from(safe_route));
    let title = active_host_window_title();
    let win = WebviewWindowBuilder::new(app, &label, url)
        .title(&title)
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 580.0)
        .build()
        .map_err(|e| format!("Failed to open new window: {e}"))?;
    let app_handle = app.clone();
    let win_label = label.clone();
    win.on_window_event(move |ev| {
        if matches!(ev, tauri::WindowEvent::Destroyed) {
            cleanup_window_zoom_state(&app_handle, &win_label);
        }
    });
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

fn focused_or_primary_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let windows = app.webview_windows();
    for win in windows.values() {
        if win.is_focused().unwrap_or(false) {
            return Some(win.clone());
        }
    }
    find_primary_window(app)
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

fn escape_js_json_literal(json: &str) -> String {
    json.replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn emit_webview_app_event<T: Serialize>(app: &tauri::AppHandle, event_name: &str, payload: &T) {
    let _ = app.emit(event_name, payload);
    if let (Ok(js_name), Ok(raw_detail)) = (
        serde_json::to_string(event_name),
        serde_json::to_string(payload),
    ) {
        let js_detail = escape_js_json_literal(&raw_detail);
        let script = format!(
            "window.dispatchEvent(new CustomEvent({js_name}, {{ detail: {js_detail} }}));"
        );
        for win in app.webview_windows().values() {
            let _ = win.eval(&script);
        }
    }
}

fn emit_webview_window_event(win: &tauri::WebviewWindow, event_name: &str) {
    let _ = win.emit(event_name, ());
    if let Ok(js_name) = serde_json::to_string(event_name) {
        let _ = win.eval(format!(
            "window.dispatchEvent(new CustomEvent({js_name}));"
        ));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoomAction {
    In,
    Out,
    Reset,
}

/// Compute the next clamped webview zoom scale factor, rounded to 2 decimals to avoid float drift.
pub fn step_zoom_level(current: f64, action: ZoomAction) -> f64 {
    let base = if current.is_finite() && current > 0.0 {
        current
    } else {
        1.0
    };
    let next = match action {
        ZoomAction::In => base + WINDOW_ZOOM_STEP,
        ZoomAction::Out => base - WINDOW_ZOOM_STEP,
        ZoomAction::Reset => 1.0,
    };
    let clamped = next.clamp(WINDOW_ZOOM_MIN, WINDOW_ZOOM_MAX);
    (clamped * 100.0).round() / 100.0
}

fn apply_window_zoom(app: &tauri::AppHandle, win: &tauri::WebviewWindow, action: ZoomAction) {
    let label = win.label().to_string();
    let next_zoom = if let Ok(mut map) = app.state::<WindowZoomState>().0.lock() {
        let current = map.get(&label).copied().unwrap_or(1.0);
        let next = step_zoom_level(current, action);
        map.insert(label, next);
        next
    } else {
        step_zoom_level(1.0, action)
    };
    let _ = win.set_zoom(next_zoom);
}

fn extract_host_id_from_hash_route(hash_route: &str) -> Option<&str> {
    let tail = hash_route.strip_prefix("#/host/")?;
    let host_id = tail.split('/').next()?;
    if is_valid_safe_host_id(host_id) {
        Some(host_id)
    } else {
        None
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
    if let Some(host_id) = extract_host_id_from_hash_route(hash_route) {
        let _ = apply_desktop_host_switch(app, host_id).or_else(|_| {
            let payload = SwitchHostPayload {
                host_id: host_id.to_string(),
            };
            emit_webview_app_event(app, "goodvibes:switch-host", &payload);
            Ok::<DesktopHostProfile, String>(DesktopHostProfile {
                id: host_id.to_string(),
                label: host_id.to_string(),
                url: "http://127.0.0.1:4878".to_string(),
                relay_url: None,
                route_tier: "local".to_string(),
                is_default: false,
            })
        });
    }
}

fn dispatch_runtime_deep_link(app: &tauri::AppHandle, hash_route: String) {
    if let Some(win) = find_primary_window(app) {
        deliver_deep_link_to_window(app, &win, &hash_route);
    } else if SETUP_COMPLETE.load(Ordering::Acquire) {
        let handle = app.clone();
        std::thread::spawn(move || {
            let _ = build_new_window(&handle, Some(&hash_route));
        });
    } else if let Ok(mut pending) = app.state::<PendingDeepLink>().0.lock() {
        *pending = Some(hash_route);
    }
}

#[tauri::command]
async fn open_deep_link(app: tauri::AppHandle, url: String) -> Result<String, String> {
    let route = parse_deep_link_route(&url)?;
    let hash_route = route.trim_start_matches("index.html").to_string();
    if let Some(win) = find_primary_window(&app) {
        deliver_deep_link_to_window(&app, &win, &hash_route);
        return Ok(hash_route);
    }
    let route_for_window = hash_route.clone();
    tauri::async_runtime::spawn_blocking(move || build_new_window(&app, Some(&route_for_window)))
        .await
        .map_err(|e| format!("Failed to join new window task: {e}"))??;
    Ok(hash_route)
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

/// Canonical path to the desktop-managed local daemon boot diagnostics log.
pub fn daemon_boot_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("desktop-daemon-boot.log")
}

/// Ensure `<data_dir>/logs/desktop-daemon-boot.log` exists with owner-only permissions
/// (`0700` dir / `0600` file on Unix), rotating to `.log.1` when the current file reaches 1 MiB.
/// Refuses symlinks or non-regular files at `logs/`, `desktop-daemon-boot.log`, and `.log.1`.
pub fn prepare_daemon_boot_log(data_dir: &Path) -> Result<(PathBuf, fs::File), String> {
    ensure_safe_state_dir(data_dir, "daemon state dir")?;
    let logs_dir = data_dir.join("logs");
    ensure_safe_state_dir(&logs_dir, "daemon logs dir")?;
    let log_path = daemon_boot_log_path(data_dir);
    let existing_meta = match fs::symlink_metadata(&log_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "Refusing symlink or non-regular daemon boot log: {}",
                    log_path.display()
                ));
            }
            Some(meta)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(format!(
                "Failed inspecting daemon boot log {}: {err}",
                log_path.display()
            ));
        }
    };
    if let Some(meta) = existing_meta {
        if meta.len() >= DAEMON_BOOT_LOG_MAX_BYTES {
            let rotated = logs_dir.join("desktop-daemon-boot.log.1");
            if let Ok(rot_meta) = fs::symlink_metadata(&rotated) {
                if rot_meta.file_type().is_symlink() || rot_meta.is_dir() {
                    return Err(format!(
                        "Refusing symlink or directory at rotated daemon boot log: {}",
                        rotated.display()
                    ));
                }
            }
            let _ = fs::rename(&log_path, &rotated);
            #[cfg(unix)]
            {
                if let Ok(rot_meta) = fs::symlink_metadata(&rotated) {
                    if !rot_meta.file_type().is_symlink() && rot_meta.is_file() {
                        let _ = fs::set_permissions(&rotated, fs::Permissions::from_mode(0o600));
                    }
                }
            }
        }
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let file = opts
        .open(&log_path)
        .map_err(|e| format!("Failed opening daemon boot log {}: {e}", log_path.display()))?;
    let post_link_meta = fs::symlink_metadata(&log_path)
        .map_err(|e| format!("Failed verifying daemon boot log {}: {e}", log_path.display()))?;
    let file_meta = file
        .metadata()
        .map_err(|e| format!("Failed stating opened daemon boot log {}: {e}", log_path.display()))?;
    if post_link_meta.file_type().is_symlink() || !post_link_meta.is_file() || !file_meta.is_file()
    {
        return Err(format!(
            "Refusing symlink or non-regular daemon boot log: {}",
            log_path.display()
        ));
    }
    #[cfg(unix)]
    {
        if file_meta.dev() != post_link_meta.dev() || file_meta.ino() != post_link_meta.ino() {
            return Err(format!(
                "Refusing daemon boot log whose path changed during open: {}",
                log_path.display()
            ));
        }
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    Ok((log_path, file))
}

fn append_daemon_boot_log_line(data_dir: &Path, line: &str) {
    if let Ok((_, mut file)) = prepare_daemon_boot_log(data_dir) {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{ts}] {line}");
    }
}

/// Read up to the last `max_lines` lines from `<data_dir>/logs/desktop-daemon-boot.log`
/// (bounded to the trailing 16 KiB so large logs never allocate excessively).
/// Refuses symlinks or non-regular files at `logs/` or `desktop-daemon-boot.log`.
pub fn read_daemon_boot_log_tail(data_dir: &Path, max_lines: usize) -> Vec<String> {
    let Ok(root_meta) = fs::symlink_metadata(data_dir) else {
        return Vec::new();
    };
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Vec::new();
    }
    let logs_dir = data_dir.join("logs");
    let Ok(dir_meta) = fs::symlink_metadata(&logs_dir) else {
        return Vec::new();
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Vec::new();
    }
    let path = daemon_boot_log_path(data_dir);
    let Ok(link_meta) = fs::symlink_metadata(&path) else {
        return Vec::new();
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Vec::new();
    }
    let Ok(mut file) = fs::File::open(&path) else {
        return Vec::new();
    };
    let Ok(file_meta) = file.metadata() else {
        return Vec::new();
    };
    if !file_meta.is_file() {
        return Vec::new();
    }
    #[cfg(unix)]
    {
        if file_meta.dev() != link_meta.dev() || file_meta.ino() != link_meta.ino() {
            return Vec::new();
        }
    }
    let len = file_meta.len();
    if len == 0 || max_lines == 0 {
        return Vec::new();
    }
    let start = len.saturating_sub(DAEMON_BOOT_LOG_TAIL_BYTES);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if file.take(DAEMON_BOOT_LOG_TAIL_BYTES).read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect();
    if start > 0 && !lines.is_empty() {
        // Drop potentially partial first line when seeking mid-file.
        lines.remove(0);
    }
    if lines.len() > max_lines {
        let keep_from = lines.len() - max_lines;
        lines.drain(..keep_from);
    }
    lines
}

/// Collect a point-in-time snapshot of local daemon boot diagnostics for `data_dir`.
pub fn collect_daemon_boot_diagnostics_in(
    data_dir: &Path,
    last_error: Option<String>,
) -> DaemonBootDiagnostics {
    let daemon_alive = resolve_daemon_discovery(data_dir)
        .ok()
        .filter(is_daemon_reachable)
        .is_some();
    DaemonBootDiagnostics {
        log_path: daemon_boot_log_path(data_dir).display().to_string(),
        last_error,
        tail_lines: read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES),
        daemon_alive,
    }
}

fn spawn_daemon_with_log(cmd: &mut Command, data_dir: &Path, label: &str) -> Result<u32, String> {
    let (_, mut log_file) = prepare_daemon_boot_log(data_dir)?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(log_file, "[{ts}] Launching local daemon: {label}");
    let stderr_file = log_file
        .try_clone()
        .map_err(|e| format!("Failed cloning daemon boot log handle: {e}"))?;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .map_err(|e| format!("Failed to spawn {label}: {e}"))?;
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}

fn start_local_daemon_blocking_in(data_dir: &Path) -> Result<String, String> {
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
        let label = if needs_daemon_arg {
            format!("{} daemon", bin.display())
        } else {
            bin.display().to_string()
        };
        if let Ok(pid) = spawn_daemon_with_log(&mut cmd, data_dir, &label) {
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
            let label = format!("{} {}", bun.display(), entry.display());
            if let Ok(pid) = spawn_daemon_with_log(&mut cmd, data_dir, &label) {
                return Ok(format!("Started {} {} (pid {pid})", bun.display(), entry.display()));
            }
        }
    }

    let err = "Could not find `goodvibes-daemon` or `goodvibes` in sibling dir, ~/.goodvibes/bin, ~/.local/bin, or PATH".to_string();
    append_daemon_boot_log_line(data_dir, &format!("Boot error: {err}"));
    Err(err)
}

fn start_local_daemon_blocking() -> Result<String, String> {
    start_local_daemon_blocking_in(&resolve_v4_home())
}

fn set_last_boot_error(app: &tauri::AppHandle, err: Option<String>) {
    if let Ok(mut guard) = app.state::<DaemonBootTracker>().0.lock() {
        *guard = err;
    }
}

fn get_last_boot_error(app: &tauri::AppHandle) -> Option<String> {
    app.state::<DaemonBootTracker>()
        .0
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

fn ensure_local_daemon_and_notify(
    app: &tauri::AppHandle,
    data_dir: &Path,
    wait_attempts: usize,
) -> DaemonRestartResult {
    if let Ok(disc) = resolve_daemon_discovery(data_dir) {
        if is_daemon_reachable(&disc) {
            set_last_boot_error(app, None);
            let ready = DaemonReadyPayload {
                url: disc.url.clone(),
                ws_url: disc.ws_url.clone(),
            };
            emit_webview_app_event(app, "goodvibes:daemon-ready", &ready);
            let diag = collect_daemon_boot_diagnostics_in(data_dir, None);
            return DaemonRestartResult {
                ok: true,
                message: format!("Local daemon is running at {}", disc.url),
                url: Some(disc.url),
                ws_url: Some(disc.ws_url),
                log_path: diag.log_path,
                last_error: diag.last_error,
                tail_lines: diag.tail_lines,
                daemon_alive: true,
            };
        }
    }

    let spawn_msg = match start_local_daemon_blocking_in(data_dir) {
        Ok(msg) => msg,
        Err(err) => {
            set_last_boot_error(app, Some(err.clone()));
            let tail_lines = read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES);
            let payload = DaemonBootErrorPayload {
                message: err.clone(),
                log_tail: tail_lines.join("\n"),
            };
            emit_webview_app_event(app, "goodvibes:daemon-boot-error", &payload);
            return DaemonRestartResult {
                ok: false,
                message: err.clone(),
                url: None,
                ws_url: None,
                log_path: daemon_boot_log_path(data_dir).display().to_string(),
                last_error: Some(err),
                tail_lines,
                daemon_alive: false,
            };
        }
    };

    for _ in 0..wait_attempts {
        if let Ok(disc) = resolve_daemon_discovery(data_dir) {
            if is_daemon_reachable(&disc) {
                set_last_boot_error(app, None);
                let ready = DaemonReadyPayload {
                    url: disc.url.clone(),
                    ws_url: disc.ws_url.clone(),
                };
                emit_webview_app_event(app, "goodvibes:daemon-ready", &ready);
                let tail_lines = read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES);
                return DaemonRestartResult {
                    ok: true,
                    message: spawn_msg,
                    url: Some(disc.url),
                    ws_url: Some(disc.ws_url),
                    log_path: daemon_boot_log_path(data_dir).display().to_string(),
                    last_error: None,
                    tail_lines,
                    daemon_alive: true,
                };
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    let err = format!(
        "Local daemon process was started ({spawn_msg}) but did not become reachable. Inspect {}",
        daemon_boot_log_path(data_dir).display()
    );
    append_daemon_boot_log_line(data_dir, &format!("Boot timeout: {err}"));
    set_last_boot_error(app, Some(err.clone()));
    let tail_lines = read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES);
    let payload = DaemonBootErrorPayload {
        message: err.clone(),
        log_tail: tail_lines.join("\n"),
    };
    emit_webview_app_event(app, "goodvibes:daemon-boot-error", &payload);
    DaemonRestartResult {
        ok: false,
        message: err.clone(),
        url: None,
        ws_url: None,
        log_path: daemon_boot_log_path(data_dir).display().to_string(),
        last_error: Some(err),
        tail_lines,
        daemon_alive: false,
    }
}

#[tauri::command]
async fn start_local_daemon() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(start_local_daemon_blocking)
        .await
        .map_err(|e| format!("Failed to join daemon start task: {e}"))?
}

#[tauri::command]
async fn get_daemon_boot_diagnostics(app: tauri::AppHandle) -> Result<DaemonBootDiagnostics, String> {
    let last_error = get_last_boot_error(&app);
    tauri::async_runtime::spawn_blocking(move || {
        collect_daemon_boot_diagnostics_in(&resolve_v4_home(), last_error)
    })
    .await
    .map_err(|e| format!("Failed to join daemon boot diagnostics task: {e}"))
}

#[cfg(unix)]
fn send_posix_signal(pid: u32, sig: i32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(raw_pid) = i32::try_from(pid) else {
        return false;
    };
    if raw_pid <= 0 {
        return false;
    }
    // SAFETY: Caller has verified `pid` is a live user-owned daemon PID distinct from self.
    unsafe { kill(raw_pid, sig) == 0 }
}

/// Terminate the currently discovered live local daemon PID (SIGTERM -> wait -> SIGKILL / taskkill)
/// so `restart_local_daemon` actually restarts a running daemon instead of returning a no-op.
pub fn terminate_live_local_daemon_in(data_dir: &Path) -> Result<Option<u32>, String> {
    let Ok(disc) = resolve_daemon_discovery(data_dir) else {
        return Ok(None);
    };
    let pid = disc.pid;
    if pid == 0 || pid == std::process::id() || !is_daemon_pid_alive(pid) {
        return Ok(None);
    }
    append_daemon_boot_log_line(
        data_dir,
        &format!("Stopping existing local daemon pid {pid} before restart"),
    );

    #[cfg(unix)]
    {
        let _ = send_posix_signal(pid, 15); // SIGTERM
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string()])
            .output();
    }

    for _ in 0..30 {
        if !is_daemon_pid_alive(pid) && !is_daemon_reachable(&disc) {
            return Ok(Some(pid));
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    append_daemon_boot_log_line(
        data_dir,
        &format!("Local daemon pid {pid} did not exit after SIGTERM; escalating to force kill"),
    );
    #[cfg(unix)]
    {
        let _ = send_posix_signal(pid, 9); // SIGKILL
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .output();
    }

    for _ in 0..15 {
        if !is_daemon_pid_alive(pid) && !is_daemon_reachable(&disc) {
            return Ok(Some(pid));
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    Err(format!(
        "Timed out waiting for local daemon pid {pid} to stop before restart"
    ))
}

fn restart_local_daemon_and_notify(
    app: &tauri::AppHandle,
    data_dir: &Path,
    wait_attempts: usize,
) -> DaemonRestartResult {
    if let Err(err) = terminate_live_local_daemon_in(data_dir) {
        append_daemon_boot_log_line(data_dir, &format!("Restart stop error: {err}"));
        set_last_boot_error(app, Some(err.clone()));
        let tail_lines = read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES);
        let payload = DaemonBootErrorPayload {
            message: err.clone(),
            log_tail: tail_lines.join("\n"),
        };
        emit_webview_app_event(app, "goodvibes:daemon-boot-error", &payload);
        return DaemonRestartResult {
            ok: false,
            message: err.clone(),
            url: None,
            ws_url: None,
            log_path: daemon_boot_log_path(data_dir).display().to_string(),
            last_error: Some(err),
            tail_lines,
            daemon_alive: true,
        };
    }
    ensure_local_daemon_and_notify(app, data_dir, wait_attempts)
}

#[tauri::command]
async fn restart_local_daemon(app: tauri::AppHandle) -> Result<DaemonRestartResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        restart_local_daemon_and_notify(&app, &resolve_v4_home(), 25)
    })
    .await
    .map_err(|e| format!("Failed to join daemon restart task: {e}"))
}

fn build_hosts_submenu(
    app: &tauri::AppHandle,
    store: &DesktopHostsStore,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    let mut sub = SubmenuBuilder::new(app, "Hosts");
    for host in &store.hosts {
        let marker = if host.id == store.active_host_id { "● " } else { "  " };
        let title = format!("{marker}{} [{}]", host.label, host.route_tier);
        let item_id = format!("{HOST_MENU_ITEM_PREFIX}{}", host.id);
        let item = MenuItemBuilder::with_id(item_id, title).build(app)?;
        sub = sub.item(&item);
    }
    sub.build()
}

fn build_app_menu(
    app: &tauri::AppHandle,
    store: &DesktopHostsStore,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let app_menu = SubmenuBuilder::new(app, "GoodVibes")
        .item(
            &MenuItemBuilder::with_id("new-window", "New Window")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("open-settings", "Settings...")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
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
    let hosts_menu = build_hosts_submenu(app, store)?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .item(
            &MenuItemBuilder::with_id("view-reload", "Reload")
                .accelerator("CmdOrCtrl+R")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("toggle-inspector", "Toggle Inspector")
                .accelerator("CmdOrCtrl+J")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("zoom-in", "Zoom In")
                .accelerator("CmdOrCtrl+=")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("zoom-out", "Zoom Out")
                .accelerator("CmdOrCtrl+-")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("zoom-reset", "Reset Zoom")
                .accelerator("CmdOrCtrl+0")
                .build(app)?,
        )
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &hosts_menu, &view_menu])
        .build()
}

fn build_tray_menu(
    app: &tauri::AppHandle,
    store: &DesktopHostsStore,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let hosts_menu = build_hosts_submenu(app, store)?;
    MenuBuilder::new(app)
        .item(&MenuItemBuilder::with_id("tray-show", "Show GoodVibes").build(app)?)
        .item(&MenuItemBuilder::with_id("new-window", "New Window").build(app)?)
        .separator()
        .item(&hosts_menu)
        .separator()
        .item(&MenuItemBuilder::with_id("tray-quit", "Quit").build(app)?)
        .build()
}

fn refresh_desktop_host_menus(app: &tauri::AppHandle, store: &DesktopHostsStore) {
    if let Ok(menu) = build_app_menu(app, store) {
        let _ = app.set_menu(menu);
    }
    if let Some(tray) = app.tray_by_id("goodvibes-tray") {
        if let Ok(tray_menu) = build_tray_menu(app, store) {
            let _ = tray.set_menu(Some(tray_menu));
        }
    }
}

fn update_window_titles_for_host(app: &tauri::AppHandle, profile: &DesktopHostProfile) {
    let title = format_desktop_window_title(profile);
    for win in app.webview_windows().values() {
        let _ = win.set_title(&title);
    }
}

fn apply_desktop_host_switch(
    app: &tauri::AppHandle,
    host_id: &str,
) -> Result<DesktopHostProfile, String> {
    let (store, profile) = switch_desktop_host_in(&resolve_v4_home(), host_id)?;
    refresh_desktop_host_menus(app, &store);
    update_window_titles_for_host(app, &profile);
    let payload = SwitchHostPayload {
        host_id: profile.id.clone(),
    };
    emit_webview_app_event(app, "goodvibes:switch-host", &payload);
    Ok(profile)
}

#[tauri::command]
fn list_desktop_hosts() -> DesktopHostsStore {
    load_desktop_hosts_from(&resolve_v4_home())
}

#[tauri::command]
fn save_desktop_host(
    app: tauri::AppHandle,
    host: DesktopHostProfile,
) -> Result<DesktopHostsStore, String> {
    let store = save_desktop_host_in(&resolve_v4_home(), host)?;
    refresh_desktop_host_menus(&app, &store);
    if let Some(active) = store.hosts.iter().find(|h| h.id == store.active_host_id) {
        update_window_titles_for_host(&app, active);
    }
    Ok(store)
}

#[tauri::command]
fn switch_desktop_host(
    app: tauri::AppHandle,
    host_id: String,
) -> Result<DesktopHostProfile, String> {
    apply_desktop_host_switch(&app, &host_id)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SingleInstanceMessage {
    Focus,
    DeepLink(String),
}

/// Encode a single-instance handoff line (`FOCUS\n` or `ROUTE:<hash_route>\n`).
pub fn encode_single_instance_message(msg: &SingleInstanceMessage) -> String {
    match msg {
        SingleInstanceMessage::Focus => "FOCUS\n".to_string(),
        SingleInstanceMessage::DeepLink(route) => format!("ROUTE:{route}\n"),
    }
}

/// Strictly decode and re-validate a single-instance IPC message received from a secondary process.
pub fn decode_single_instance_message(raw: &str) -> Option<SingleInstanceMessage> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return None;
    }
    if trimmed == "FOCUS" {
        return Some(SingleInstanceMessage::Focus);
    }
    if let Some(route) = trimmed.strip_prefix("ROUTE:") {
        let validated = validate_window_route(Some(route)).ok()?;
        let hash_route = validated.trim_start_matches("index.html").to_string();
        return Some(SingleInstanceMessage::DeepLink(hash_route));
    }
    if trimmed.starts_with("goodvibes://") {
        let validated = parse_deep_link_route(trimmed).ok()?;
        let hash_route = validated.trim_start_matches("index.html").to_string();
        return Some(SingleInstanceMessage::DeepLink(hash_route));
    }
    None
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub enum SingleInstanceAcquire {
    Primary(SingleInstanceListener),
    SecondaryNotified,
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub struct SingleInstanceListener {
    listener: std::os::unix::net::UnixListener,
    sock_path: PathBuf,
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub struct SingleInstanceHandle {
    sock_path: PathBuf,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
impl SingleInstanceHandle {
    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = std::os::unix::net::UnixStream::connect(&self.sock_path);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
        let _ = fs::remove_file(&self.sock_path);
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
impl Drop for SingleInstanceHandle {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
impl SingleInstanceListener {
    pub fn spawn_dispatch<F>(self, mut on_message: F) -> SingleInstanceHandle
    where
        F: FnMut(SingleInstanceMessage) + Send + 'static,
    {
        use std::io::BufRead;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let listener = self.listener;
        let sock_path = self.sock_path.clone();
        let join = std::thread::spawn(move || {
            for incoming in listener.incoming() {
                if stop_clone.load(Ordering::Acquire) {
                    break;
                }
                let Ok(mut stream) = incoming else {
                    continue;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                let mut reader = std::io::BufReader::new(Read::by_ref(&mut stream).take(512));
                let mut line = String::new();
                if reader.read_line(&mut line).is_ok() {
                    if let Some(msg) = decode_single_instance_message(&line) {
                        on_message(msg);
                        let _ = stream.write_all(b"OK\n");
                    } else {
                        let _ = stream.write_all(b"ERR\n");
                    }
                    let _ = stream.flush();
                }
            }
            let _ = fs::remove_file(&sock_path);
        });
        SingleInstanceHandle {
            sock_path: self.sock_path,
            stop,
            join: Some(join),
        }
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
fn notify_existing_unix_instance(
    sock_path: &Path,
    message: &SingleInstanceMessage,
) -> std::io::Result<()> {
    let mut stream = std::os::unix::net::UnixStream::connect(sock_path)?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let encoded = encode_single_instance_message(message);
    stream.write_all(encoded.as_bytes())?;
    stream.flush()?;
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let mut ack = [0u8; 16];
    let _ = stream.read(&mut ack);
    Ok(())
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub fn try_acquire_single_instance_in(
    data_dir: &Path,
    message: &SingleInstanceMessage,
) -> Result<SingleInstanceAcquire, String> {
    ensure_safe_state_dir(data_dir, "single-instance state dir")?;
    let sock_path = data_dir.join("desktop-instance.sock");

    if let Ok(meta) = fs::symlink_metadata(&sock_path) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(format!(
                "Refusing symlink or directory at single-instance socket path {}",
                sock_path.display()
            ));
        }
    }

    match notify_existing_unix_instance(&sock_path, message) {
        Ok(()) => return Ok(SingleInstanceAcquire::SecondaryNotified),
        Err(err) => match err.kind() {
            std::io::ErrorKind::NotFound => {}
            std::io::ErrorKind::ConnectionRefused => {
                // Clean stale socket ONLY when connect fails with ECONNREFUSED and entry is NOT a symlink/dir.
                if let Ok(meta) = fs::symlink_metadata(&sock_path) {
                    if meta.file_type().is_symlink() || meta.is_dir() {
                        return Err(format!(
                            "Refusing to remove symlink or directory at {}",
                            sock_path.display()
                        ));
                    }
                    let _ = fs::remove_file(&sock_path);
                }
            }
            _ => {
                return Err(format!(
                    "Single-instance socket check failed for {}: {err}",
                    sock_path.display()
                ));
            }
        },
    }

    match std::os::unix::net::UnixListener::bind(&sock_path) {
        Ok(listener) => {
            let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));
            Ok(SingleInstanceAcquire::Primary(SingleInstanceListener {
                listener,
                sock_path,
            }))
        }
        Err(bind_err) if bind_err.kind() == std::io::ErrorKind::AddrInUse => {
            // Another instance won the bind race — hand off to it.
            notify_existing_unix_instance(&sock_path, message)
                .map(|()| SingleInstanceAcquire::SecondaryNotified)
                .map_err(|e| format!("Failed notifying racing primary instance: {e}"))
        }
        Err(bind_err) => Err(format!(
            "Failed binding single-instance socket {}: {bind_err}",
            sock_path.display()
        )),
    }
}

#[cfg(windows)]
mod win_named_pipe {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    pub type Handle = isize;
    pub const INVALID_HANDLE_VALUE: Handle = -1;
    pub const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    pub const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
    pub const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    pub const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    pub const PIPE_WAIT: u32 = 0x0000_0000;
    pub const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
    pub const ERROR_PIPE_CONNECTED: u32 = 535;
    pub const ERROR_ACCESS_DENIED: u32 = 5;

    extern "system" {
        pub fn CreateNamedPipeW(
            lp_name: *const u16,
            dw_open_mode: u32,
            dw_pipe_mode: u32,
            n_max_instances: u32,
            n_out_buffer_size: u32,
            n_in_buffer_size: u32,
            n_default_time_out: u32,
            lp_security_attributes: *mut core::ffi::c_void,
        ) -> Handle;
        pub fn ConnectNamedPipe(h_named_pipe: Handle, lp_overlapped: *mut core::ffi::c_void) -> i32;
        pub fn ReadFile(
            h_file: Handle,
            lp_buffer: *mut u8,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut core::ffi::c_void,
        ) -> i32;
        pub fn WriteFile(
            h_file: Handle,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut core::ffi::c_void,
        ) -> i32;
        pub fn FlushFileBuffers(h_file: Handle) -> i32;
        pub fn DisconnectNamedPipe(h_named_pipe: Handle) -> i32;
        pub fn CloseHandle(h_object: Handle) -> i32;
        pub fn GetLastError() -> u32;
    }

    pub fn wide_nul(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    pub fn create_instance_pipe(pipe_path: &str, first_only: bool) -> Result<Handle, u32> {
        let name = wide_nul(pipe_path);
        let open_mode = PIPE_ACCESS_DUPLEX
            | if first_only {
                FILE_FLAG_FIRST_PIPE_INSTANCE
            } else {
                0
            };
        let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
        // SAFETY: `name` is NUL-terminated UTF-16 and `lp_security_attributes` is null.
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                open_mode,
                pipe_mode,
                16,
                1024,
                1024,
                500,
                ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            Err(unsafe { GetLastError() })
        } else {
            Ok(handle)
        }
    }
}

#[cfg(windows)]
fn windows_pipe_name_for(data_dir: &Path) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in data_dir.to_string_lossy().as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
    format!(r"\\.\pipe\goodvibes-v4-desktop-{hash:016x}")
}

#[cfg(windows)]
pub struct SingleInstanceListener {
    pipe_path: String,
    initial_handle: win_named_pipe::Handle,
}

#[cfg(windows)]
pub struct SingleInstanceHandle {
    pipe_path: String,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

#[cfg(windows)]
impl SingleInstanceHandle {
    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = OpenOptions::new().read(true).write(true).open(&self.pipe_path);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

#[cfg(windows)]
impl Drop for SingleInstanceHandle {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

#[cfg(windows)]
impl SingleInstanceListener {
    pub fn spawn_dispatch<F>(self, mut on_message: F) -> SingleInstanceHandle
    where
        F: FnMut(SingleInstanceMessage) + Send + 'static,
    {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let pipe_path = self.pipe_path.clone();
        let initial_handle = self.initial_handle;
        let join = std::thread::spawn(move || {
            let mut next_handle = Some(initial_handle);
            loop {
                if stop_clone.load(Ordering::Acquire) {
                    if let Some(h) = next_handle.take() {
                        unsafe {
                            let _ = win_named_pipe::CloseHandle(h);
                        }
                    }
                    break;
                }
                let handle = match next_handle.take() {
                    Some(h) => h,
                    None => match win_named_pipe::create_instance_pipe(&pipe_path, false) {
                        Ok(h) => h,
                        Err(_) => break,
                    },
                };
                // SAFETY: `handle` is a valid named pipe handle owned exclusively by this thread.
                let connected = unsafe {
                    let ok = win_named_pipe::ConnectNamedPipe(handle, std::ptr::null_mut());
                    ok != 0 || win_named_pipe::GetLastError() == win_named_pipe::ERROR_PIPE_CONNECTED
                };
                if connected && !stop_clone.load(Ordering::Acquire) {
                    let mut buf = [0u8; 512];
                    let mut read_len: u32 = 0;
                    let ok = unsafe {
                        win_named_pipe::ReadFile(
                            handle,
                            buf.as_mut_ptr(),
                            buf.len() as u32,
                            &mut read_len,
                            std::ptr::null_mut(),
                        )
                    };
                    if ok != 0 && read_len > 0 {
                        let line = String::from_utf8_lossy(&buf[..read_len as usize]);
                        let reply: &[u8] = if let Some(msg) = decode_single_instance_message(&line) {
                            on_message(msg);
                            b"OK\n"
                        } else {
                            b"ERR\n"
                        };
                        let mut written: u32 = 0;
                        unsafe {
                            let _ = win_named_pipe::WriteFile(
                                handle,
                                reply.as_ptr(),
                                reply.len() as u32,
                                &mut written,
                                std::ptr::null_mut(),
                            );
                            let _ = win_named_pipe::FlushFileBuffers(handle);
                        }
                    }
                }
                unsafe {
                    let _ = win_named_pipe::DisconnectNamedPipe(handle);
                    let _ = win_named_pipe::CloseHandle(handle);
                }
            }
        });
        SingleInstanceHandle {
            pipe_path: self.pipe_path,
            stop,
            join: Some(join),
        }
    }
}

#[cfg(windows)]
fn notify_existing_windows_instance(
    pipe_path: &str,
    message: &SingleInstanceMessage,
) -> std::io::Result<()> {
    let mut pipe = OpenOptions::new().read(true).write(true).open(pipe_path)?;
    let encoded = encode_single_instance_message(message);
    pipe.write_all(encoded.as_bytes())?;
    pipe.flush()?;
    let mut ack = [0u8; 16];
    let _ = pipe.read(&mut ack);
    Ok(())
}

#[cfg(windows)]
pub fn try_acquire_single_instance_in(
    data_dir: &Path,
    message: &SingleInstanceMessage,
) -> Result<SingleInstanceAcquire, String> {
    let pipe_path = windows_pipe_name_for(data_dir);
    if notify_existing_windows_instance(&pipe_path, message).is_ok() {
        return Ok(SingleInstanceAcquire::SecondaryNotified);
    }
    match win_named_pipe::create_instance_pipe(&pipe_path, true) {
        Ok(initial_handle) => Ok(SingleInstanceAcquire::Primary(SingleInstanceListener {
            pipe_path,
            initial_handle,
        })),
        Err(win_named_pipe::ERROR_ACCESS_DENIED) => {
            notify_existing_windows_instance(&pipe_path, message)
                .map(|()| SingleInstanceAcquire::SecondaryNotified)
                .map_err(|e| format!("Failed notifying existing Windows primary instance: {e}"))
        }
        Err(code) => Err(format!(
            "Failed creating Windows single-instance named pipe {pipe_path}: Win32 error {code}"
        )),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
struct SingleInstanceGuard(Mutex<Option<SingleInstanceHandle>>);

pub fn run() {
    let cold_deep_link = std::env::args()
        .skip(1)
        .find_map(|arg| parse_deep_link_route(&arg).ok())
        .map(|route| route.trim_start_matches("index.html").to_string());

    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let single_instance_listener = {
        let handoff_msg = match &cold_deep_link {
            Some(route) => SingleInstanceMessage::DeepLink(route.clone()),
            None => SingleInstanceMessage::Focus,
        };
        match try_acquire_single_instance_in(&resolve_v4_home(), &handoff_msg) {
            Ok(SingleInstanceAcquire::SecondaryNotified) => {
                std::process::exit(0);
            }
            Ok(SingleInstanceAcquire::Primary(listener)) => Some(listener),
            Err(_) => None,
        }
    };

    #[cfg_attr(any(target_os = "macos", target_os = "ios"), allow(unused_mut))]
    let mut builder = tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(cold_deep_link)))
        .manage(DaemonBootTracker(Mutex::new(None)))
        .manage(WindowZoomState(Mutex::new(HashMap::new())));

    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        builder = builder.manage(SingleInstanceGuard(Mutex::new(None)));
    }

    let app = builder
        .setup(move |app| {
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            if let Some(listener) = single_instance_listener {
                let app_handle = app.handle().clone();
                let handle = listener.spawn_dispatch(move |msg| match msg {
                    SingleInstanceMessage::Focus => show_or_open_window(&app_handle),
                    SingleInstanceMessage::DeepLink(hash_route) => {
                        dispatch_runtime_deep_link(&app_handle, hash_route);
                    }
                });
                if let Ok(mut guard) = app.state::<SingleInstanceGuard>().0.lock() {
                    *guard = Some(handle);
                }
            }

            // Auto-start local daemon on a background thread so UI creation never blocks on TCP health probes
            let no_autostart = std::env::var("GOODVIBES_NO_AUTOSTART_DAEMON")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            if !no_autostart {
                let app_handle = app.handle().clone();
                std::thread::spawn(move || {
                    let _ = ensure_local_daemon_and_notify(&app_handle, &resolve_v4_home(), 40);
                });
            }

            // Native App, Edit, Hosts & View Menus with standard accelerators aligned with WebUI shortcuts
            let initial_hosts = load_desktop_hosts_from(&resolve_v4_home());
            let menu = build_app_menu(app.handle(), &initial_hosts)?;
            let _ = app.set_menu(menu);
            app.on_menu_event(|app_handle, event| {
                let id = event.id().as_ref();
                if let Some(host_id) = id.strip_prefix(HOST_MENU_ITEM_PREFIX) {
                    let _ = apply_desktop_host_switch(app_handle, host_id);
                    show_or_open_window(app_handle);
                    return;
                }
                match id {
                "new-window" => {
                    let handle = app_handle.clone();
                    std::thread::spawn(move || {
                        let _ = build_new_window(&handle, None);
                    });
                }
                "open-settings" => {
                    if let Some(win) = focused_or_primary_window(app_handle) {
                        focus_window(&win);
                        emit_webview_window_event(&win, "goodvibes:open-settings");
                    } else {
                        let handle = app_handle.clone();
                        std::thread::spawn(move || {
                            let _ = build_new_window(&handle, Some("#/settings"));
                        });
                    }
                }
                "view-reload" => {
                    if let Some(win) = focused_or_primary_window(app_handle) {
                        let _ = win.reload();
                    }
                }
                "toggle-inspector" => {
                    if let Some(win) = focused_or_primary_window(app_handle) {
                        emit_webview_window_event(&win, "goodvibes:toggle-inspector");
                    }
                }
                "zoom-in" => {
                    if let Some(win) = focused_or_primary_window(app_handle) {
                        apply_window_zoom(app_handle, &win, ZoomAction::In);
                    }
                }
                "zoom-out" => {
                    if let Some(win) = focused_or_primary_window(app_handle) {
                        apply_window_zoom(app_handle, &win, ZoomAction::Out);
                    }
                }
                "zoom-reset" => {
                    if let Some(win) = focused_or_primary_window(app_handle) {
                        apply_window_zoom(app_handle, &win, ZoomAction::Reset);
                    }
                }
                "tray-show" => {
                    show_or_open_window(app_handle);
                }
                "tray-quit" => {
                    if let Some(win) = find_primary_window(app_handle) {
                        persist_window_state_now(&win);
                    }
                    app_handle.exit(0);
                }
                _ => {}
                }
            });

            // System Tray with Show / New Window / Hosts submenu / Quit actions
            if let Ok(tray_menu) = build_tray_menu(app.handle(), &initial_hosts) {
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
                if let Some(active_host) = initial_hosts
                    .hosts
                    .iter()
                    .find(|h| h.id == initial_hosts.active_host_id)
                {
                    let _ = win.set_title(&format_desktop_window_title(active_host));
                }
                if let Some(saved) = load_window_state_from(&resolve_v4_home()) {
                    let monitors = collect_window_monitors(&win);
                    let validated = clamp_window_state_to_monitors(saved, &monitors);
                    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                        validated.width as f64,
                        validated.height as f64,
                    )));
                    if let (Some(x), Some(y)) = (validated.x, validated.y) {
                        let _ = win.set_position(tauri::Position::Physical(
                            tauri::PhysicalPosition::new(x, y),
                        ));
                    }
                    if validated.maximized {
                        let _ = win.maximize();
                    }
                }
                // Reveal window only after geometry is validated and positioned (eliminates startup flash)
                let _ = win.show();
                let _ = win.set_focus();

                let win_clone = win.clone();
                let main_app_handle = app.handle().clone();
                let debouncer = Arc::new(WindowStateDebouncer::new());
                win.on_window_event(move |ev| match ev {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        debouncer.schedule(&win_clone);
                    }
                    tauri::WindowEvent::CloseRequested { .. } => {
                        debouncer.cancel_pending();
                        persist_window_state_now(&win_clone);
                    }
                    tauri::WindowEvent::Destroyed => {
                        cleanup_window_zoom_state(&main_app_handle, "main");
                    }
                    _ => {}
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
            get_daemon_boot_diagnostics,
            restart_local_daemon,
            list_desktop_hosts,
            save_desktop_host,
            switch_desktop_host,
        ])
        .build(tauri::generate_context!())
        .expect("error while building GoodVibes desktop");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { .. } = &event {
            if let Some(win) = find_primary_window(app_handle) {
                persist_window_state_now(&win);
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        if let tauri::RunEvent::Exit = &event {
            if let Ok(mut guard) = app_handle.state::<SingleInstanceGuard>().0.lock() {
                if let Some(handle) = guard.take() {
                    handle.stop();
                }
            }
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = event {
            for u in urls {
                if let Ok(route) = parse_deep_link_route(u.as_str()) {
                    let hash_route = route.trim_start_matches("index.html").to_string();
                    dispatch_runtime_deep_link(app_handle, hash_route);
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
        assert!(
            lib_src.contains("async fn get_daemon_boot_diagnostics("),
            "get_daemon_boot_diagnostics must be async so log/probe IO runs off the UI thread"
        );
        assert!(
            lib_src.contains("async fn restart_local_daemon("),
            "restart_local_daemon must be async so daemon launch/wait runs off the UI thread"
        );
    }

    #[test]
    fn clamps_window_state_to_available_monitors_and_handles_unplugged_display() {
        let primary = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            is_primary: true,
        };
        let secondary = MonitorBounds {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
            scale_factor: 1.0,
            is_primary: false,
        };

        // 1. Saved rect fully on secondary display stays put when secondary is still attached
        let on_secondary = WindowState {
            width: 1200,
            height: 800,
            x: Some(2100),
            y: Some(150),
            maximized: false,
        };
        assert_eq!(
            clamp_window_state_to_monitors(on_secondary.clone(), &[primary, secondary]),
            on_secondary
        );

        // 2. When external display is unplugged, saved rect has 0% intersection -> centered on primary
        let unplugged = clamp_window_state_to_monitors(on_secondary, &[primary]);
        assert_eq!(unplugged.width, 1200);
        assert_eq!(unplugged.height, 800);
        assert_eq!(unplugged.x, Some(360)); // (1920 - 1200) / 2
        assert_eq!(unplugged.y, Some(140)); // (1080 - 800) / 2
        assert!(!unplugged.maximized);

        // 3. Partially off-screen but >= 25% visible (e.g. 50% visible on right edge) -> kept
        let half_visible = WindowState {
            width: 1000,
            height: 600,
            x: Some(1420), // 500px inside [0, 1920] => 50% area
            y: Some(200),
            maximized: false,
        };
        assert_eq!(
            clamp_window_state_to_monitors(half_visible.clone(), &[primary]),
            half_visible
        );

        // 4. Mostly off-screen (< 25% visible, only 10% inside) -> clamped back to centered primary
        let barely_visible = WindowState {
            width: 1000,
            height: 600,
            x: Some(1820), // 100px inside [0, 1920] => 10% area (< 25%)
            y: Some(200),
            maximized: true,
        };
        let recentered = clamp_window_state_to_monitors(barely_visible, &[primary]);
        assert_eq!(recentered.x, Some(460));
        assert_eq!(recentered.y, Some(240));
        assert!(recentered.maximized);

        // 5. Oversized window from unplugged 4K monitor shrinks to fit smaller laptop primary display
        let laptop = MonitorBounds {
            x: 0,
            y: 0,
            width: 2560,
            height: 1600,
            scale_factor: 2.0, // logical 1280x800
            is_primary: true,
        };
        let huge_unplugged = WindowState {
            width: 2400,
            height: 1300,
            x: Some(3000),
            y: Some(100),
            maximized: false,
        };
        let fit_laptop = clamp_window_state_to_monitors(huge_unplugged, &[laptop]);
        assert_eq!(fit_laptop.width, 1280);
        assert_eq!(fit_laptop.height, 800);
        assert_eq!(fit_laptop.x, Some(0));
        assert_eq!(fit_laptop.y, Some(0));

        // 6. Empty monitor list falls back cleanly to basic clamp
        let no_monitors = clamp_window_state_to_monitors(
            WindowState {
                width: 1000,
                height: 700,
                x: Some(100),
                y: Some(100),
                maximized: false,
            },
            &[],
        );
        assert_eq!(no_monitors.x, Some(100));
        assert_eq!(no_monitors.y, Some(100));
    }

    #[test]
    fn rotates_daemon_boot_log_sets_permissions_and_reads_tail() {
        let dir = temp_test_dir("boot-log");
        let (log_path, mut file) = prepare_daemon_boot_log(&dir).expect("prepare log");
        assert_eq!(log_path, dir.join("logs").join("desktop-daemon-boot.log"));
        writeln!(file, "line-1").expect("write line 1");
        writeln!(file, "line-2").expect("write line 2");
        drop(file);

        #[cfg(unix)]
        {
            let dir_mode = fs::metadata(dir.join("logs"))
                .expect("logs dir meta")
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::metadata(&log_path)
                .expect("log file meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700, "logs dir must be 0700 on Unix");
            assert_eq!(file_mode, 0o600, "boot log file must be 0600 on Unix");
        }

        let tail = read_daemon_boot_log_tail(&dir, 10);
        assert_eq!(tail, vec!["line-1".to_string(), "line-2".to_string()]);

        // Grow log to >= 1 MiB and verify rotation to desktop-daemon-boot.log.1
        let big = vec![b'x'; DAEMON_BOOT_LOG_MAX_BYTES as usize];
        fs::write(&log_path, &big).expect("write 1 MiB log");
        let (_, mut fresh) = prepare_daemon_boot_log(&dir).expect("rotate log");
        writeln!(fresh, "post-rotation-entry").expect("write post rotation");
        drop(fresh);

        let rotated = dir.join("logs").join("desktop-daemon-boot.log.1");
        assert!(rotated.is_file(), "expected rotated .log.1 file");
        assert_eq!(
            fs::metadata(&rotated).expect("rotated meta").len(),
            DAEMON_BOOT_LOG_MAX_BYTES
        );
        assert_eq!(
            read_daemon_boot_log_tail(&dir, 10),
            vec!["post-rotation-entry".to_string()]
        );

        let diag = collect_daemon_boot_diagnostics_in(&dir, Some("sample boot error".to_string()));
        assert_eq!(diag.log_path, log_path.display().to_string());
        assert_eq!(diag.last_error.as_deref(), Some("sample boot error"));
        assert_eq!(diag.tail_lines, vec!["post-rotation-entry".to_string()]);
        assert!(!diag.daemon_alive);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_for_daemon_boot_log_logs_dir_and_desktop_hosts() {
        // 1. Symlink at logs/desktop-daemon-boot.log is refused by both prepare and read_tail
        let dir = temp_test_dir("boot-log-symlink");
        let logs_dir = dir.join("logs");
        fs::create_dir_all(&logs_dir).expect("mkdir logs");
        let decoy = dir.join("decoy-target.txt");
        fs::write(&decoy, "secret-decoy-line\n").expect("write decoy");
        let log_link = logs_dir.join("desktop-daemon-boot.log");
        std::os::unix::fs::symlink(&decoy, &log_link).expect("symlink boot log");

        assert!(
            prepare_daemon_boot_log(&dir).is_err(),
            "prepare_daemon_boot_log must refuse symlinked desktop-daemon-boot.log"
        );
        assert!(
            read_daemon_boot_log_tail(&dir, 10).is_empty(),
            "read_daemon_boot_log_tail must refuse symlinked desktop-daemon-boot.log"
        );
        assert_eq!(
            fs::read_to_string(&decoy).expect("read decoy"),
            "secret-decoy-line\n",
            "decoy target must remain untouched"
        );
        let _ = fs::remove_dir_all(&dir);

        // 2. Symlink at logs/ directory itself is refused by both prepare and read_tail
        let dir_sym = temp_test_dir("boot-logs-dir-symlink");
        let target_logs = dir_sym.join("real-logs");
        fs::create_dir_all(&target_logs).expect("mkdir real logs");
        fs::write(target_logs.join("desktop-daemon-boot.log"), "leaked-line\n")
            .expect("write target log");
        std::os::unix::fs::symlink(&target_logs, dir_sym.join("logs"))
            .expect("symlink logs dir");

        assert!(
            prepare_daemon_boot_log(&dir_sym).is_err(),
            "prepare_daemon_boot_log must refuse symlinked logs directory"
        );
        assert!(
            read_daemon_boot_log_tail(&dir_sym, 10).is_empty(),
            "read_daemon_boot_log_tail must refuse symlinked logs directory"
        );
        let _ = fs::remove_dir_all(&dir_sym);

        // 3. Sibling save_desktop_hosts_to refuses symlinked desktop-hosts.json
        let hosts_dir = temp_test_dir("hosts-symlink");
        let hosts_decoy = hosts_dir.join("hosts-decoy.txt");
        fs::write(&hosts_decoy, "unchanged").expect("write hosts decoy");
        std::os::unix::fs::symlink(&hosts_decoy, hosts_dir.join("desktop-hosts.json"))
            .expect("symlink desktop-hosts.json");
        assert!(
            save_desktop_hosts_to(&hosts_dir, &default_desktop_hosts_store()).is_err(),
            "save_desktop_hosts_to must refuse overwriting symlinked desktop-hosts.json"
        );
        assert_eq!(
            fs::read_to_string(&hosts_decoy).expect("read hosts decoy"),
            "unchanged"
        );
        let _ = fs::remove_dir_all(&hosts_dir);

        // 4. Symlinked data_dir itself is refused by save_window_state_to, prepare_daemon_boot_log,
        //    and try_acquire_single_instance_in without modifying the symlink target's permissions
        let sym_root = temp_test_dir("state-dir-symlink-root");
        let decoy_dir = sym_root.join("decoy-target-dir");
        fs::create_dir_all(&decoy_dir).expect("mkdir decoy dir");
        fs::set_permissions(&decoy_dir, fs::Permissions::from_mode(0o755))
            .expect("chmod decoy dir 0755");
        let link_data_dir = sym_root.join("symlinked-home");
        std::os::unix::fs::symlink(&decoy_dir, &link_data_dir).expect("symlink data_dir");

        assert!(
            save_window_state_to(
                &link_data_dir,
                WindowState {
                    width: 1200,
                    height: 800,
                    x: None,
                    y: None,
                    maximized: false,
                },
            )
            .is_err(),
            "save_window_state_to must refuse symlinked data_dir"
        );
        assert!(
            prepare_daemon_boot_log(&link_data_dir).is_err(),
            "prepare_daemon_boot_log must refuse symlinked data_dir"
        );
        assert!(
            read_daemon_boot_log_tail(&link_data_dir, 10).is_empty(),
            "read_daemon_boot_log_tail must refuse symlinked data_dir"
        );
        #[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
        {
            assert!(
                try_acquire_single_instance_in(&link_data_dir, &SingleInstanceMessage::Focus)
                    .is_err(),
                "try_acquire_single_instance_in must refuse symlinked data_dir"
            );
        }
        let decoy_mode = fs::symlink_metadata(&decoy_dir)
            .expect("decoy dir meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            decoy_mode, 0o755,
            "symlinked data_dir refusal must not chmod symlink target directory"
        );
        let _ = fs::remove_dir_all(&sym_root);
    }

    #[cfg(unix)]
    #[test]
    fn checks_unix_pid_without_spawning_subprocess() {
        assert!(posix_pid_exists(std::process::id()));
        assert!(!posix_pid_exists(0));
        assert!(!posix_pid_exists(u32::MAX));
        assert!(is_daemon_pid_alive(std::process::id()));
        assert!(!is_daemon_pid_alive(0));
        assert!(!is_daemon_pid_alive(u32::MAX));

        // Verify lib.rs no longer spawns /bin/ps for PID liveness checks
        let lib_src = fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
            .expect("read src/lib.rs");
        assert!(
            !lib_src.contains("Command::new(\"/bin/ps\")"),
            "is_daemon_pid_alive must not spawn /bin/ps subprocesses"
        );
    }

    #[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
    #[test]
    fn single_instance_unix_socket_focus_and_deep_link_handoff() {
        use std::sync::mpsc;

        let dir = temp_test_dir("single-inst");
        let sock_path = dir.join("desktop-instance.sock");

        // 1. Primary instance binds the Unix socket with 0600 permissions
        let primary = match try_acquire_single_instance_in(&dir, &SingleInstanceMessage::Focus)
            .expect("acquire primary")
        {
            SingleInstanceAcquire::Primary(listener) => listener,
            SingleInstanceAcquire::SecondaryNotified => panic!("expected primary role"),
        };

        let sock_mode = fs::metadata(&sock_path)
            .expect("sock meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(sock_mode, 0o600, "single-instance socket must be 0600");

        let (tx, rx) = mpsc::channel::<SingleInstanceMessage>();
        let handle = primary.spawn_dispatch(move |msg| {
            let _ = tx.send(msg);
        });

        // 2. Secondary launch without deep link sends FOCUS and exits as SecondaryNotified
        let second_focus = try_acquire_single_instance_in(&dir, &SingleInstanceMessage::Focus)
            .expect("secondary focus");
        assert!(matches!(second_focus, SingleInstanceAcquire::SecondaryNotified));
        let received_focus = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("primary receives FOCUS");
        assert_eq!(received_focus, SingleInstanceMessage::Focus);

        // 3. Secondary launch with validated deep link delivers ROUTE to running primary
        let deep_route = parse_deep_link_route("goodvibes://session/sess_warm_99")
            .expect("parse deep link")
            .trim_start_matches("index.html")
            .to_string();
        let second_link = try_acquire_single_instance_in(
            &dir,
            &SingleInstanceMessage::DeepLink(deep_route.clone()),
        )
        .expect("secondary deep link");
        assert!(matches!(second_link, SingleInstanceAcquire::SecondaryNotified));
        let received_link = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("primary receives deep link");
        assert_eq!(received_link, SingleInstanceMessage::DeepLink(deep_route));

        // 4. Malformed route sent directly to socket is rejected (never dispatched)
        {
            let mut rogue = std::os::unix::net::UnixStream::connect(&sock_path).expect("connect");
            rogue
                .write_all(b"ROUTE:/../../etc/passwd\n")
                .expect("write rogue");
            let mut reply = [0u8; 8];
            let n = rogue.read(&mut reply).expect("read reply");
            assert_eq!(&reply[..n], b"ERR\n");
        }
        assert!(rx.try_recv().is_err(), "invalid route must never dispatch");

        // 5. Clean shutdown removes socket
        handle.stop();
        assert!(!sock_path.exists(), "socket must be removed on clean stop");

        // 6. Stale socket (listener dropped without unlink -> ECONNREFUSED) is cleaned and rebound
        {
            let stale_listener =
                std::os::unix::net::UnixListener::bind(&sock_path).expect("bind stale");
            drop(stale_listener);
        }
        assert!(sock_path.exists(), "stale socket file exists");
        let recovered = try_acquire_single_instance_in(&dir, &SingleInstanceMessage::Focus)
            .expect("recover stale socket");
        let recovered_listener = match recovered {
            SingleInstanceAcquire::Primary(l) => l,
            SingleInstanceAcquire::SecondaryNotified => {
                panic!("expected primary after stale ECONNREFUSED cleanup")
            }
        };
        let recovered_handle = recovered_listener.spawn_dispatch(|_| {});
        recovered_handle.stop();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn steps_and_clamps_window_zoom_levels() {
        assert_eq!(step_zoom_level(1.0, ZoomAction::In), 1.1);
        assert_eq!(step_zoom_level(1.1, ZoomAction::Out), 1.0);
        assert_eq!(step_zoom_level(1.7, ZoomAction::Reset), 1.0);
        assert_eq!(step_zoom_level(WINDOW_ZOOM_MAX, ZoomAction::In), WINDOW_ZOOM_MAX);
        assert_eq!(step_zoom_level(WINDOW_ZOOM_MIN, ZoomAction::Out), WINDOW_ZOOM_MIN);
        assert_eq!(step_zoom_level(f64::NAN, ZoomAction::In), 1.1);
    }

    #[test]
    fn verifies_desktop_bridge_and_tauri_csp_conformance() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .expect("repo root");

        // 1. tauri.conf.json keeps strict CSP, hidden startup main window (no flash), and no broad http: img-src
        let tauri_conf = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let conf_json: serde_json::Value =
            serde_json::from_str(&tauri_conf).expect("parse tauri.conf.json");
        assert_eq!(
            conf_json["app"]["windows"][0]["visible"],
            serde_json::Value::Bool(false),
            "main window must start with visible: false so setup() positions it before showing"
        );
        let csp = conf_json["app"]["security"]["csp"]
            .as_str()
            .expect("csp string");
        assert!(csp.contains("script-src 'self' 'wasm-unsafe-eval'"), "CSP must lock script-src to 'self' 'wasm-unsafe-eval'");
        assert!(csp.contains("worker-src 'self' blob:"), "CSP must allow self-hosted blob: workers for document viewers");
        assert!(csp.contains("object-src 'none'"), "CSP must forbid plugins via object-src 'none'");
        assert!(csp.contains("font-src 'self'"), "CSP must lock font-src to 'self'");
        assert!(csp.contains("base-uri 'self'"), "CSP must lock base-uri to 'self'");
        assert!(csp.contains("form-action 'self'"), "CSP must lock form-action to 'self'");
        assert!(
            csp.contains("frame-src 'self' https: http://127.0.0.1:* http://localhost:* http://[::1]:*;"),
            "CSP frame-src must allow remote https: previews and IPv4/IPv6 loopback previews"
        );
        assert!(
            !csp.split(|c: char| c.is_whitespace() || c == ';')
                .any(|tok| tok == "'unsafe-eval'" || tok == "unsafe-eval"),
            "CSP must not allow 'unsafe-eval'"
        );
        assert!(!csp.contains("img-src 'self' data: blob: https: http:;"), "CSP must not permit broad remote http: images");

        // 1b. Explicit Tauri v2 capability ACL manifest exists, scopes windows, and grants new daemon diagnostic commands
        let cap_raw = fs::read_to_string(manifest_dir.join("capabilities/default.json"))
            .expect("read capabilities/default.json");
        let cap_json: serde_json::Value =
            serde_json::from_str(&cap_raw).expect("parse capabilities/default.json");
        assert_eq!(cap_json["identifier"], "default");
        let cap_windows = cap_json["windows"].as_array().expect("windows array");
        assert!(cap_windows.iter().any(|w| w.as_str() == Some("main")));
        let cap_perms = cap_json["permissions"].as_array().expect("permissions array");
        assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-get-daemon-boot-diagnostics")));
        assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-restart-local-daemon")));
        assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-list-desktop-hosts")));
        assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-save-desktop-host")));
        assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-switch-desktop-host")));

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
            "get_daemon_boot_diagnostics",
            "restart_local_daemon",
            "list_desktop_hosts",
            "save_desktop_host",
            "switch_desktop_host",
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
        let mut contracts_src = fs::read_to_string(repo_root.join("packages/contracts/src/index.ts"))
            .expect("read packages/contracts/src/index.ts");
        if let Ok(core_records) =
            fs::read_to_string(repo_root.join("packages/contracts/src/core-records.ts"))
        {
            contracts_src.push('\n');
            contracts_src.push_str(&core_records);
        }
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

    #[test]
    fn validates_host_deep_links_and_window_routes_strictly() {
        let max_id = "a".repeat(64);
        let overlong_id = "a".repeat(65);
        let max_deep = format!("goodvibes://host/{max_id}/chat");
        let max_expected = format!("index.html#/host/{max_id}/chat");
        let overlong_deep = format!("goodvibes://host/{overlong_id}/chat");
        let overlong_win = format!("#/host/{overlong_id}/chat");

        for (uri, expected) in [
            ("goodvibes://host/prod-1", "index.html#/host/prod-1"),
            ("goodvibes://host/prod-1/", "index.html#/host/prod-1"),
            ("goodvibes://host/gpu_01.ts.net/chat", "index.html#/host/gpu_01.ts.net/chat"),
            ("goodvibes://host/gpu_01.ts.net/work", "index.html#/host/gpu_01.ts.net/work"),
            ("goodvibes://host/gpu_01.ts.net/settings", "index.html#/host/gpu_01.ts.net/settings"),
            (
                "goodvibes://host/prod-1/session/sess_abc-123",
                "index.html#/host/prod-1/session/sess_abc-123",
            ),
            (max_deep.as_str(), max_expected.as_str()),
        ] {
            assert_eq!(parse_deep_link_route(uri).expect("valid host deep link"), expected);
            let hash_only = expected.trim_start_matches("index.html");
            assert_eq!(validate_window_route(Some(hash_only)).expect("valid host window route"), expected);
            assert_eq!(
                decode_single_instance_message(uri),
                Some(SingleInstanceMessage::DeepLink(hash_only.to_string()))
            );
        }

        // Reject traversal, empty id, >64 chars, CRLF/control chars, query strings, unknown subroutes
        for bad_uri in [
            "goodvibes://host/",
            "goodvibes://host/.",
            "goodvibes://host/..",
            "goodvibes://host/../etc/passwd",
            "goodvibes://host/prod..1/chat",
            "goodvibes://host/prod%2f..%2fetc/chat",
            "goodvibes://host/prod\r\n/chat",
            "goodvibes://host/prod\n/chat",
            "goodvibes://host/prod\x00/chat",
            "goodvibes://host/prod-1/chat?ws=ws://evil",
            "goodvibes://host/prod-1/unknown-page",
            "goodvibes://host/prod-1/session/../etc",
            "goodvibes://host/bad host/chat",
            overlong_deep.as_str(),
        ] {
            assert!(
                parse_deep_link_route(bad_uri).is_err(),
                "parse_deep_link_route must reject {bad_uri:?}"
            );
        }

        for bad_win in [
            "#/host/",
            "#/host/..",
            "#/host/../etc",
            "#/host/prod..1/chat",
            "#/host/prod\r\n/chat",
            "#/host/prod-1/chat?ws=ws://evil",
            "#/host/prod-1/unknown",
            "#/host/prod-1/session/../etc",
            overlong_win.as_str(),
        ] {
            assert!(
                validate_window_route(Some(bad_win)).is_err(),
                "validate_window_route must reject {bad_win:?}"
            );
        }
    }

    #[test]
    fn persists_desktop_hosts_store_with_0600_permissions_and_validates_profiles() {
        let dir = temp_test_dir("desktop-hosts");

        // 1. Default store when desktop-hosts.json does not exist yet
        let initial = load_desktop_hosts_from(&dir);
        assert_eq!(initial.active_host_id, "local");
        assert_eq!(initial.hosts.len(), 1);
        assert_eq!(initial.hosts[0].id, "local");

        // 2. Save a remote Tailscale host profile as default -> enforces 0600 & single default
        let store = save_desktop_host_in(
            &dir,
            DesktopHostProfile {
                id: "prod-gpu.1".to_string(),
                label: "Prod GPU".to_string(),
                url: "https://gpu.tail.ts.net:4878/".to_string(),
                relay_url: Some("https://relay.goodvibes.example/".to_string()),
                route_tier: "tailnet".to_string(),
                is_default: true,
            },
        )
        .expect("save prod host");
        assert_eq!(store.hosts.len(), 2);
        assert!(!store.hosts.iter().find(|h| h.id == "local").unwrap().is_default);
        let prod = store.hosts.iter().find(|h| h.id == "prod-gpu.1").unwrap();
        assert!(prod.is_default);
        assert_eq!(prod.route_tier, "tailscale");
        assert_eq!(prod.url, "https://gpu.tail.ts.net:4878");
        assert_eq!(prod.relay_url.as_deref(), Some("https://relay.goodvibes.example"));
        assert_eq!(format_desktop_window_title(prod), "GoodVibes — Prod GPU [tailscale]");

        let file_path = dir.join("desktop-hosts.json");
        assert!(file_path.is_file());
        #[cfg(unix)]
        {
            let mode = fs::metadata(&file_path)
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "desktop-hosts.json must be mode 0600 on Unix");
        }

        // 3. Reload & switch active host
        let (switched_store, active) =
            switch_desktop_host_in(&dir, "prod-gpu.1").expect("switch to prod host");
        assert_eq!(switched_store.active_host_id, "prod-gpu.1");
        assert_eq!(active.id, "prod-gpu.1");
        let reloaded = load_desktop_hosts_from(&dir);
        assert_eq!(reloaded.active_host_id, "prod-gpu.1");
        assert_eq!(reloaded.hosts.len(), 2);

        // 4. Reject unknown host on switch, invalid IDs, plaintext non-loopback URLs, userinfo URLs
        assert!(switch_desktop_host_in(&dir, "does-not-exist").is_err());
        assert!(switch_desktop_host_in(&dir, "../escape").is_err());
        for bad_profile in [
            DesktopHostProfile {
                id: "../evil".to_string(),
                label: "Bad".to_string(),
                url: "https://ok.example:4878".to_string(),
                relay_url: None,
                route_tier: "tailscale".to_string(),
                is_default: false,
            },
            DesktopHostProfile {
                id: "plaintext-remote".to_string(),
                label: "Plaintext".to_string(),
                url: "http://10.0.0.5:4878".to_string(),
                relay_url: None,
                route_tier: "lan".to_string(),
                is_default: false,
            },
            DesktopHostProfile {
                id: "userinfo-url".to_string(),
                label: "Creds".to_string(),
                url: "https://user:pass@ok.example:4878".to_string(),
                relay_url: None,
                route_tier: "public".to_string(),
                is_default: false,
            },
            DesktopHostProfile {
                id: "bad-tier".to_string(),
                label: "Tier".to_string(),
                url: "https://ok.example:4878".to_string(),
                relay_url: None,
                route_tier: "carrier-pigeon".to_string(),
                is_default: false,
            },
        ] {
            assert!(
                save_desktop_host_in(&dir, bad_profile).is_err(),
                "must reject invalid host profile"
            );
        }

        // 5. Corrupt desktop-hosts.json falls back cleanly to default local store
        fs::write(&file_path, "{not-valid-json").expect("corrupt json");
        let fallback = load_desktop_hosts_from(&dir);
        assert_eq!(fallback.active_host_id, "local");
        assert_eq!(fallback.hosts.len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_plugins_routes_rejects_symlinks_and_hardens_window_state() {
        // 1. Plugins deep links & window routes & host subroutes
        assert_eq!(
            parse_deep_link_route("goodvibes://plugins").unwrap(),
            "index.html#/plugins"
        );
        assert_eq!(
            parse_deep_link_route("goodvibes://plugins/ops-suite:dash").unwrap(),
            "index.html#/plugins/ops-suite:dash"
        );
        assert_eq!(
            parse_deep_link_route("goodvibes://host/prod/plugins/ops-suite:dash").unwrap(),
            "index.html#/host/prod/plugins/ops-suite:dash"
        );
        assert_eq!(
            validate_window_route(Some("#/plugins/ops-suite:dash")).unwrap(),
            "index.html#/plugins/ops-suite:dash"
        );
        assert!(parse_deep_link_route("goodvibes://plugins/../etc/passwd").is_err());
        assert!(validate_window_route(Some("#/plugins/a/b/c")).is_err());

        // 2. save_window_state_to enforces 0700 dir + atomic 0600 file and rejects symlinks
        let dir = temp_test_dir("window-state-hardening");
        let state = WindowState {
            width: 1200,
            height: 800,
            x: Some(50),
            y: Some(60),
            maximized: false,
        };
        save_window_state_to(&dir, state.clone()).expect("save window state");
        let loaded = load_window_state_from(&dir).expect("load window state");
        assert_eq!(loaded, state);

        #[cfg(unix)]
        {
            let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(dir.join("window-state.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700, "data dir must be 0700");
            assert_eq!(file_mode, 0o600, "window-state.json must be 0600");

            // Symlink rejection on daemon.json, window-state.json, and desktop-instance.sock
            let sym_dir = temp_test_dir("symlink-rejection");
            let decoy = sym_dir.join("decoy.txt");
            fs::write(&decoy, "{}").unwrap();
            std::os::unix::fs::symlink(&decoy, sym_dir.join("daemon.json")).unwrap();
            std::os::unix::fs::symlink(&decoy, sym_dir.join("window-state.json")).unwrap();
            std::os::unix::fs::symlink(&decoy, sym_dir.join("desktop-instance.sock")).unwrap();

            assert!(
                read_daemon_discovery_from(&sym_dir).is_err(),
                "must refuse symlinked daemon.json"
            );
            assert!(
                load_window_state_from(&sym_dir).is_none(),
                "must refuse symlinked window-state.json on load"
            );
            assert!(
                save_window_state_to(&sym_dir, state.clone()).is_err(),
                "must refuse overwriting symlinked window-state.json"
            );
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            {
                assert!(
                    try_acquire_single_instance_in(&sym_dir, &SingleInstanceMessage::Focus).is_err(),
                    "must refuse symlinked desktop-instance.sock"
                );
            }
            let _ = fs::remove_dir_all(&sym_dir);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn terminates_verified_live_local_daemon_pid_before_restart() {
        let dir = temp_test_dir("restart-terminate-pid");
        // Spawn a benign bun/node child so `is_daemon_pid_alive` recognizes the runtime process name
        let mut child = match Command::new("bun")
            .args(["-e", "setInterval(() => {}, 10000)"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(_) => {
                let _ = fs::remove_dir_all(&dir);
                return;
            }
        };
        let pid = child.id();
        // Reap in a background thread so the process does not linger as a zombie when terminated
        let reaper = std::thread::spawn(move || {
            let _ = child.wait();
        });
        assert!(is_daemon_pid_alive(pid), "spawned bun child must register as live daemon pid");

        let disc = serde_json::json!({
            "host": "127.0.0.1",
            "port": 49991,
            "pid": pid,
            "url": "http://127.0.0.1:49991",
            "wsUrl": "ws://127.0.0.1:49991/ws",
            "token": "test-restart-token"
        });
        fs::write(dir.join("daemon.json"), disc.to_string()).unwrap();

        let stopped = terminate_live_local_daemon_in(&dir).expect("terminate live daemon");
        assert_eq!(stopped, Some(pid));
        let _ = reaper.join();
        assert!(!is_daemon_pid_alive(pid), "daemon pid must be terminated after restart stop");

        let _ = fs::remove_dir_all(&dir);
    }
}
