pub mod daemon;
mod dictation;
pub mod discovery;
pub mod files;
pub mod hosts;
mod kept_dictations;
pub mod media;
pub mod preview_window;
pub mod routes;
mod saved_files;
pub mod single_instance;
pub mod window_state;

#[cfg(test)]
mod tests;

pub use daemon::{
    collect_daemon_boot_diagnostics_in, daemon_binary_candidates, daemon_boot_log_path,
    prepare_daemon_boot_log, read_daemon_boot_log_tail, terminate_live_local_daemon_in,
    DaemonBootDiagnostics, DaemonBootErrorPayload, DaemonReadyPayload, DaemonRestartResult,
    DaemonWaitingPayload,
};
pub use discovery::{
    home_holder, is_daemon_pid_alive, is_daemon_reachable, is_loopback_host, is_valid_loopback_url,
    probe_daemon_health, read_daemon_discovery_from, resolve_daemon_discovery,
    resolve_daemon_discovery_with_env, resolve_v4_home, DaemonDiscovery, HomeHolder,
};
pub use files::{
    resolve_contained_workspace_path, resolve_open_file_target, resolve_reveal_target,
};
pub use hosts::{
    default_desktop_hosts_store, format_desktop_window_title, is_valid_safe_host_id,
    load_desktop_hosts_from, save_desktop_host_in, save_desktop_hosts_to, switch_desktop_host_in,
    DesktopHostProfile, DesktopHostsStore, SwitchHostPayload, DEFAULT_HOST_ID, DEFAULT_HOST_LABEL,
};
pub use media::{
    build_screenshot_result_from_bytes, encode_base64, parse_png_dimensions,
    parse_screenshot_mode, read_bounded_png_file, resolve_whisper_model_candidates,
    select_screenshot_backend, select_speech_backend, DesktopSpeechResult, ScreenshotBackend,
    ScreenshotCaptureResult, ScreenshotMode, SpeechBackendPlan, MAX_SCREENSHOT_BYTES,
};
pub use preview_window::{
    format_preview_window_title, validate_preview_window_url, PREVIEW_WINDOW_LABEL,
};
pub use routes::{
    parse_deep_link_route, select_primary_window_label, validate_external_url,
    validate_window_route,
};
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub use single_instance::SingleInstanceAcquire;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub use single_instance::{
    try_acquire_single_instance_in, SingleInstanceHandle, SingleInstanceListener,
};
pub use single_instance::{
    decode_single_instance_message, encode_single_instance_message, SingleInstanceMessage,
};
pub use window_state::{
    clamp_window_state, clamp_window_state_to_monitors, load_window_state_from,
    save_window_state_to, step_zoom_level, MonitorBounds, WindowState, ZoomAction,
};

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use daemon::{
    ensure_local_daemon_and_notify, get_last_boot_error, restart_local_daemon_and_notify,
    DaemonBootTracker,
};
use dictation::{
    end_last_recording, end_recording, transcribe_desktop_speech_blocking,
    write_down_dictation_blocking, Turn,
};
use kept_dictations::{kept_dictations_blocking, Kept, KeptDictation};
use discovery::discover_daemon_blocking;
use files::{open_workspace_file_blocking, reveal_in_file_manager_blocking};
use media::capture_desktop_screenshot_blocking;
use preview_window::{close_preview_window_blocking, open_preview_window_blocking};
use routes::extract_host_id_from_hash_route;
use saved_files::{clear_unfinished, forget_files_of, note_of_files, read_note, save_piece, SavedPiece};
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
use single_instance::SingleInstanceGuard;
use window_state::{
    apply_window_zoom, cleanup_window_zoom_state, collect_window_monitors,
    persist_window_state_now, WindowStateDebouncer, WindowZoomState,
};

struct PendingDeepLink(Mutex<Option<String>>);

pub(crate) static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);
static SETUP_COMPLETE: AtomicBool = AtomicBool::new(false);

const HOST_MENU_ITEM_PREFIX: &str = "host-switch:";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub version: String,
    pub platform: String,
    pub state_dir: String,
    pub is_desktop: bool,
}

pub(crate) fn spawn_and_reap(mut cmd: Command) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| format!("Spawn failed: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

pub(crate) fn sanitize_notification_text(raw: &str, max_len: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_len)
        .collect::<String>()
        .trim()
        .to_string()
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
    Ok(())
}

#[tauri::command]
fn take_pending_deep_link(state: tauri::State<'_, PendingDeepLink>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

#[tauri::command]
async fn open_preview_window(
    app: tauri::AppHandle,
    url: String,
    title: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_preview_window_blocking(&app, &url, title.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to join preview window task: {e}"))?
}

#[tauri::command]
async fn close_preview_window(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || close_preview_window_blocking(&app))
        .await
        .map_err(|e| format!("Failed to join close preview window task: {e}"))?
}

#[tauri::command]
async fn capture_desktop_screenshot(
    mode: Option<String>,
) -> Result<ScreenshotCaptureResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        capture_desktop_screenshot_blocking(mode.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to join screenshot capture task: {e}"))?
}

#[tauri::command]
async fn transcribe_desktop_speech(
    window: tauri::WebviewWindow,
    language: Option<String>,
) -> Result<DesktopSpeechResult, String> {
    let turn = Turn::next(window.label());
    tauri::async_runtime::spawn_blocking(move || {
        transcribe_desktop_speech_blocking(turn, language.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to join speech transcription task: {e}"))
}

/// The dictations nobody has put into a message yet.
#[tauri::command]
async fn kept_dictations() -> Result<Vec<KeptDictation>, String> {
    tauri::async_runtime::spawn_blocking(kept_dictations_blocking)
        .await
        .map_err(|e| format!("Failed to join dictation list task: {e}"))
}

#[tauri::command]
async fn write_down_dictation(
    id: String,
    language: Option<String>,
) -> Result<DesktopSpeechResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_down_dictation_blocking(&id, language.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to join speech transcription task: {e}"))?
}

#[tauri::command]
fn stop_writing_dictation(id: String) -> Result<(), String> {
    Kept::find(&id).map(|kept| kept.stop_writing())
}

#[tauri::command]
fn discard_dictation(id: String) -> Result<(), String> {
    Kept::find(&id).map(|kept| kept.discard())
}

#[tauri::command]
fn end_desktop_speech(window: tauri::WebviewWindow) {
    end_recording(window.label());
}

#[tauri::command]
async fn save_file_piece(
    window: tauri::WebviewWindow,
    file: Option<u64>,
    name: String,
    piece: String,
    is_last: bool,
) -> Result<SavedPiece, String> {
    let places = window.path();
    let folder = places
        .download_dir()
        .or_else(|_| places.home_dir().map(|home| home.join("Downloads")))
        .map_err(|e| format!("The Downloads folder was not found: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        save_piece(&folder, &note_of_files(), window.label(), file, &name, &piece, is_last)
    })
    .await
    .map_err(|e| format!("Failed to join save file task: {e}"))?
}

#[tauri::command]
async fn reveal_in_file_manager(path: String, workspace_root: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        reveal_in_file_manager_blocking(&path, &workspace_root)
    })
    .await
    .map_err(|e| format!("Failed to join reveal file task: {e}"))?
}

#[tauri::command]
async fn open_workspace_file(path: String, workspace_root: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_workspace_file_blocking(&path, &workspace_root)
    })
    .await
    .map_err(|e| format!("Failed to join open workspace file task: {e}"))?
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

pub(crate) fn emit_webview_app_event<T: Serialize>(
    app: &tauri::AppHandle,
    event_name: &str,
    payload: &T,
) {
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

#[tauri::command]
async fn start_local_daemon(app: tauri::AppHandle) -> Result<DaemonRestartResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ensure_local_daemon_and_notify(&app, &resolve_v4_home())
    })
    .await
    .map_err(|e| format!("Failed to join daemon start task: {e}"))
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

#[tauri::command]
async fn restart_local_daemon(app: tauri::AppHandle) -> Result<DaemonRestartResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        restart_local_daemon_and_notify(&app, &resolve_v4_home())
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
        .manage(WindowZoomState(Mutex::new(HashMap::new())))
        // Nobody is left to end a recording or to send the rest of a file when the page is loaded again or its window closed
        .on_page_load(|webview, load| {
            if load.event() == PageLoadEvent::Started {
                end_recording(webview.label());
                forget_files_of(webview.label());
            }
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                end_recording(window.label());
                forget_files_of(window.label());
            }
        });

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

            let unfinished = read_note(&note_of_files());
            if !unfinished.is_empty() {
                std::thread::spawn(move || clear_unfinished(&unfinished, &note_of_files()));
            }

            // Auto-start local daemon on a background thread so UI creation never blocks on TCP health probes
            let no_autostart = std::env::var("GOODVIBES_NO_AUTOSTART_DAEMON")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            if !no_autostart {
                let app_handle = app.handle().clone();
                std::thread::spawn(move || {
                    let _ = ensure_local_daemon_and_notify(&app_handle, &resolve_v4_home());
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
            open_new_window,
            open_deep_link,
            take_pending_deep_link,
            start_local_daemon,
            get_daemon_boot_diagnostics,
            restart_local_daemon,
            list_desktop_hosts,
            save_desktop_host,
            switch_desktop_host,
            open_preview_window,
            close_preview_window,
            capture_desktop_screenshot,
            transcribe_desktop_speech,
            end_desktop_speech,
            kept_dictations,
            write_down_dictation,
            stop_writing_dictation,
            discard_dictation,
            save_file_piece,
            reveal_in_file_manager,
            open_workspace_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while building GoodVibes desktop");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::ExitRequested { .. } = &event {
            if let Some(win) = find_primary_window(app_handle) {
                persist_window_state_now(&win);
            }
        }
        if let tauri::RunEvent::Exit = &event {
            end_last_recording();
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
