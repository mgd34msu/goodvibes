pub mod daemon;
mod dictation;
pub mod discovery;
pub mod files;
mod key_repeat_guard;
pub mod hosts;
pub mod installed;
mod saved_dictations;
#[cfg(target_os = "linux")]
mod links;
pub mod media;
mod notifications;
mod appimage_env;
#[cfg(unix)]
mod page_storage;
pub mod preview_ports;
pub mod preview_window;
pub mod routes;
mod saved_files;
pub mod single_instance;
mod update;
pub mod window_state;

#[cfg(test)]
mod tests;

pub use daemon::{
    collect_daemon_boot_diagnostics_in, daemon_boot_log_path, prepare_daemon_boot_log,
    read_daemon_boot_log_tail, terminate_live_local_daemon_in, DaemonBootDiagnostics,
    DaemonBootErrorPayload, DaemonReadyPayload, DaemonRestartResult, DaemonWaitingPayload,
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
    load_desktop_hosts_from, remove_desktop_host_in, save_desktop_host_in, save_desktop_hosts_to,
    DesktopHostProfile, DesktopHostsStore, ShownHost, SwitchHostPayload, DEFAULT_HOST_ID,
    DEFAULT_HOST_LABEL,
};
pub use installed::{daemon_binary_candidates, newest_first};
pub use media::{
    parse_screenshot_mode, resolve_whisper_model_candidates, select_screenshot_backend,
    select_speech_backend, DesktopSpeechResult, ScreenshotBackend, ScreenshotMode,
    SpeechBackendPlan,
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
pub use update::answer_without_window;
pub use window_state::{
    clamp_window_state, clamp_window_state_to_monitors, load_window_state_from,
    save_window_state_to, step_zoom_level, MonitorBounds, WindowState, ZoomAction,
};

use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use daemon::{
    ask_to_start_without_secrets, ensure_local_daemon_and_notify, get_last_boot_error,
    restart_local_daemon_and_notify, DaemonBootTracker,
};
use dictation::{
    end_last_recording, end_recording, is_recording, transcribe_desktop_speech_blocking,
    write_down_dictation_blocking, Turn,
};
use saved_dictations::{kept_dictations_blocking, Kept, KeptDictation};
use discovery::discover_daemon_blocking;
use files::{open_with_system, open_workspace_file_blocking, reveal_in_file_manager_blocking};
use media::capture_desktop_screenshot_blocking;
use preview_ports::close_ports_of;
use preview_window::{close_preview_window_blocking, open_preview_window_blocking};
use saved_files::{
    clear_unfinished, forget_files_of, is_a_file_arriving, note_of_files, read_note, save_piece, SavedPiece,
};
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
use single_instance::SingleInstanceGuard;
use update::{
    app_on_disk, remember_place, route_of, start_again_if_wanted, start_again_with, update_app,
    windows_in, AppOnDisk, KeptWindow,
};
use window_state::{
    apply_window_state, apply_window_zoom, capture_window_state, follow_window, forget_window,
    persist_window_state_now, PlainWindows, WindowZoomState,
};

struct PendingDeepLink(Mutex<Option<String>>);

/// Which computer each window is on, and which window the menus speak of.
#[derive(Default)]
struct ShownHosts {
    by_window: HashMap<String, ShownHost>,
    in_front: Option<String>,
    /// What the dot in the menus stands at.
    marked: Option<String>,
}

struct WindowHosts(Mutex<ShownHosts>);

pub(crate) static NEXT_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);
static SETUP_COMPLETE: AtomicBool = AtomicBool::new(false);

const HOST_MENU_ITEM_PREFIX: &str = "host-switch:";
/// In the menu of the tray and of the windows.
const QUIT_MENU_ITEM: &str = "quit";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub version: String,
    pub platform: String,
    pub state_dir: String,
    pub is_desktop: bool,
    /// What this computer is called in its network, for the list of devices on another one.
    pub computer_name: Option<String>,
}

#[cfg(unix)]
fn computer_name() -> Option<String> {
    let mut name = [0_u8; 256];
    // SAFETY: the buffer is as long as it is said to be, and the last byte stays zero
    let failed = unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() - 1) } != 0;
    if failed {
        return None;
    }
    let text = std::ffi::CStr::from_bytes_until_nul(&name).ok()?.to_str().ok()?;
    (!text.is_empty()).then(|| text.to_string())
}

#[cfg(not(unix))]
fn computer_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok().filter(|name| !name.is_empty())
}

pub(crate) fn sanitize_notification_text(raw: &str, max_len: usize) -> String {
    raw.chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_len)
        .collect::<String>()
        .trim()
        .to_string()
}

/// Does what takes its time without holding up the windows. Only a fault of the app itself leaves it without a result.
async fn beside<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "Something went wrong in the desktop app. Try it again.".to_string())
}

#[tauri::command]
async fn discover_daemon() -> Result<DaemonDiscovery, String> {
    beside(discover_daemon_blocking).await?
}

#[tauri::command]
fn get_desktop_info() -> DesktopInfo {
    DesktopInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        state_dir: resolve_v4_home().display().to_string(),
        is_desktop: true,
        computer_name: computer_name(),
    }
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    let address = validate_external_url(&url)?;
    beside(move || open_with_system(address, None)).await?
}

/// Every window tells of the same thing with the same `tag`, and the first one is shown.
#[tauri::command]
fn send_notification(app: tauri::AppHandle, window: tauri::WebviewWindow, note: Note) -> Result<(), String> {
    static SHOWN: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    if !SHOWN.lock().map_err(|e| e.to_string())?.insert(note.tag.clone()) {
        return Ok(());
    }
    let shown = app.state::<WindowHosts>().0.lock().map_err(|e| e.to_string())?.by_window.get(window.label()).cloned();
    let from = window.label().to_string();
    let in_one_line = |text: &str, max: usize| {
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let shown = sanitize_notification_text(&text, max);
        if text.chars().count() > max { format!("{shown}…") } else { shown }
    };
    let (title, body) = (in_one_line(&note.title, 120), in_one_line(&note.body, 300));
    let handle = app.clone();
    notifications::show(&app, title, body, Box::new(move |token| open_note(&handle, &note, &from, shown, token)));
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Note {
    title: String,
    body: String,
    tag: String,
    /// The chat it is about.
    session_id: String,
    /// What a window on that computer shows when it is pressed.
    route: String,
}

/// Shows what a notification is about in a window on that computer: one with that chat, the one that told of it, any other, or
/// a new one.
fn open_note(
    app: &tauri::AppHandle,
    note: &Note,
    from: &str,
    on: Option<ShownHost>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] token: Option<String>,
) {
    let host = on.as_ref().and_then(|on| on.host_id.as_deref());
    let chat = format!("session/{}", note.session_id);
    let label = app.state::<WindowHosts>().0.lock().ok().and_then(|shown| {
        let is_there = |shown: &&ShownHost| shown.host_id.as_deref() == host && (host.is_some() || Some(&shown.label) == on.as_ref().map(|on| &on.label));
        let mut there: Vec<_> = shown.by_window.iter().filter(|(_, shown)| is_there(shown)).collect();
        there.sort_by_key(|(label, shown)| (shown.shows.as_deref() != Some(&chat), *label != from));
        there.first().map(|(label, _)| label.to_string())
    });
    if let Some(win) = label.and_then(|label| app.get_webview_window(&label)) {
        #[cfg(target_os = "linux")]
        if let (Some(token), Ok(window)) = (token, win.gtk_window()) {
            use gtk::prelude::GtkWindowExt;
            window.set_startup_id(&token);
        }
        deliver_deep_link_to_window(&win, &note.route);
        return;
    }
    let route = host.map_or_else(|| "#/chat".to_string(), |host| format!("#/host/{host}/{chat}"));
    let handle = app.clone();
    std::thread::spawn(move || {
        let _ = build_new_window(&handle, Some(&route));
    });
}

/// What the first window shows. The others that open with it have their own place in their address.
#[tauri::command]
fn take_pending_deep_link(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PendingDeepLink>,
) -> Option<String> {
    if window.label() != "main" {
        return None;
    }
    state.0.lock().ok().and_then(|mut g| g.take())
}

#[tauri::command]
async fn open_preview_window(
    app: tauri::AppHandle,
    url: String,
    title: Option<String>,
) -> Result<String, String> {
    beside(move || open_preview_window_blocking(&app, &url, title.as_deref())).await?
}

#[tauri::command]
fn is_preview_window_open(app: tauri::AppHandle) -> bool {
    app.get_webview_window(PREVIEW_WINDOW_LABEL).is_some()
}

/// The pages offer to close it only while it is there.
pub(crate) fn tell_of_preview_window(app: &tauri::AppHandle, is_open: bool) {
    emit_webview_app_event(app, "goodvibes:preview-window", &is_open);
}

#[tauri::command]
async fn close_preview_window(app: tauri::AppHandle) -> Result<bool, String> {
    beside(move || close_preview_window_blocking(&app)).await?
}

/// The bytes of a PNG, and none when the person gave it up.
#[tauri::command]
async fn capture_desktop_screenshot(
    mode: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    beside(move || capture_desktop_screenshot_blocking(mode.as_deref()))
        .await?
        .map(|picture| tauri::ipc::Response::new(picture.unwrap_or_default()))
}

#[tauri::command]
async fn transcribe_desktop_speech(
    window: tauri::WebviewWindow,
    language: Option<String>,
) -> Result<DesktopSpeechResult, String> {
    let page = window.clone();
    let turn = Turn::next(window.label(), move || {
        emit_webview_window_event(&page, "goodvibes:dictation-has-sound", &());
    });
    beside(move || transcribe_desktop_speech_blocking(turn, language.as_deref())).await
}

/// The dictations nobody has put into a message yet.
#[tauri::command]
async fn kept_dictations() -> Result<Vec<KeptDictation>, String> {
    beside(kept_dictations_blocking).await
}

#[tauri::command]
async fn write_down_dictation(
    id: String,
    language: Option<String>,
) -> Result<DesktopSpeechResult, String> {
    beside(move || write_down_dictation_blocking(&id, language.as_deref())).await?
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
    piece: Option<String>,
    is_last: bool,
) -> Result<SavedPiece, String> {
    let places = window.path();
    let folder = places
        .download_dir()
        .or_else(|_| places.home_dir().map(|home| home.join("Downloads")))
        .map_err(|e| format!("The Downloads folder was not found: {e}"))?;
    beside(move || save_piece(&folder, &note_of_files(), window.label(), file, &name, piece.as_deref(), is_last)).await?
}

#[tauri::command]
async fn reveal_in_file_manager(path: String, workspace_root: String) -> Result<(), String> {
    beside(move || reveal_in_file_manager_blocking(&path, &workspace_root)).await?
}

#[tauri::command]
async fn open_workspace_file(path: String, workspace_root: String) -> Result<(), String> {
    beside(move || open_workspace_file_blocking(&path, &workspace_root)).await?
}

fn build_new_window(app: &tauri::AppHandle, route: Option<&str>) -> Result<String, String> {
    build_window(app, route, None)
}

/// What a page may use without a question of the web view. GoodVibes' own pages only record when the user calls or has turned the
/// wake word on, and macOS asks once itself. On Linux there is no question, and what isn't allowed here is refused.
fn may_use(window: &str, kind: PermissionKind) -> PermissionResponse {
    let is_allowed = kind == PermissionKind::Microphone || (kind == PermissionKind::Camera && cfg!(target_os = "linux"));
    if is_allowed && window != PREVIEW_WINDOW_LABEL {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Default
    }
}

/// The web view of Linux gives a page no microphone and no camera until it is told to.
#[cfg(target_os = "linux")]
fn let_page_record(win: &tauri::WebviewWindow) {
    let _ = win.with_webview(|webview| {
        use webkit2gtk::{SettingsExt, WebViewExt};
        if let Some(settings) = WebViewExt::settings(&webview.inner()) {
            settings.set_enable_media_stream(true);
        }
    });
}

/// `nth` is the place a window had among those the app was started again with. The page takes from it what was kept for it.
fn build_window(app: &tauri::AppHandle, route: Option<&str>, nth: Option<usize>) -> Result<String, String> {
    let safe_route = validate_window_route(route)?;
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = format!("goodvibes-win-{seq}");
    let url = WebviewUrl::App(PathBuf::from(safe_route));
    let win = WebviewWindowBuilder::new(app, &label, url)
        .title("GoodVibes")
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 580.0)
        // Files that are dropped are for the page, as in the main window (`dragDropEnabled`).
        .disable_drag_drop_handler()
        .initialization_script(nth.map(|nth| format!("window.goodvibesWindow = {nth};")).unwrap_or_default())
        .build()
        .map_err(|e| format!("The window could not be opened: {e}"))?;
    #[cfg(target_os = "linux")]
    let_page_record(&win);
    follow_window(&win);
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

/// What "Reload" and the zoom are for: the window with the focus, also when that is the preview.
fn focused_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let focused = app.webview_windows().into_values().find(|win| win.is_focused().unwrap_or(false));
    focused.or_else(|| window_in_front(app))
}

/// The window of GoodVibes used last, also while a menu, the tray or the preview has the focus.
fn window_in_front(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let label = app
        .state::<WindowHosts>()
        .0
        .lock()
        .ok()
        .and_then(|shown| shown.in_front.clone());
    label
        .and_then(|label| app.get_webview_window(&label))
        .or_else(|| find_primary_window(app))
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

/// Tells every window of GoodVibes. The page in the preview window is somebody else's and hears nothing of it.
pub(crate) fn emit_webview_app_event<T: Serialize>(
    app: &tauri::AppHandle,
    event_name: &str,
    payload: &T,
) {
    for (label, win) in app.webview_windows() {
        if label != PREVIEW_WINDOW_LABEL {
            emit_webview_window_event(&win, event_name, payload);
        }
    }
}

fn emit_webview_window_event<T: Serialize>(
    win: &tauri::WebviewWindow,
    event_name: &str,
    payload: &T,
) {
    if let (Ok(js_name), Ok(raw_detail)) = (
        serde_json::to_string(event_name),
        serde_json::to_string(payload),
    ) {
        let js_detail = escape_js_json_literal(&raw_detail);
        let _ = win.eval(format!(
            "window.dispatchEvent(new CustomEvent({js_name}, {{ detail: {js_detail} }}));"
        ));
    }
}

fn deliver_deep_link_to_window(win: &tauri::WebviewWindow, hash_route: &str) {
    focus_window(win);
    if let Ok(js_hash) = serde_json::to_string(hash_route) {
        let _ = win.eval(format!(
            "window.location.hash = {js_hash}; window.dispatchEvent(new CustomEvent('goodvibes:deep-link', {{ detail: {js_hash} }}));"
        ));
    }
}

fn dispatch_runtime_deep_link(app: &tauri::AppHandle, hash_route: String) {
    if let Some(win) = find_primary_window(app) {
        deliver_deep_link_to_window(&win, &hash_route);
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
        deliver_deep_link_to_window(&win, &hash_route);
        return Ok(hash_route);
    }
    let route_for_window = hash_route.clone();
    beside(move || build_new_window(&app, Some(&route_for_window))).await??;
    Ok(hash_route)
}

#[tauri::command]
async fn open_new_window(app: tauri::AppHandle, route: Option<String>) -> Result<String, String> {
    beside(move || build_new_window(&app, route.as_deref())).await?
}

#[tauri::command]
async fn start_local_daemon(app: tauri::AppHandle) -> Result<DaemonRestartResult, String> {
    beside(move || ensure_local_daemon_and_notify(&app, &resolve_v4_home())).await
}

#[tauri::command]
async fn get_daemon_boot_diagnostics(app: tauri::AppHandle) -> Result<DaemonBootDiagnostics, String> {
    let last_error = get_last_boot_error(&app);
    beside(move || collect_daemon_boot_diagnostics_in(&resolve_v4_home(), last_error)).await
}

#[tauri::command]
async fn restart_local_daemon(app: tauri::AppHandle) -> Result<DaemonRestartResult, String> {
    beside(move || restart_local_daemon_and_notify(&app, &resolve_v4_home())).await
}

#[tauri::command]
async fn start_without_secrets() -> Result<(), String> {
    beside(|| ask_to_start_without_secrets(&resolve_v4_home())).await?
}

/// The app that starts the next time, for a page that offers to start it when it is another version.
#[tauri::command]
async fn get_app_on_disk() -> Result<AppOnDisk, String> {
    beside(app_on_disk).await
}

#[tauri::command]
async fn look_for_app_update() -> Result<serde_json::Value, String> {
    beside(|| update_app(true, &mut |_| {})).await?
}

#[tauri::command]
async fn install_app_update(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    beside(move || update_app(false, &mut |state| emit_webview_app_event(&app, "goodvibes:app-update", state))).await?
}

/// The windows that are opened again when the app is started again, in that order: the main one first.
fn windows_to_keep(app: &tauri::AppHandle) -> Vec<(String, tauri::WebviewWindow)> {
    let mut windows: Vec<_> = app.webview_windows().into_iter().collect();
    windows.retain(|(label, _)| label != PREVIEW_WINDOW_LABEL);
    windows.sort_by_key(|(label, _)| (label != "main", label.len(), label.clone()));
    windows
}

/// Runs a script in the page of each window, and waits for what it gives back. Pages that hang are no longer waited for once
/// the app is asked again to start again.
fn ask_pages(app: &tauri::AppHandle, script: impl Fn(usize) -> String) -> Vec<String> {
    static IS_ASKING: AtomicBool = AtomicBool::new(false);
    if IS_ASKING.swap(true, Ordering::AcqRel) {
        return Vec::new();
    }
    let windows = windows_to_keep(app);
    let (tell, answers) = std::sync::mpsc::channel();
    for (nth, (_, win)) in windows.iter().enumerate() {
        let tell = tell.clone();
        let _ = win.eval_with_callback(script(nth), move |answer| {
            let _ = tell.send(answer);
        });
    }
    drop(tell);
    let answers = answers.iter().take(windows.len()).collect();
    IS_ASKING.store(false, Ordering::Release);
    answers
}

/// Has the page in each window keep what is typed and open there for the window that takes its place. A long text goes into
/// the database of the browser, which takes a moment. Whoever asks again to start again no longer waits for that.
fn keep_pages(app: &tauri::AppHandle) {
    static IS_WAITING: AtomicBool = AtomicBool::new(false);
    ask_pages(app, |nth| {
        format!("window.dispatchEvent(new CustomEvent('goodvibes:app-ends', {{ detail: {nth} }}))")
    });
    let is_again = IS_WAITING.swap(true, Ordering::AcqRel);
    let is_keeping = || ask_pages(app, |_| "window.goodvibesKeeps === true".to_string()).iter().any(|answer| answer == "true");
    while !is_again && is_keeping() {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Whether a page still sends a file. One that was loaded anew in the middle of it can leave the first pieces behind.
fn is_a_page_saving(app: &tauri::AppHandle) -> bool {
    is_a_file_arriving() && ask_pages(app, |_| "window.goodvibesSaves > 0".to_string()).iter().any(|answer| answer == "true")
}

/// Those windows as they are now.
fn windows_now(app: &tauri::AppHandle) -> Vec<KeptWindow> {
    let hosts = app.state::<WindowHosts>();
    let shown = hosts.0.lock().map(|shown| shown.by_window.clone()).unwrap_or_default();
    windows_to_keep(app)
        .iter()
        .map(|(label, win)| KeptWindow {
            route: shown.get(label).and_then(route_of),
            state: capture_window_state(win),
        })
        .collect()
}

/// Starts the app that is in its place now, with the same windows.
#[tauri::command]
async fn restart_desktop_app(app: tauri::AppHandle) -> Result<(), String> {
    if is_recording() {
        return Err("End the dictation first, then start the app again.".to_string());
    }
    beside(move || {
        if is_a_page_saving(&app) {
            return Err("A file is still being saved. Start the app again when that is done.".to_string());
        }
        keep_pages(&app);
        start_again_with(windows_now(&app));
        app.exit(0);
        Ok(())
    })
    .await?
}

fn build_hosts_submenu(
    app: &tauri::AppHandle,
    store: &DesktopHostsStore,
    marked: Option<&str>,
) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    let mut sub = SubmenuBuilder::new(app, "Hosts");
    for host in &store.hosts {
        let marker = if marked == Some(host.id.as_str()) {
            "● "
        } else {
            "  "
        };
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
    marked: Option<&str>,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let is_mac = cfg!(target_os = "macos");
    let mut app_menu = SubmenuBuilder::new(app, "GoodVibes")
        .item(
            &MenuItemBuilder::with_id("new-window", "New Window")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("open-settings", "Settings…")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
        .separator();
    if is_mac {
        app_menu = app_menu
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, None)?);
    } else {
        // GTK has none of its own
        app_menu = app_menu.item(
            &MenuItemBuilder::with_id(QUIT_MENU_ITEM, "Quit")
                .accelerator("Ctrl+Q")
                .build(app)?,
        );
    }
    let app_menu = app_menu.build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;
    let hosts_menu = build_hosts_submenu(app, store, marked)?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .item(
            &MenuItemBuilder::with_id("view-reload", "Reload")
                .accelerator("CmdOrCtrl+R")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("toggle-inspector", "Show or Hide the Side Panel")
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
    let menu = MenuBuilder::new(app).items(&[&app_menu, &edit_menu, &hosts_menu, &view_menu]);
    if !is_mac {
        return menu.build();
    }
    // macOS has these keys only for what stands in a menu
    let window_menu = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;
    menu.item(&window_menu).build()
}

fn build_tray_menu(
    app: &tauri::AppHandle,
    store: &DesktopHostsStore,
    marked: Option<&str>,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let hosts_menu = build_hosts_submenu(app, store, marked)?;
    MenuBuilder::new(app)
        .item(&MenuItemBuilder::with_id("tray-show", "Show GoodVibes").build(app)?)
        .item(&MenuItemBuilder::with_id("new-window", "New Window").build(app)?)
        .separator()
        .item(&hosts_menu)
        .separator()
        .item(&MenuItemBuilder::with_id(QUIT_MENU_ITEM, "Quit").build(app)?)
        .build()
}

fn draw_host_menus(app: &tauri::AppHandle, store: &DesktopHostsStore, marked: Option<&str>) {
    if let Ok(menu) = build_app_menu(app, store, marked) {
        let _ = app.set_menu(menu);
    }
    if let Some(tray) = app.tray_by_id("goodvibes-tray") {
        if let Ok(tray_menu) = build_tray_menu(app, store, marked) {
            let _ = tray.set_menu(Some(tray_menu));
        }
    }
}

/// Changes what is known of the windows, and moves the dot in the menus when the one in front is on another host now.
fn note_shown_hosts(app: &tauri::AppHandle, change: impl FnOnce(&mut ShownHosts)) {
    let primary = find_primary_window(app).map(|win| win.label().to_string());
    let marked = {
        let state = app.state::<WindowHosts>();
        let Ok(mut shown) = state.0.lock() else {
            return;
        };
        change(&mut shown);
        let marked = shown
            .in_front
            .as_ref()
            .filter(|label| shown.by_window.contains_key(*label))
            .or(primary.as_ref())
            .and_then(|label| shown.by_window.get(label))
            .and_then(|host| host.host_id.clone());
        if marked == shown.marked {
            return;
        }
        shown.marked.clone_from(&marked);
        marked
    };
    draw_host_menus(app, &read_desktop_hosts(), marked.as_deref());
}

/// The list, with the place of an earlier one that couldn't be read since this app was started.
fn read_desktop_hosts() -> DesktopHostsStore {
    static PUT_ASIDE: Mutex<Option<String>> = Mutex::new(None);
    let store = load_desktop_hosts_from(&resolve_v4_home());
    let mut earlier = PUT_ASIDE.lock().unwrap_or_else(PoisonError::into_inner);
    let put_aside = store.put_aside.or_else(|| earlier.take());
    earlier.clone_from(&put_aside);
    DesktopHostsStore { put_aside, ..store }
}

fn announce_hosts(app: &tauri::AppHandle, store: &DesktopHostsStore) {
    let marked = app
        .state::<WindowHosts>()
        .0
        .lock()
        .ok()
        .and_then(|shown| shown.marked.clone());
    draw_host_menus(app, store, marked.as_deref());
    emit_webview_app_event(app, "goodvibes:hosts-changed", store);
}

/// A host was chosen in the menu: the window in front goes there, when it can be reached.
fn choose_host(app: &tauri::AppHandle, host_id: &str) {
    if let Some(win) = window_in_front(app) {
        focus_window(&win);
        let payload = SwitchHostPayload {
            host_id: host_id.to_string(),
        };
        emit_webview_window_event(&win, "goodvibes:switch-host", &payload);
    } else {
        let handle = app.clone();
        let route = format!("#/host/{host_id}");
        std::thread::spawn(move || {
            let _ = build_new_window(&handle, Some(&route));
        });
    }
}

#[tauri::command]
fn list_desktop_hosts() -> DesktopHostsStore {
    read_desktop_hosts()
}

#[tauri::command]
fn save_desktop_host(
    app: tauri::AppHandle,
    host: DesktopHostProfile,
) -> Result<DesktopHostsStore, String> {
    let store = save_desktop_host_in(&resolve_v4_home(), host)?;
    announce_hosts(&app, &store);
    Ok(store)
}

#[tauri::command]
fn remove_desktop_host(
    app: tauri::AppHandle,
    host_id: String,
) -> Result<DesktopHostsStore, String> {
    let store = remove_desktop_host_in(&resolve_v4_home(), &host_id)?;
    announce_hosts(&app, &store);
    Ok(store)
}

/// The page tells which computer it is on, at the start and with every change.
#[tauri::command]
fn show_desktop_host(app: tauri::AppHandle, window: tauri::WebviewWindow, host: ShownHost) {
    let _ = window.set_title(&format_desktop_window_title(&host));
    note_shown_hosts(&app, |shown| {
        shown.by_window.insert(window.label().to_string(), host);
    });
}

pub fn run() {
    remember_place();
    let mut kept_windows = windows_in(std::env::args().skip(1)).into_iter();
    // Another app with data of its own may hold it for as long as it runs, so only the app that ended for this one is waited for
    #[cfg(unix)]
    let wait_for_storage = std::time::Duration::from_secs(if kept_windows.len() > 0 { 10 } else { 1 });
    let main_window = kept_windows.next().unwrap_or_default();
    let cold_deep_link = std::env::args()
        .skip(1)
        .find_map(|arg| parse_deep_link_route(&arg).ok())
        .map(|route| route.trim_start_matches("index.html").to_string())
        .or_else(|| main_window.route.clone());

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
    #[cfg(target_os = "linux")]
    appimage_env::remember_plugins(&resolve_v4_home());
    #[cfg(unix)]
    page_storage::wait_until_free(wait_for_storage);

    #[cfg_attr(any(target_os = "macos", target_os = "ios"), allow(unused_mut))]
    let mut builder = tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(cold_deep_link)))
        .manage(DaemonBootTracker(Mutex::new(None)))
        .manage(WindowZoomState(Mutex::new(HashMap::new())))
        .manage(PlainWindows::default())
        .manage(WindowHosts(Mutex::default()))
        .on_permission_request(|webview, kind| may_use(webview.label(), kind))
        // Nobody is left to end a recording or to send the rest of a file when the page is loaded again or its window closed
        .on_page_load(|webview, load| {
            if load.event() == PageLoadEvent::Started {
                end_recording(webview.label());
                forget_files_of(webview.label());
                close_ports_of(webview.label());
            }
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Destroyed => {
                forget_window(window.app_handle(), window.label());
                if window.label() == PREVIEW_WINDOW_LABEL {
                    tell_of_preview_window(window.app_handle(), false);
                    return;
                }
                end_recording(window.label());
                forget_files_of(window.label());
                close_ports_of(window.label());
                note_shown_hosts(window.app_handle(), |shown| {
                    shown.by_window.remove(window.label());
                    if shown.in_front.as_deref() == Some(window.label()) {
                        shown.in_front = None;
                    }
                });
            }
            tauri::WindowEvent::Focused(true) if window.label() != PREVIEW_WINDOW_LABEL => {
                note_shown_hosts(window.app_handle(), |shown| {
                    shown.in_front = Some(window.label().to_string());
                });
            }
            _ => {}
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

            #[cfg(target_os = "linux")]
            std::thread::spawn(|| links::take_links(&resolve_v4_home()));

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
            let initial_hosts = read_desktop_hosts();
            let menu = build_app_menu(app.handle(), &initial_hosts, None)?;
            let _ = app.set_menu(menu);
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            key_repeat_guard::watch();
            app.on_menu_event(|app_handle, event| {
                let id = event.id().as_ref();
                // The zoom goes on for as long as its keys are held
                if !matches!(id, "zoom-in" | "zoom-out") {
                    key_repeat_guard::spend();
                }
                if let Some(host_id) = id.strip_prefix(HOST_MENU_ITEM_PREFIX) {
                    choose_host(app_handle, host_id);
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
                        if let Some(win) = window_in_front(app_handle) {
                            focus_window(&win);
                            emit_webview_window_event(&win, "goodvibes:open-settings", &());
                        } else {
                            let handle = app_handle.clone();
                            std::thread::spawn(move || {
                                let _ = build_new_window(&handle, Some("#/settings"));
                            });
                        }
                    }
                    "view-reload" => {
                        if let Some(win) = focused_window(app_handle) {
                            let _ = win.reload();
                        }
                    }
                    "toggle-inspector" => {
                        if let Some(win) = window_in_front(app_handle) {
                            focus_window(&win);
                            emit_webview_window_event(&win, "goodvibes:toggle-inspector", &());
                        }
                    }
                    "zoom-in" => {
                        if let Some(win) = focused_window(app_handle) {
                            apply_window_zoom(app_handle, &win, ZoomAction::In);
                        }
                    }
                    "zoom-out" => {
                        if let Some(win) = focused_window(app_handle) {
                            apply_window_zoom(app_handle, &win, ZoomAction::Out);
                        }
                    }
                    "zoom-reset" => {
                        if let Some(win) = focused_window(app_handle) {
                            apply_window_zoom(app_handle, &win, ZoomAction::Reset);
                        }
                    }
                    "tray-show" => {
                        show_or_open_window(app_handle);
                    }
                    QUIT_MENU_ITEM => {
                        if let Some(win) = find_primary_window(app_handle) {
                            persist_window_state_now(&win);
                        }
                        app_handle.exit(0);
                    }
                    _ => {}
                }
            });

            // System Tray with Show / New Window / Hosts submenu / Quit actions
            if let Ok(tray_menu) = build_tray_menu(app.handle(), &initial_hosts, None) {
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
                #[cfg(target_os = "linux")]
                let_page_record(&win);
                if let Some(state) = main_window.state.or_else(|| load_window_state_from(&resolve_v4_home())) {
                    apply_window_state(&win, state);
                }
                // Reveal window only after geometry is validated and positioned (eliminates startup flash)
                let _ = win.show();
                let _ = win.set_focus();
                follow_window(&win);
            }
            if kept_windows.len() > 0 {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    for (KeptWindow { route, state }, nth) in kept_windows.zip(1..) {
                        let label = build_window(&handle, route.as_deref(), Some(nth));
                        let win = label.ok().and_then(|label| handle.get_webview_window(&label));
                        if let Some((win, state)) = win.zip(state) {
                            apply_window_state(&win, state);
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
            open_new_window,
            open_deep_link,
            take_pending_deep_link,
            start_local_daemon,
            get_daemon_boot_diagnostics,
            restart_local_daemon,
            start_without_secrets,
            get_app_on_disk,
            look_for_app_update,
            install_app_update,
            restart_desktop_app,
            list_desktop_hosts,
            save_desktop_host,
            remove_desktop_host,
            show_desktop_host,
            open_preview_window,
            is_preview_window_open,
            close_preview_window,
            preview_ports::open_preview_port,
            preview_ports::next_preview_connection,
            preview_ports::read_preview_connection,
            preview_ports::write_preview_connection,
            preview_ports::close_preview_connection,
            preview_ports::close_preview_port,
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
        if let tauri::RunEvent::Exit = &event {
            start_again_if_wanted();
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
