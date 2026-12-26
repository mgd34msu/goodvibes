use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;

use crate::discovery::resolve_v4_home;
use crate::hosts::ensure_safe_state_dir;
use crate::NEXT_WINDOW_SEQ;

pub(crate) const WINDOW_ZOOM_MIN: f64 = 0.5;
pub(crate) const WINDOW_ZOOM_MAX: f64 = 2.5;
const WINDOW_ZOOM_STEP: f64 = 0.1;

pub(crate) struct WindowZoomState(pub(crate) Mutex<HashMap<String, f64>>);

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

/// Gives a window the place and the size it had, as far as the monitors are still there.
pub(crate) fn apply_window_state(win: &tauri::WebviewWindow, state: WindowState) {
    let validated = clamp_window_state_to_monitors(state, &collect_window_monitors(win));
    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
        validated.width as f64,
        validated.height as f64,
    )));
    if let (Some(x), Some(y)) = (validated.x, validated.y) {
        let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    }
    if validated.maximized {
        let _ = win.maximize();
    }
}

pub(crate) fn capture_window_state(win: &tauri::WebviewWindow) -> Option<WindowState> {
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

pub(crate) fn persist_window_state_now(win: &tauri::WebviewWindow) {
    if let Some(state) = capture_window_state(win) {
        let _ = save_window_state_to(&resolve_v4_home(), state);
    }
}

pub(crate) struct WindowStateDebouncer {
    seq: AtomicU64,
    pending: AtomicBool,
}

impl WindowStateDebouncer {
    pub(crate) fn new() -> Self {
        Self {
            seq: AtomicU64::new(0),
            pending: AtomicBool::new(false),
        }
    }

    pub(crate) fn cancel_pending(&self) {
        self.seq.fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn schedule(self: &Arc<Self>, win: &tauri::WebviewWindow) {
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

pub(crate) fn cleanup_window_zoom_state(app: &tauri::AppHandle, label: &str) {
    if let Ok(mut map) = app.state::<WindowZoomState>().0.lock() {
        map.remove(label);
    }
}

pub(crate) fn window_zoom(app: &tauri::AppHandle, label: &str) -> Option<f64> {
    app.state::<WindowZoomState>().0.lock().ok()?.get(label).copied()
}

pub(crate) fn set_window_zoom(app: &tauri::AppHandle, win: &tauri::WebviewWindow, zoom: f64) {
    let zoom = zoom.clamp(WINDOW_ZOOM_MIN, WINDOW_ZOOM_MAX);
    if let Ok(mut map) = app.state::<WindowZoomState>().0.lock() {
        map.insert(win.label().to_string(), zoom);
    }
    let _ = win.set_zoom(zoom);
}

pub(crate) fn apply_window_zoom(app: &tauri::AppHandle, win: &tauri::WebviewWindow, action: ZoomAction) {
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
