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
pub const DEFAULT_HOST_LABEL: &str = "This computer";
/// What it was called until 4.4.0, and still is in the list a user has saved.
const FORMER_DEFAULT_HOST_LABEL: &str = "Local Daemon";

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

/// The computers the app can work on. This one is always among them, and exactly one is the default.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHostsStore {
    /// The default host. GoodVibes before 4.5.0 kept the last one chosen here and reads the file only with it.
    #[serde(default)]
    pub active_host_id: String,
    pub hosts: Vec<DesktopHostProfile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub left_out: Vec<LeftOutHost>,
    /// Where the list is that couldn't be read. Only for the page.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub put_aside: Option<String>,
}

/// An entry of the list that can't be used. It stays in the file, for an app that can use it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeftOutHost {
    /// Its own, or a number when it has none or another host has the same.
    pub id: String,
    pub why: String,
    pub entry: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostsFile {
    hosts: Vec<serde_json::Value>,
    #[serde(default)]
    left_out: Vec<LeftOutHost>,
}

/// The computer a window is on, as its page tells.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShownHost {
    /// Which one of the list it is. None for one that isn't in it.
    #[serde(default)]
    pub host_id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub route_tier: String,
    pub is_connected: bool,
    /// The page or the chat that is open, as in the address of the page: `session/<id>`, `settings`.
    #[serde(default)]
    pub shows: Option<String>,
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
        other => Err(format!(
            "\"{other}\" is no way to reach a computer. Those are local, lan, tailscale, relay, ssh and public."
        )),
    }
}

fn validate_desktop_host_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return Err("The address must not be empty or contain spaces, \"?\" or \"#\".".to_string());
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
        return Err("The address must begin with https://, and one of this computer with http://.".to_string());
    };
    let authority = rest.split('/').next().unwrap_or("");
    let (host, _port) = parse_authority(authority)?;
    if !is_tls && !is_loopback_host(&host) {
        return Err(format!(
            "\"{host}\" is another computer, so its address must begin with https://."
        ));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

fn validate_desktop_host_profile(profile: DesktopHostProfile) -> Result<DesktopHostProfile, String> {
    let id = profile.id.trim().to_string();
    if !is_valid_safe_host_id(&id) {
        return Err(format!(
            "Its ID in the list, \"{id}\", must have 1 to 64 letters, digits, dots, hyphens or underscores, and no two dots in a row."
        ));
    }
    let url = validate_desktop_host_url(&profile.url)?;
    let relay_url = match profile.relay_url {
        Some(ref r) if !r.trim().is_empty() => Some(validate_desktop_host_url(r)?),
        _ => None,
    };
    let route_tier = normalize_desktop_route_tier(&profile.route_tier)?;
    let cleaned_label = sanitize_notification_text(&profile.label, 80);
    let label = if id == DEFAULT_HOST_ID && cleaned_label == FORMER_DEFAULT_HOST_LABEL {
        DEFAULT_HOST_LABEL.to_string()
    } else if cleaned_label.is_empty() {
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

fn this_computer() -> DesktopHostProfile {
    DesktopHostProfile {
        id: DEFAULT_HOST_ID.to_string(),
        label: DEFAULT_HOST_LABEL.to_string(),
        url: "http://127.0.0.1:4878".to_string(),
        relay_url: None,
        route_tier: DEFAULT_HOST_ID.to_string(),
        is_default: false,
    }
}

/// Gives each computer a name of its own: the first one called something keeps it, the others get the next free number, as
/// `ownNames` in `packages/contracts` gives it. This computer always keeps its name.
fn tell_apart(hosts: &mut [DesktopHostProfile]) {
    let key = |name: &str| name.trim().to_lowercase();
    let mut taken: HashSet<String> = hosts.iter().map(|host| key(&host.label)).collect();
    let mut kept: HashSet<String> = hosts.iter().filter(|host| host.id == DEFAULT_HOST_ID).map(|host| key(&host.label)).collect();
    for host in hosts.iter_mut().filter(|host| host.id != DEFAULT_HOST_ID) {
        if kept.insert(key(&host.label)) {
            continue;
        }
        let name = host.label.trim();
        let numbered = name.rsplit_once(' ').and_then(|(base, number)| {
            let is_number = number.len() < 10 && number.bytes().all(|b| b.is_ascii_digit());
            number.parse::<u32>().ok().filter(|_| is_number).map(|number| (base.to_string(), number))
        });
        let (base, number) = numbered.unwrap_or_else(|| (name.to_string(), 1));
        if let Some(own) = (number + 1..).map(|next| format!("{base} {next}")).find(|own| !taken.contains(&key(own))) {
            taken.insert(key(&own));
            host.label = own;
        }
    }
}

/// Puts this computer into the list when it is missing, and leaves one default: the first, or else this computer.
fn store_of(mut hosts: Vec<DesktopHostProfile>) -> DesktopHostsStore {
    if !hosts.iter().any(|h| h.id == DEFAULT_HOST_ID) {
        hosts.insert(0, this_computer());
    }
    tell_apart(&mut hosts);
    let default_id = hosts
        .iter()
        .find(|h| h.is_default)
        .map_or_else(|| DEFAULT_HOST_ID.to_string(), |h| h.id.clone());
    for host in &mut hosts {
        host.is_default = host.id == default_id;
    }
    DesktopHostsStore {
        active_host_id: default_id,
        hosts,
        left_out: Vec::new(),
        put_aside: None,
    }
}

pub fn default_desktop_hosts_store() -> DesktopHostsStore {
    store_of(Vec::new())
}

pub fn format_desktop_window_title(shown: &ShownHost) -> String {
    let label = sanitize_notification_text(&shown.label, 64);
    let tier = sanitize_notification_text(&shown.route_tier, 24);
    if label.is_empty() {
        return "GoodVibes".to_string();
    }
    let over = if tier.is_empty() {
        String::new()
    } else {
        format!(" [{tier}]")
    };
    let state = if shown.is_connected {
        ""
    } else {
        " (not connected)"
    };
    format!("GoodVibes — {label}{over}{state}")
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
    let read = fs::read_to_string(&path).map_err(|e| e.to_string());
    let list = match read.and_then(|raw| serde_json::from_str::<HostsFile>(&raw).map_err(|e| e.to_string())) {
        Ok(list) => list,
        Err(why) => return DesktopHostsStore { put_aside: put_aside(&path, &why), ..default_desktop_hosts_store() },
    };
    let mut hosts: Vec<DesktopHostProfile> = Vec::new();
    let mut left_out: Vec<LeftOutHost> = Vec::new();
    let earlier = list.left_out.into_iter().map(|host| (host.id, host.entry));
    let entries = list.hosts.into_iter().map(|entry| {
        let id = entry.get("id").and_then(|id| id.as_str()).unwrap_or_default().to_string();
        (id, entry)
    });
    for (id, entry) in entries.chain(earlier) {
        let host = serde_json::from_value::<DesktopHostProfile>(entry.clone())
            .map_err(|_| "Its entry in the list is not complete.".to_string())
            .and_then(validate_desktop_host_profile)
            .and_then(|host| {
                let is_twice = hosts.iter().any(|other| other.id == host.id);
                if is_twice { Err("It is in the list twice.".to_string()) } else { Ok(host) }
            });
        match host {
            Ok(host) => hosts.push(host),
            Err(why) => left_out.push(LeftOutHost { id, why, entry }),
        }
    }
    let mut taken: HashSet<String> = hosts.iter().map(|host| host.id.clone()).collect();
    for host in &mut left_out {
        let own = std::mem::take(&mut host.id);
        let names = std::iter::once(own).chain((1..).map(|nth| format!("#{nth}")));
        host.id = names.filter(|id| !id.is_empty()).find(|id| !taken.contains(id)).unwrap_or_default();
        taken.insert(host.id.clone());
    }
    DesktopHostsStore { left_out, ..store_of(hosts) }
}

/// Moves a list that can't be read out of the way of the next one. Gives back where it is then.
fn put_aside(path: &Path, why: &str) -> Option<String> {
    let place = (1..)
        .map(|nth| path.with_extension(if nth == 1 { "json.unreadable".to_string() } else { format!("json.unreadable-{nth}") }))
        .find(|place| fs::symlink_metadata(place).is_err())?;
    let moved = fs::rename(path, &place);
    eprintln!("GoodVibes can't read {}: {why}. Moved to {}: {moved:?}", path.display(), place.display());
    moved.ok().map(|()| place.display().to_string())
}

/// Makes the folder if it isn't there. Only the account GoodVibes runs as can open it.
pub(crate) fn ensure_safe_state_dir(data_dir: &Path) -> Result<(), String> {
    let folder = data_dir.display();
    let no_folder = || format!("{folder} must be a folder and not a link, so that GoodVibes can keep its data there.");
    if fs::symlink_metadata(data_dir).is_ok_and(|meta| !meta.is_dir()) {
        return Err(no_folder());
    }
    fs::create_dir_all(data_dir).map_err(|e| format!("The folder {folder} could not be made: {e}"))?;
    if !fs::symlink_metadata(data_dir).is_ok_and(|meta| meta.is_dir()) {
        return Err(no_folder());
    }
    #[cfg(unix)]
    fs::set_permissions(data_dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("The folder {folder} could not be set so that only your account can open it: {e}"))?;
    Ok(())
}

/// Atomically persist `<data_dir>/desktop-hosts.json` with strict `0600` permissions on Unix.
pub fn save_desktop_hosts_to(data_dir: &Path, store: &DesktopHostsStore) -> Result<(), String> {
    ensure_safe_state_dir(data_dir)?;
    let path = data_dir.join("desktop-hosts.json");
    let failed = |e: std::io::Error| format!("The list of your computers could not be saved in {}: {e}", path.display());
    if fs::symlink_metadata(&path).is_ok_and(|meta| !meta.is_file()) {
        return Err(format!("{} must be a file and not a link, so that your computers can be kept there.", path.display()));
    }
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = data_dir.join(format!("desktop-hosts.{}.{seq}.tmp", std::process::id()));
    let serialized = serde_json::to_string_pretty(store).map_err(|e| failed(e.into()))?;
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path).map_err(failed)?;
    file.write_all(serialized.as_bytes())
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.flush())
        .map_err(failed)?;
    #[cfg(unix)]
    {
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    drop(file);
    fs::rename(&tmp_path, &path).map_err(failed)
}

pub fn save_desktop_host_in(
    data_dir: &Path,
    profile: DesktopHostProfile,
) -> Result<DesktopHostsStore, String> {
    let valid = validate_desktop_host_profile(profile)?;
    let DesktopHostsStore { mut hosts, mut left_out, .. } = load_desktop_hosts_from(data_dir);
    left_out.retain(|host| host.id != valid.id);
    if valid.is_default {
        for h in &mut hosts {
            h.is_default = false;
        }
    }
    if let Some(slot) = hosts.iter_mut().find(|h| h.id == valid.id) {
        *slot = valid;
    } else {
        hosts.push(valid);
    }
    let store = DesktopHostsStore { left_out, ..store_of(hosts) };
    save_desktop_hosts_to(data_dir, &store)?;
    Ok(store)
}

pub fn remove_desktop_host_in(data_dir: &Path, host_id: &str) -> Result<DesktopHostsStore, String> {
    if host_id == DEFAULT_HOST_ID {
        return Err("This computer stays in the list.".to_string());
    }
    let DesktopHostsStore { mut hosts, mut left_out, .. } = load_desktop_hosts_from(data_dir);
    hosts.retain(|h| h.id != host_id);
    left_out.retain(|host| host.id != host_id);
    let store = DesktopHostsStore { left_out, ..store_of(hosts) };
    save_desktop_hosts_to(data_dir, &store)?;
    Ok(store)
}
