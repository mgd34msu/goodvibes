//! Local daemon discovery, lifecycle marker reading, operator token loading,
//! and memory-zeroized credential handling for GoodVibes Desktop.

use std::fs::{self, File};
use std::io::Read;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use gv_protocol::{DaemonLifecycleMarker, DetachedDaemonFile};
use serde::Deserialize;
use url::Url;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

pub const DEFAULT_LOCAL_DAEMON_URL: &str = "http://127.0.0.1:3421";
const MAX_DISCOVERY_FILE_BYTES: u64 = 64 * 1024;

/// Bearer token zeroized on drop and redacted from `Debug` output.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SecretToken(String);

impl SecretToken {
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }
}

impl std::fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretToken([REDACTED])")
    }
}

#[derive(Debug, Clone)]
pub struct DiscoveredDaemon {
    pub base_url: Url,
    pub token: Option<SecretToken>,
    pub lifecycle: Option<DaemonLifecycleMarker>,
    pub daemon_dir: Option<PathBuf>,
}

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
struct OperatorTokenRecord {
    token: Option<String>,
}

/// Resolve the user's GoodVibes daemon directory (`~/.goodvibes/daemon`).
pub fn resolve_daemon_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("GOODVIBES_DAEMON_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Ok(explicit) = std::env::var("GOODVIBES_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("daemon"));
        }
    }
    home_dir().map(|home| home.join(".goodvibes").join("daemon"))
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Returns true iff `url` points at a loopback host (`localhost`, `127.0.0.0/8`, `::1`).
pub fn is_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn validate_daemon_url(raw: &str, require_loopback: bool) -> Option<Url> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    parsed.host()?;
    if require_loopback && !is_loopback_url(&parsed) {
        return None;
    }
    Some(parsed)
}

fn build_loopback_url(host: &str, port: u16) -> Option<Url> {
    let trimmed = host.trim();
    let authority = if trimmed.eq_ignore_ascii_case("localhost") {
        format!("localhost:{port}")
    } else if let Ok(ip) = trimmed.parse::<IpAddr>() {
        if !ip.is_loopback() {
            return None;
        }
        match ip {
            IpAddr::V4(v4) => format!("{v4}:{port}"),
            IpAddr::V6(v6) => format!("[{v6}]:{port}"),
        }
    } else {
        return None;
    };
    validate_daemon_url(&format!("http://{authority}"), true)
}

/// Safely read a bounded regular file without following symlinks and enforcing
/// Unix permission hygiene (`0600` for secret token files, no group/world write
/// for discovery metadata).
fn read_bounded_regular_file(path: &Path, require_private_mode: bool) -> Option<Zeroizing<String>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_DISCOVERY_FILE_BYTES {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mode = meta.mode() & 0o777;
        if require_private_mode && (mode & 0o077) != 0 {
            return None;
        }
        if !require_private_mode && (mode & 0o022) != 0 {
            return None;
        }
    }
    let _ = require_private_mode;
    let file = File::open(path).ok()?;
    let mut raw = Zeroizing::new(String::new());
    file.take(MAX_DISCOVERY_FILE_BYTES + 1)
        .read_to_string(&mut raw)
        .ok()?;
    if raw.len() as u64 > MAX_DISCOVERY_FILE_BYTES {
        return None;
    }
    Some(raw)
}

/// Read local daemon endpoint, lifecycle marker, and operator auth token.
pub fn discover_local_daemon() -> DiscoveredDaemon {
    let daemon_dir = resolve_daemon_dir();
    discover_local_daemon_from(daemon_dir.as_deref())
}

/// Testable discovery entry point bound to an explicit daemon directory.
pub fn discover_local_daemon_from(daemon_dir: Option<&Path>) -> DiscoveredDaemon {
    let mut base_url = Url::parse(DEFAULT_LOCAL_DAEMON_URL).expect("valid default loopback url");
    let mut lifecycle = None;

    if let Ok(env_url) = std::env::var("GOODVIBES_DAEMON_URL") {
        if let Some(parsed) = validate_daemon_url(&env_url, false) {
            base_url = parsed;
        }
    } else if let Some(dir) = daemon_dir
        && let Some(raw) = read_bounded_regular_file(&dir.join("detached-daemon.json"), false)
        && let Ok(detached) = serde_json::from_str::<DetachedDaemonFile>(&raw)
    {
        if let Some(url_str) = detached.url {
            if let Some(parsed) = validate_daemon_url(&url_str, true) {
                base_url = parsed;
            }
        } else if let Some(port) = detached.port {
            let host = detached.host.as_deref().unwrap_or("127.0.0.1");
            if let Some(parsed) = build_loopback_url(host, port) {
                base_url = parsed;
            }
        }
    }

    if let Some(dir) = daemon_dir
        && let Some(raw) = read_bounded_regular_file(
            &dir.join("control-plane").join("daemon-lifecycle.json"),
            false,
        )
    {
        lifecycle = serde_json::from_str::<DaemonLifecycleMarker>(&raw).ok();
    }

    // Precedence: explicit GOODVIBES_DAEMON_TOKEN env, else local `<daemon_dir>/operator-tokens.json`
    // ONLY when targeting a loopback daemon (never exfiltrate local token to remote hosts).
    let env_token = std::env::var("GOODVIBES_DAEMON_TOKEN")
        .ok()
        .map(Zeroizing::new)
        .and_then(|value| {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(SecretToken::new(trimmed.to_string()))
            }
        });

    let token = env_token.or_else(|| {
        if !is_loopback_url(&base_url) {
            return None;
        }
        let dir = daemon_dir?;
        let raw = read_bounded_regular_file(&dir.join("operator-tokens.json"), true)?;
        let rec = serde_json::from_str::<OperatorTokenRecord>(&raw).ok()?;
        let tok = rec.token.as_deref()?.trim();
        if tok.is_empty() {
            None
        } else {
            Some(SecretToken::new(tok.to_string()))
        }
    });

    DiscoveredDaemon {
        base_url,
        token,
        lifecycle,
        daemon_dir: daemon_dir.map(Path::to_path_buf),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_token_redacts_debug_output() {
        let token = SecretToken::new("ephemeral-test-value");
        assert_eq!(format!("{token:?}"), "SecretToken([REDACTED])");
        assert_eq!(token.expose(), "ephemeral-test-value");
    }

    #[test]
    fn discovers_detached_daemon_port_lifecycle_and_operator_token() {
        let dir = std::env::temp_dir().join(format!("gv-auth-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("control-plane")).unwrap();
        let detached_path = dir.join("detached-daemon.json");
        fs::write(&detached_path, r#"{"host":"127.0.0.1","port":4499,"pid":9999}"#).unwrap();
        let lifecycle_path = dir.join("control-plane").join("daemon-lifecycle.json");
        fs::write(
            &lifecycle_path,
            r#"{"state":"running","pid":9999,"version":"3.10.1"}"#,
        )
        .unwrap();
        let token_path = dir.join("operator-tokens.json");
        let fixture_token = ["local", "operator", "fixture"].join("-");
        fs::write(
            &token_path,
            format!(r#"{{"token":"{fixture_token}","peerId":"peer-1","createdAt":1}}"#),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&detached_path, fs::Permissions::from_mode(0o644)).unwrap();
            fs::set_permissions(&lifecycle_path, fs::Permissions::from_mode(0o644)).unwrap();
            fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();
        }

        let found = discover_local_daemon_from(Some(&dir));
        assert_eq!(found.base_url.as_str(), "http://127.0.0.1:4499/");
        assert_eq!(
            found.lifecycle.as_ref().and_then(|m| m.version.as_deref()),
            Some("3.10.1")
        );
        assert_eq!(
            found.token.as_ref().map(|t| t.expose()),
            Some(fixture_token.as_str())
        );

        // Reject world-readable token file on Unix
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&token_path, fs::Permissions::from_mode(0o644)).unwrap();
            let rejected = discover_local_daemon_from(Some(&dir));
            assert!(rejected.token.is_none());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_non_loopback_detached_host_and_supports_ipv6_loopback() {
        assert!(build_loopback_url("attacker.example/steal#", 3421).is_none());
        assert!(build_loopback_url("192.168.1.5", 3421).is_none());
        assert_eq!(
            build_loopback_url("::1", 3421).unwrap().as_str(),
            "http://[::1]:3421/"
        );
        assert_eq!(
            build_loopback_url("localhost", 3421).unwrap().as_str(),
            "http://localhost:3421/"
        );
        assert!(validate_daemon_url("http://user:pass@127.0.0.1:3421", true).is_none());
    }
}
