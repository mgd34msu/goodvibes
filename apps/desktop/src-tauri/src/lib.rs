use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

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

/// Resolve the isolated GoodVibes v4 state directory (`GOODVIBES_HOME` or `~/.goodvibes/next`).
pub fn resolve_v4_home() -> PathBuf {
    if let Ok(explicit) = std::env::var("GOODVIBES_HOME") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".goodvibes").join("next")
}

/// Read daemon discovery metadata from `<data_dir>/daemon.json`.
pub fn read_daemon_discovery_from(data_dir: &Path) -> Result<DaemonDiscovery, String> {
    let path = data_dir.join("daemon.json");
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    serde_json::from_str::<DaemonDiscovery>(&raw)
        .map_err(|e| format!("Invalid daemon.json: {e}"))
}

/// Strict allowlist validator for opening external URLs from the desktop shell.
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Only http:// and https:// URLs may be opened externally".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '$' | ';' | '|' | '&' | '<' | '>' | '^' | '%'))
    {
        return Err("URL contains unsafe characters".to_string());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
fn discover_daemon() -> Result<DaemonDiscovery, String> {
    read_daemon_discovery_from(&resolve_v4_home())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let safe = validate_external_url(&url)?;
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(&safe);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(&safe);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &safe]);
        c
    };
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open URL: {e}"))
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![discover_daemon, open_external_url])
        .run(tauri::generate_context!())
        .expect("error while running GoodVibes desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_external_urls_strictly() {
        assert!(validate_external_url("https://github.com/goodvibes").is_ok());
        assert!(validate_external_url("http://127.0.0.1:4878").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
    }

    #[test]
    fn reads_daemon_discovery_file() {
        let dir = std::env::temp_dir().join(format!("gv-tauri-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let payload = DaemonDiscovery {
            pid: 1234,
            host: "127.0.0.1".to_string(),
            port: 4878,
            url: "http://127.0.0.1:4878".to_string(),
            ws_url: "ws://127.0.0.1:4878/ws".to_string(),
            token: "tok_test".to_string(),
        };
        fs::write(
            dir.join("daemon.json"),
            serde_json::to_string(&payload).expect("serialize"),
        )
        .expect("write");

        let loaded = read_daemon_discovery_from(&dir).expect("read");
        assert_eq!(loaded, payload);
        let _ = fs::remove_dir_all(&dir);
    }
}
