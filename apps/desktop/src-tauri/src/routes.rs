use crate::discovery::parse_authority;
use crate::hosts::is_valid_safe_host_id;

/// Strict allowlist validator for opening external URLs from the desktop shell.
/// Permits standard query strings (`&`, `%`, `=`, `?`, `#`) while rejecting non-HTTP(S) schemes,
/// embedded userinfo (`@`), invalid authorities/ports, control characters, whitespace, and shell metacharacters.
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "Only http:// and https:// URLs may be opened externally".to_string())?;
    let host_part = rest.split(['/', '?', '#']).next().unwrap_or("");
    let _ = parse_authority(host_part)?;
    if trimmed.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '"' | '\'' | '`' | '$' | ';' | '|' | '<' | '>' | '^' | '\\')
    }) {
        return Err("URL contains unsafe characters".to_string());
    }
    Ok(trimmed.to_string())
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
            Err(format!("Unsupported host subroute: {trimmed}"))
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
        return Err("Host route contains disallowed characters".to_string());
    }
    let trimmed = tail.trim_end_matches('/');
    let (host_id, subroute) = match trimmed.split_once('/') {
        Some((id, rest)) => (id, rest),
        None => (trimmed, ""),
    };
    if !is_valid_safe_host_id(host_id) {
        return Err(format!("Invalid host route id: {host_id}"));
    }
    let suffix = validate_host_subroute(subroute)?;
    Ok(format!("index.html#/host/{host_id}{suffix}"))
}

/// Validate an allowlisted internal destination route for opening a secondary GoodVibes window.
pub fn validate_window_route(route: Option<&str>) -> Result<String, String> {
    let raw = route.map(str::trim).unwrap_or("");
    if raw.chars().any(|c| c.is_control()) {
        return Err("Desktop window route contains control characters".to_string());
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
            Err("Unsupported desktop window route".to_string())
        }
    }
}

/// Strictly map a `goodvibes://` deep-link URL to an allowlisted internal hash route.
pub fn parse_deep_link_route(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Deep link contains disallowed control characters".to_string());
    }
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
            Err(format!("Unsupported goodvibes:// deep-link target: {host_or_path}"))
        }
    }
}

/// Pick the preferred existing window label: `"main"` if present, otherwise the first live window
/// in deterministic lexicographical order.
pub fn select_primary_window_label<'a, I>(labels: I) -> Option<&'a str>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut fallback: Option<&'a str> = None;
    for label in labels {
        if label == "main" {
            return Some(label);
        }
        if !label.is_empty() && fallback.is_none_or(|cur| label < cur) {
            fallback = Some(label);
        }
    }
    fallback
}

pub(crate) fn extract_host_id_from_hash_route(hash_route: &str) -> Option<&str> {
    let tail = hash_route.strip_prefix("#/host/")?;
    let host_id = tail.split('/').next()?;
    if is_valid_safe_host_id(host_id) {
        Some(host_id)
    } else {
        None
    }
}
