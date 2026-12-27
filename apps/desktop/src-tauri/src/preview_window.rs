use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use crate::discovery::is_valid_loopback_url;
use crate::{sanitize_notification_text, tell_of_preview_window};

pub const PREVIEW_WINDOW_LABEL: &str = "goodvibes-preview";

/// Strictly validate a preview window URL:
/// - Only `http://` or `https://`
/// - Strictly local loopback authority (`127.0.0.1`, `localhost`, or `[::1]`) with explicit non-zero port
/// - Zero embedded credentials (`@`), zero control characters, zero whitespace, zero shell/HTML metachars
/// - Valid parsed `tauri::Url`
pub fn validate_preview_window_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Preview window URL must not be empty".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '<' | '>' | '\\')
    }) {
        return Err("Preview window URL contains disallowed characters".to_string());
    }
    if !is_valid_loopback_url(trimmed, &["http://", "https://"]) {
        return Err(
            "Preview window URL must be a loopback http:// or https:// URL with an explicit port (127.0.0.1, localhost, or [::1]) without credentials"
                .to_string(),
        );
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|e| format!("Invalid preview window URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Preview window URL must use http:// or https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Preview window URL must not contain credentials".to_string());
    }
    Ok(parsed.to_string())
}

pub fn format_preview_window_title(title: Option<&str>) -> String {
    let cleaned = title
        .map(|t| sanitize_notification_text(t, 80))
        .unwrap_or_default();
    if cleaned.is_empty() {
        "GoodVibes Preview".to_string()
    } else {
        format!("GoodVibes Preview — {cleaned}")
    }
}

pub(crate) fn open_preview_window_blocking(
    app: &tauri::AppHandle,
    url: &str,
    title: Option<&str>,
) -> Result<String, String> {
    let safe_url = validate_preview_window_url(url)?;
    let parsed = tauri::Url::parse(&safe_url)
        .map_err(|e| format!("Invalid preview window URL: {e}"))?;
    let safe_title = format_preview_window_title(title);

    if let Some(existing) = app.get_webview_window(PREVIEW_WINDOW_LABEL) {
        existing
            .navigate(parsed)
            .map_err(|e| format!("Failed navigating preview window: {e}"))?;
        let _ = existing.set_title(&safe_title);
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(PREVIEW_WINDOW_LABEL.to_string());
    }

    let win = WebviewWindowBuilder::new(app, PREVIEW_WINDOW_LABEL, WebviewUrl::External(parsed))
        .title(&safe_title)
        .inner_size(1120.0, 760.0)
        .min_inner_size(420.0, 360.0)
        .build()
        .map_err(|e| format!("Failed creating preview window: {e}"))?;
    let _ = win.show();
    let _ = win.set_focus();
    tell_of_preview_window(app, true);
    Ok(PREVIEW_WINDOW_LABEL.to_string())
}

pub(crate) fn close_preview_window_blocking(app: &tauri::AppHandle) -> Result<bool, String> {
    let Some(existing) = app.get_webview_window(PREVIEW_WINDOW_LABEL) else {
        return Ok(false);
    };
    existing
        .close()
        .map_err(|e| format!("Failed closing preview window: {e}"))?;
    Ok(true)
}
