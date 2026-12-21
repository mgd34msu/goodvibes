use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::atomic::Ordering;

use crate::discovery::{is_loopback_host, parse_authority, strip_ascii_prefix_ignore_case};
use crate::{sanitize_notification_text, NEXT_WINDOW_SEQ};

pub const DEFAULT_HOST_ID: &str = "local";
pub const DEFAULT_HOST_LABEL: &str = "Local Daemon";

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
    DEFAULT_HOST_ID.to_string()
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
        active_host_id: DEFAULT_HOST_ID.to_string(),
        hosts: vec![DesktopHostProfile {
            id: DEFAULT_HOST_ID.to_string(),
            label: DEFAULT_HOST_LABEL.to_string(),
            url: "http://127.0.0.1:4878".to_string(),
            relay_url: None,
            route_tier: DEFAULT_HOST_ID.to_string(),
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
    let mut seen = HashSet::new();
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

pub(crate) fn ensure_safe_state_dir(data_dir: &Path, label: &str) -> Result<(), String> {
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
