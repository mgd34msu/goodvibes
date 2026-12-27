use crate::discovery::parse_authority;
use crate::hosts::is_valid_safe_host_id;
use crate::preview_window::PREVIEW_WINDOW_LABEL;
use crate::sanitize_notification_text;

/// A web address that may go to the browser. No shell reads it, so whatever a page can have in its address may stand in it,
/// but nobody's name or password.
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or("Only addresses that begin with http:// or https:// can be opened in the browser.")?;
    let host_part = rest.split(['/', '?', '#']).next().unwrap_or("");
    let _ = parse_authority(host_part)?;
    if host_part.contains('\\') || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("This is no web address.".to_string());
    }
    Ok(trimmed.to_string())
}

fn leads_nowhere(link: &str) -> String {
    format!("\"{}\" leads to nothing in GoodVibes.", sanitize_notification_text(link, 200))
}

fn validate_session_segment(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn validate_plugin_route_key(key: &str) -> bool {
    if key.is_empty()
        || key.len() > 160
        || key.starts_with('/')
        || key.ends_with('/')
        || key.contains("..")
        || key.contains('\\')
        || key.contains('?')
        || key.contains('#')
    {
        return false;
    }
    let segments: Vec<&str> = key.split('/').collect();
    if segments.is_empty() || segments.len() > 2 {
        return false;
    }
    segments.into_iter().all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    })
}

fn validate_host_subroute(sub: &str) -> Result<String, String> {
    let trimmed = sub.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    match trimmed {
        "chat" | "work" | "library" | "personal" | "places" | "phone" | "settings" | "plugins" => {
            Ok(format!("/{trimmed}"))
        }
        _ => {
            if let Some(sid) = trimmed.strip_prefix("session/") {
                if validate_session_segment(sid) {
                    return Ok(format!("/session/{sid}"));
                }
            }
            if let Some(pkey) = trimmed.strip_prefix("plugins/") {
                if validate_plugin_route_key(pkey) {
                    return Ok(format!("/plugins/{pkey}"));
                }
            }
            Err(leads_nowhere(trimmed))
        }
    }
}

fn validate_host_route_tail(tail: &str) -> Result<String, String> {
    if tail.is_empty()
        || tail.chars().any(|c| c.is_control() || c.is_whitespace())
        || tail.contains('?')
        || tail.contains('#')
        || tail.contains('\\')
    {
        return Err(leads_nowhere(tail));
    }
    let trimmed = tail.trim_end_matches('/');
    let (host_id, subroute) = match trimmed.split_once('/') {
        Some((id, rest)) => (id, rest),
        None => (trimmed, ""),
    };
    if !is_valid_safe_host_id(host_id) {
        return Err(leads_nowhere(tail));
    }
    let suffix = validate_host_subroute(subroute)?;
    Ok(format!("index.html#/host/{host_id}{suffix}"))
}

/// Validate an allowlisted internal destination route for opening a secondary GoodVibes window.
pub fn validate_window_route(route: Option<&str>) -> Result<String, String> {
    let raw = route.map(str::trim).unwrap_or("");
    if raw.chars().any(|c| c.is_control()) {
        return Err(leads_nowhere(raw));
    }
    match raw {
        "" | "#/chat" | "/chat" | "index.html" => Ok("index.html#/chat".to_string()),
        "#/work" | "/work" => Ok("index.html#/work".to_string()),
        "#/library" | "/library" => Ok("index.html#/library".to_string()),
        "#/personal" | "/personal" => Ok("index.html#/personal".to_string()),
        "#/places" | "/places" => Ok("index.html#/places".to_string()),
        "#/phone" | "/phone" => Ok("index.html#/phone".to_string()),
        "#/settings" | "/settings" => Ok("index.html#/settings".to_string()),
        "#/plugins" | "/plugins" => Ok("index.html#/plugins".to_string()),
        _ => {
            if let Some(id) = raw
                .strip_prefix("#/session/")
                .or_else(|| raw.strip_prefix("/session/"))
            {
                if validate_session_segment(id) {
                    return Ok(format!("index.html#/session/{id}"));
                }
            }
            if let Some(pkey) = raw
                .strip_prefix("#/plugins/")
                .or_else(|| raw.strip_prefix("/plugins/"))
            {
                if validate_plugin_route_key(pkey) {
                    return Ok(format!("index.html#/plugins/{pkey}"));
                }
            }
            if let Some(host_tail) = raw
                .strip_prefix("#/host/")
                .or_else(|| raw.strip_prefix("/host/"))
            {
                return validate_host_route_tail(host_tail);
            }
            Err(leads_nowhere(raw))
        }
    }
}

/// Strictly map a `goodvibes://` deep-link URL to an allowlisted internal hash route.
pub fn parse_deep_link_route(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(leads_nowhere(trimmed));
    }
    let rest = trimmed
        .strip_prefix("goodvibes://")
        .ok_or_else(|| leads_nowhere(trimmed))?;
    let host_or_path = rest.trim_matches('/');
    match host_or_path {
        "" | "chat" => Ok("index.html#/chat".to_string()),
        "work" => Ok("index.html#/work".to_string()),
        "library" => Ok("index.html#/library".to_string()),
        "personal" => Ok("index.html#/personal".to_string()),
        "places" => Ok("index.html#/places".to_string()),
        "phone" => Ok("index.html#/phone".to_string()),
        "settings" => Ok("index.html#/settings".to_string()),
        "plugins" => Ok("index.html#/plugins".to_string()),
        _ => {
            if let Some(id) = host_or_path.strip_prefix("session/") {
                if validate_session_segment(id) {
                    return Ok(format!("index.html#/session/{id}"));
                }
            }
            if let Some(pkey) = host_or_path.strip_prefix("plugins/") {
                if validate_plugin_route_key(pkey) {
                    return Ok(format!("index.html#/plugins/{pkey}"));
                }
            }
            if let Some(host_tail) = host_or_path.strip_prefix("host/") {
                return validate_host_route_tail(host_tail);
            }
            Err(leads_nowhere(trimmed))
        }
    }
}

/// Pick the preferred existing window label: `"main"` if present, otherwise the first live window
/// in deterministic lexicographical order. The preview window is none of GoodVibes' own.
pub fn select_primary_window_label<'a, I>(labels: I) -> Option<&'a str>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut fallback: Option<&'a str> = None;
    for label in labels {
        if label == "main" {
            return Some(label);
        }
        if !label.is_empty() && label != PREVIEW_WINDOW_LABEL && fallback.is_none_or(|cur| label < cur) {
            fallback = Some(label);
        }
    }
    fallback
}
