use serde::{Deserialize, Serialize};
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

struct PendingDeepLink(Mutex<Option<String>>);

static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);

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

/// Returns true iff `host` is a strict local loopback address.
pub fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim().trim_start_matches('[').trim_end_matches(']');
    normalized.eq_ignore_ascii_case("localhost")
        || normalized == "127.0.0.1"
        || normalized == "::1"
}

/// Returns true iff `url` uses one of `allowed_schemes` and targets a strict loopback `host:port`
/// with zero userinfo (`@`), control chars, or whitespace.
pub fn is_valid_loopback_url(url: &str, allowed_schemes: &[&str]) -> bool {
    let trimmed = url.trim();
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Some(rest) = allowed_schemes
        .iter()
        .find_map(|scheme| trimmed.strip_prefix(scheme))
    else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let (host, port_str) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((h, tail)) = after_bracket.split_once(']') else {
            return false;
        };
        let Some(p) = tail.strip_prefix(':') else {
            return false;
        };
        (h, p)
    } else {
        let Some((h, p)) = authority.rsplit_once(':') else {
            return false;
        };
        (h, p)
    };
    if !is_loopback_host(host) {
        return false;
    }
    matches!(port_str.parse::<u16>(), Ok(p) if p > 0)
}

/// Read daemon discovery metadata from `<data_dir>/daemon.json`, verifying loopback binding.
pub fn read_daemon_discovery_from(data_dir: &Path) -> Result<DaemonDiscovery, String> {
    let path = data_dir.join("daemon.json");
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let parsed = serde_json::from_str::<DaemonDiscovery>(&raw)
        .map_err(|e| format!("Invalid daemon.json: {e}"))?;
    if parsed.port == 0 {
        return Err("Refusing port 0 in daemon.json".to_string());
    }
    if !is_loopback_host(&parsed.host) {
        return Err(format!(
            "Refusing non-loopback daemon discovery host: {}",
            parsed.host
        ));
    }
    if !is_valid_loopback_url(&parsed.ws_url, &["ws://"]) {
        return Err("Refusing non-loopback daemon WebSocket URL in daemon.json".to_string());
    }
    if !is_valid_loopback_url(&parsed.url, &["http://"]) {
        return Err("Refusing non-loopback daemon HTTP URL in daemon.json".to_string());
    }
    Ok(parsed)
}

/// Check whether a discovered local daemon is actively accepting loopback TCP connections.
/// Prevents stale `daemon.json` files (left behind after a crash or reboot) from skipping daemon startup.
pub fn is_daemon_reachable(discovery: &DaemonDiscovery) -> bool {
    if discovery.port == 0 {
        // Explicit remote GOODVIBES_DAEMON_URL override does not use local autostart
        return true;
    }
    let normalized = discovery
        .host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    let addr = if normalized == "::1" {
        SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), discovery.port)
    } else {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), discovery.port)
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

/// Resolve daemon discovery checking `GOODVIBES_DAEMON_URL` override before `daemon.json`.
pub fn resolve_daemon_discovery(data_dir: &Path) -> Result<DaemonDiscovery, String> {
    if let Ok(raw_url) = std::env::var("GOODVIBES_DAEMON_URL") {
        let trimmed = raw_url.trim();
        if !trimmed.is_empty() {
            let safe = validate_external_url(trimmed)?;
            let ws_url = if let Some(rest) = safe.strip_prefix("https://") {
                format!("wss://{}/ws", rest.trim_end_matches('/'))
            } else if let Some(rest) = safe.strip_prefix("http://") {
                format!("ws://{}/ws", rest.trim_end_matches('/'))
            } else {
                return Err("GOODVIBES_DAEMON_URL must start with http:// or https://".to_string());
            };
            let token = std::env::var("GOODVIBES_DAEMON_TOKEN").unwrap_or_default();
            return Ok(DaemonDiscovery {
                pid: 0,
                host: "127.0.0.1".to_string(),
                port: 0,
                url: safe,
                ws_url,
                token,
            });
        }
    }
    read_daemon_discovery_from(data_dir)
}

/// Strict allowlist validator for opening external URLs from the desktop shell.
/// Permits standard query strings (`&`, `%`, `=`, `?`, `#`) while rejecting non-HTTP(S) schemes,
/// empty hosts, control characters, whitespace, and shell metacharacters.
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "Only http:// and https:// URLs may be opened externally".to_string())?;
    let host_part = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host_part.is_empty() || host_part.starts_with('.') {
        return Err("URL must include a valid host".to_string());
    }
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

#[tauri::command]
fn discover_daemon() -> Result<DaemonDiscovery, String> {
    let disc = resolve_daemon_discovery(&resolve_v4_home())?;
    if !is_daemon_reachable(&disc) {
        return Err(format!("Local daemon on {}:{} is not reachable yet", disc.host, disc.port));
    }
    Ok(disc)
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

#[tauri::command]
fn open_deep_link(app: tauri::AppHandle, url: String) -> Result<String, String> {
    let route = parse_deep_link_route(&url)?;
    let hash_route = route.trim_start_matches("index.html").to_string();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        if let Ok(js_hash) = serde_json::to_string(&hash_route) {
            let _ = win.eval(format!("window.location.hash = {js_hash};"));
        }
        let _ = app.emit("goodvibes:deep-link", &hash_route);
        return Ok(hash_route);
    }
    open_new_window(app, Some(hash_route))
}

#[tauri::command]
fn open_new_window(app: tauri::AppHandle, route: Option<String>) -> Result<String, String> {
    let safe_route = validate_window_route(route.as_deref())?;
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("goodvibes-win-{seq}");
    let url = WebviewUrl::App(PathBuf::from(safe_route));
    WebviewWindowBuilder::new(&app, &label, url)
        .title("GoodVibes")
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 580.0)
        .build()
        .map_err(|e| format!("Failed to open new window: {e}"))?;
    Ok(label)
}

#[tauri::command]
fn start_local_daemon() -> Result<String, String> {
    // Check sibling executable dir, ~/.goodvibes/bin, ~/.local/bin, then PATH
    let mut candidates: Vec<(PathBuf, bool)> = Vec::new();
    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_dirs.push(dir.to_path_buf());
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let h = PathBuf::from(home);
        search_dirs.push(h.join(".goodvibes").join("bin"));
        search_dirs.push(h.join(".local").join("bin"));
    }
    for dir in &search_dirs {
        let d_bin = dir.join("goodvibes-daemon");
        if d_bin.is_file() {
            candidates.push((d_bin, false));
        }
        let cli_bin = dir.join("goodvibes");
        if cli_bin.is_file() {
            candidates.push((cli_bin, true));
        }
    }
    candidates.push((PathBuf::from("goodvibes-daemon"), false));
    candidates.push((PathBuf::from("goodvibes"), true));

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
    Err("Could not find `goodvibes-daemon` or `goodvibes` in sibling dir, ~/.goodvibes/bin, ~/.local/bin, or PATH".to_string())
}

pub fn run() {
    let cold_deep_link = std::env::args()
        .skip(1)
        .find_map(|arg| parse_deep_link_route(&arg).ok())
        .map(|route| route.trim_start_matches("index.html").to_string());

    let app = tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(cold_deep_link)))
        .setup(|app| {
            // Auto-start local daemon if discovery is missing OR stale/unreachable on loopback
            let no_autostart = std::env::var("GOODVIBES_NO_AUTOSTART_DAEMON")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            let live_daemon = resolve_daemon_discovery(&resolve_v4_home())
                .ok()
                .filter(is_daemon_reachable)
                .is_some();
            if !no_autostart && !live_daemon {
                let _ = start_local_daemon();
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
                    let _ = open_new_window(app_handle.clone(), None);
                } else if event.id().as_ref() == "tray-show" {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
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
                            if let Some(win) = tray.app_handle().get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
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
                    if let Some(win) = _app_handle.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                        if let Ok(js_hash) = serde_json::to_string(&hash_route) {
                            let _ = win.eval(format!("window.location.hash = {js_hash};"));
                        }
                        let _ = _app_handle.emit("goodvibes:deep-link", &hash_route);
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

    #[test]
    fn validates_external_urls_strictly() {
        assert!(validate_external_url("https://github.com/goodvibes").is_ok());
        assert!(validate_external_url("https://example.com/search?q=hello%20world&tab=issues#top").is_ok());
        assert!(validate_external_url("http://127.0.0.1:4878").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
        assert!(validate_external_url("https://example.com/$(whoami)").is_err());
        assert!(validate_external_url("https://example.com/;rm").is_err());
    }

    #[test]
    fn validates_loopback_and_reads_discovery() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("::1"));
        assert!(!is_loopback_host("0.0.0.0"));
        assert!(!is_loopback_host("192.168.1.10"));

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

        // Reject non-loopback host in daemon.json
        let bad = DaemonDiscovery {
            host: "10.0.0.5".to_string(),
            ..payload.clone()
        };
        fs::write(
            dir.join("daemon.json"),
            serde_json::to_string(&bad).expect("serialize"),
        )
        .expect("write");
        assert!(read_daemon_discovery_from(&dir).is_err());

        // Reject userinfo (@) bypass in ws_url
        let bad_ws = DaemonDiscovery {
            ws_url: "ws://127.0.0.1:4878@attacker.example/ws".to_string(),
            ..payload
        };
        fs::write(
            dir.join("daemon.json"),
            serde_json::to_string(&bad_ws).expect("serialize"),
        )
        .expect("write");
        assert!(read_daemon_discovery_from(&dir).is_err());

        assert!(validate_window_route(Some("#/work")).is_ok());
        assert!(validate_window_route(Some("/../../etc/passwd")).is_err());
        assert!(validate_window_route(Some("/index.html?ws=ws://evil")).is_err());

        assert_eq!(parse_deep_link_route("goodvibes://chat").expect("chat"), "index.html#/chat");
        assert_eq!(parse_deep_link_route("goodvibes://work").expect("work"), "index.html#/work");
        assert_eq!(parse_deep_link_route("goodvibes://places").expect("places"), "index.html#/places");
        assert_eq!(parse_deep_link_route("goodvibes://settings").expect("settings"), "index.html#/settings");
        assert_eq!(parse_deep_link_route("goodvibes://session/sess_abc-123").expect("session"), "index.html#/session/sess_abc-123");
        assert!(parse_deep_link_route("goodvibes://session/../etc").is_err());
        assert!(parse_deep_link_route("https://goodvibes.dev/chat").is_err());
        assert!(parse_deep_link_route("goodvibes://chat?ws=ws://evil").is_err());

        // Verify live vs stale daemon TCP liveness check
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let bound_port = listener.local_addr().expect("addr").port();
        let live_disc = DaemonDiscovery {
            pid: 99,
            host: "127.0.0.1".to_string(),
            port: bound_port,
            url: format!("http://127.0.0.1:{bound_port}"),
            ws_url: format!("ws://127.0.0.1:{bound_port}/ws"),
            token: "tok".to_string(),
        };
        assert!(is_daemon_reachable(&live_disc));
        drop(listener);
        assert!(!is_daemon_reachable(&live_disc));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn persists_and_clamps_window_state() {
        let dir = std::env::temp_dir().join(format!("gv-tauri-win-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        save_window_state_to(
            &dir,
            WindowState {
                width: 200,
                height: 99999,
                x: Some(100),
                y: Some(50),
                maximized: true,
            },
        )
        .expect("save");
        let loaded = load_window_state_from(&dir).expect("load");
        assert_eq!(loaded.width, 800);
        assert_eq!(loaded.height, 4320);
        assert!(loaded.maximized);
        let _ = fs::remove_dir_all(&dir);
    }
}
