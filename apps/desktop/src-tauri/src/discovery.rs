use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
#[cfg(all(unix, not(target_os = "linux")))]
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use crate::routes::validate_external_url;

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
pub(crate) fn normalize_host(host: &str) -> String {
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
pub(crate) fn parse_authority(authority: &str) -> Result<(String, Option<u16>), String> {
    if authority.is_empty() || authority.contains('@') {
        return Err("The address must name a computer, without a user name or a password.".to_string());
    }
    let (raw_host, port_opt) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((h, tail)) = after_bracket.split_once(']') else {
            return Err("The bracket in the address isn't closed.".to_string());
        };
        if tail.is_empty() {
            (h, None)
        } else if let Some(p) = tail.strip_prefix(':') {
            (h, Some(p))
        } else {
            return Err("In the address only a port can follow the bracket.".to_string());
        }
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        // Reject unbracketed IPv6 literals (more than one colon)
        if h.contains(':') {
            return Err("An IPv6 address must stand in brackets, such as [::1].".to_string());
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
        return Err("The name of the computer in the address isn't complete.".to_string());
    }

    let port = match port_opt {
        Some(port) => match port.parse::<u16>() {
            Ok(port) if port > 0 => Some(port),
            _ => return Err("The port in the address must be a number from 1 to 65535.".to_string()),
        },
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
pub(crate) fn posix_pid_exists(pid: u32) -> bool {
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
}

/// What has the data folder now: a service, also one that is only starting or still ending, or a
/// command that works on the data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeHolder {
    /// 0 when it is not known.
    pub pid: u32,
    /// "starting", "copying", "waiting", "running" or "ending". A command, or a service older than
    /// this, says nothing.
    pub service: Option<String>,
    /// For "waiting", and for "ending" while it still works: for what it waits, as a sentence.
    pub why: Option<String>,
    /// For "waiting": "without-secrets" when it can also start without the stored passwords and API
    /// keys, which it can't open.
    pub way_out: Option<String>,
}

impl HomeHolder {
    pub fn can_start_without_secrets(&self) -> bool {
        self.service.as_deref() == Some("waiting")
            && self.way_out.as_deref() == Some("without-secrets")
    }

    /// Why nothing happens yet, for the person who waits.
    pub fn describe(&self) -> String {
        let which = match self.pid {
            0 => String::new(),
            pid => format!(" (process {pid})"),
        };
        match self.service.as_deref() {
            Some("waiting") if self.why.is_some() => self.why.clone().unwrap_or_default(),
            Some("starting" | "waiting") => format!("GoodVibes is starting{which}…"),
            Some("copying") => "Keeping a copy of your data before the update…".to_string(),
            Some("ending") => {
                let why = self.why.as_deref();
                let why = why.unwrap_or("Waiting until it has stored everything…");
                format!("GoodVibes{which} is ending. {why}")
            }
            Some(_) => format!(
                "GoodVibes{which} is running, but has not answered yet. Waiting for it…"
            ),
            None => format!(
                "Another GoodVibes program{which} is at work on the data. Waiting until it is done…"
            ),
        }
    }
}

fn claim_in(data_dir: &Path) -> Option<serde_json::Value> {
    let text = fs::read_to_string(data_dir.join("owner.json")).ok()?;
    serde_json::from_str(&text).ok()
}

fn claimed_by(claim: &serde_json::Value) -> Option<u32> {
    claim["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok())
}

/// Whoever has the data folder keeps a lock on `owner.writer.sqlite`, which the system takes back
/// when that process ends, and says in `owner.json` what it is.
pub fn home_holder(data_dir: &Path) -> Option<HomeHolder> {
    let claim = claim_in(data_dir);
    let claimed_pid = claim.as_ref().and_then(claimed_by);
    #[cfg(unix)]
    let pid = write_lock_holder(&data_dir.join("owner.writer.sqlite"))?;
    #[cfg(not(unix))]
    let pid = claimed_pid.filter(|pid| is_daemon_pid_alive(*pid))?;
    let claim = claim.filter(|_| claimed_pid == Some(pid));
    if claim.is_none() {
        // Only a service that waits for room has the folder without being able to write that down.
        if let Some(why) = why_no_room(data_dir) {
            return Some(HomeHolder {
                pid,
                service: Some("waiting".to_string()),
                why: Some(format!(
                    "GoodVibes waits for room: {why}. As soon as there is room, it starts by itself."
                )),
                way_out: None,
            });
        }
    }
    let said = |what: &str| claim.as_ref().and_then(|c| c[what].as_str().map(str::to_string));
    Some(HomeHolder {
        pid,
        service: said("service"),
        why: said("why"),
        way_out: said("wayOut"),
    })
}

/// Why the disk with the data takes nothing more, within a sentence. It is tried, as a disk that
/// takes no more files can still have a lot of space.
pub(crate) fn why_no_room(data_dir: &Path) -> Option<String> {
    let path = data_dir.join(format!(".room.goodvibes.tmp.{}.{:012x}", std::process::id(), 0));
    let tried = fs::File::create(&path).and_then(|mut file| file.write_all(&[0; 4096]));
    let _ = fs::remove_file(&path);
    match tried.err()?.kind() {
        std::io::ErrorKind::QuotaExceeded => {
            Some(format!("your share of the disk with {} is used up", data_dir.display()))
        }
        std::io::ErrorKind::StorageFull => {
            Some(format!("the disk with {} is full", data_dir.display()))
        }
        _ => None,
    }
}

/// The process that is writing to a SQLite database, 0 when the system does not name it.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast)] // The constants have other types on macOS.
fn write_lock_holder(path: &Path) -> Option<u32> {
    use std::os::fd::AsRawFd;
    /// Every writer locks this byte, see https://sqlite.org/fileformat2.html#the_lock_byte_page.
    const RESERVED_BYTE: libc::off_t = 0x4000_0001;
    let file = fs::File::open(path).ok()?;
    // SAFETY: `flock` is plain data, for which all zeros is valid.
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = libc::F_WRLCK as libc::c_short;
    lock.l_whence = libc::SEEK_SET as libc::c_short;
    lock.l_start = RESERVED_BYTE;
    lock.l_len = 1;
    // SAFETY: the descriptor is open, and `F_GETLK` only writes to the given `flock`.
    let asked = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETLK, &mut lock) };
    if asked != 0 || lock.l_type == libc::F_UNLCK as libc::c_short {
        return None;
    }
    Some(u32::try_from(lock.l_pid).unwrap_or(0))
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
    // It still answers while another machine takes over its chats, and is gone a moment later.
    if claim_in(data_dir)
        .is_some_and(|claim| claimed_by(&claim) == Some(parsed.pid) && claim["service"] == "ending")
    {
        return Err(format!("The local daemon (process {}) is ending", parsed.pid));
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
pub(crate) fn strip_ascii_prefix_ignore_case<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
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
                return Err("It must not contain \"?\" or \"#\".".to_string());
            }
            let (is_tls, rest) = if let Some(r) = safe.strip_prefix("https://") {
                (true, r)
            } else if let Some(r) = safe.strip_prefix("http://") {
                (false, r)
            } else {
                return Err("It must begin with http:// or https://.".to_string());
            };
            let (authority, path_tail) = match rest.split_once('/') {
                Some((auth, path)) => (auth, format!("/{path}")),
                None => (rest, String::new()),
            };
            let (host, port_opt) = parse_authority(authority)?;
            let loopback = is_loopback_host(&host);
            if !is_tls && !loopback {
                return Err(format!(
                    "\"{host}\" is another computer, so its address must begin with https://."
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

/// Why the address in `GOODVIBES_DAEMON_URL` can't be used, when there is one.
pub(crate) fn why_given_address_fails(data_dir: &Path) -> Option<String> {
    std::env::var("GOODVIBES_DAEMON_URL").ok().filter(|address| !address.trim().is_empty())?;
    resolve_daemon_discovery(data_dir)
        .err()
        .map(|why| format!("The desktop app can't go to the address in GOODVIBES_DAEMON_URL. {why}"))
}

/// The process of the service a window was on last.
static LAST_SERVICE: AtomicU32 = AtomicU32::new(0);

pub(crate) fn discover_daemon_blocking() -> Result<DaemonDiscovery, String> {
    let disc = resolve_daemon_discovery(&resolve_v4_home())?;
    if !is_daemon_reachable(&disc) {
        return Err(format!("GoodVibes can't be reached at {} yet.", disc.url));
    }
    LAST_SERVICE.store(disc.pid, Ordering::Relaxed);
    Ok(disc)
}

/// Whether the service starts again although nobody has the data folder now: after an update the
/// one before stays until the new one runs, where no service manager starts it.
pub(crate) fn is_started_again() -> bool {
    match LAST_SERVICE.load(Ordering::Relaxed) {
        0 => false,
        pid => is_daemon_pid_alive(pid),
    }
}
