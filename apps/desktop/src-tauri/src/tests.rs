use super::*;
use crate::daemon::DAEMON_BOOT_LOG_MAX_BYTES;
#[cfg(unix)]
use crate::discovery::posix_pid_exists;
use crate::window_state::{WINDOW_ZOOM_MAX, WINDOW_ZOOM_MIN};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::time::Duration;

fn temp_test_dir(tag: &str) -> PathBuf {
    let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("gv-tauri-{tag}-{}-{seq}", std::process::id()));
    let _ = fs::create_dir_all(&dir);
    dir
}

#[test]
fn validates_external_urls_strictly() {
    assert!(validate_external_url("https://github.com/goodvibes").is_ok());
    assert!(validate_external_url("https://example.com/search?q=hello%20world&tab=issues#top").is_ok());
    assert!(validate_external_url("http://127.0.0.1:4878").is_ok());
    assert!(validate_external_url("http://[::1]:4878/chat").is_ok());
    assert!(validate_external_url("file:///etc/passwd").is_err());
    assert!(validate_external_url("javascript:alert(1)").is_err());
    assert!(validate_external_url("data:text/html,<script>alert(1)</script>").is_err());
    assert!(validate_external_url("https://").is_err());
    assert!(validate_external_url("https://.evil.com").is_err());
    assert!(validate_external_url("https://trusted.com@evil.com/path").is_err());
    assert!(validate_external_url("https://user:pass@example.com").is_err());
    assert!(validate_external_url("https://example.com:0/path").is_err());
    assert!(validate_external_url("https://example.com:notaport/path").is_err());
    assert!(validate_external_url("https://example.com/\nfoo").is_err());
    assert!(validate_external_url("https://example.com/$(whoami)").is_err());
    assert!(validate_external_url("https://example.com/;rm").is_err());
    assert!(validate_external_url("https://example.com/`id`").is_err());
}

#[test]
fn validates_loopback_host_and_url_matrix() {
    assert!(is_loopback_host("127.0.0.1"));
    assert!(is_loopback_host("localhost"));
    assert!(is_loopback_host("LOCALHOST"));
    assert!(is_loopback_host("::1"));
    assert!(is_loopback_host("[::1]"));
    assert!(!is_loopback_host("0.0.0.0"));
    assert!(!is_loopback_host("192.168.1.10"));
    assert!(!is_loopback_host("127.0.0.1.evil.test"));

    assert!(is_valid_loopback_url("ws://127.0.0.1:4878/ws", &["ws://"]));
    assert!(is_valid_loopback_url("ws://localhost:4878/ws", &["ws://"]));
    assert!(is_valid_loopback_url("ws://[::1]:4878/ws", &["ws://"]));
    assert!(is_valid_loopback_url("http://127.0.0.1:4878", &["http://"]));

    // Reject port 0, missing port, wrong scheme, userinfo, non-loopback, control chars
    assert!(!is_valid_loopback_url("ws://127.0.0.1:0/ws", &["ws://"]));
    assert!(!is_valid_loopback_url("ws://127.0.0.1/ws", &["ws://"]));
    assert!(!is_valid_loopback_url("wss://127.0.0.1:4878/ws", &["ws://"]));
    assert!(!is_valid_loopback_url("ws://127.0.0.1:4878@attacker.example/ws", &["ws://"]));
    assert!(!is_valid_loopback_url("ws://10.0.0.5:4878/ws", &["ws://"]));
    assert!(!is_valid_loopback_url("ws://127.0.0.1:4878/ws\r\n", &["ws://"]));
    assert!(!is_valid_loopback_url("ws://[::1:4878/ws", &["ws://"]));
}

#[test]
fn resolves_daemon_discovery_with_env_override_and_fallback() {
    let dir = temp_test_dir("disc-env");
    let payload = DaemonDiscovery {
        pid: std::process::id(),
        host: "127.0.0.1".to_string(),
        port: 4878,
        url: "http://127.0.0.1:4878".to_string(),
        ws_url: "ws://127.0.0.1:4878/ws".to_string(),
        token: "tok_file".to_string(),
    };
    fs::write(
        dir.join("daemon.json"),
        serde_json::to_string(&payload).expect("serialize"),
    )
    .expect("write");

    // Fallback to daemon.json when no override
    let from_file = resolve_daemon_discovery_with_env(&dir, None, None).expect("file");
    assert_eq!(from_file, payload);

    // One that was told to end may still answer, and is gone a moment later
    let ending = format!(r#"{{"pid":{},"service":"ending"}}"#, payload.pid);
    fs::write(dir.join("owner.json"), ending).expect("write");
    assert!(resolve_daemon_discovery_with_env(&dir, None, None).is_err());

    // HTTPS override upgrades to wss:// and strips trailing slash
    let from_https = resolve_daemon_discovery_with_env(
        &dir,
        Some("https://gv.example.ts.net/"),
        Some("tok_env"),
    )
    .expect("https override");
    assert_eq!(from_https.ws_url, "wss://gv.example.ts.net/ws");
    assert_eq!(from_https.token, "tok_env");
    assert_eq!(from_https.port, 0);
    assert!(is_daemon_reachable(&from_https));

    // HTTP override allowed ONLY for loopback hosts and preserves explicit loopback port for probing
    let from_http = resolve_daemon_discovery_with_env(
        &dir,
        Some("http://127.0.0.1:4999"),
        None,
    )
    .expect("http loopback override");
    assert_eq!(from_http.host, "127.0.0.1");
    assert_eq!(from_http.port, 4999);
    assert_eq!(from_http.ws_url, "ws://127.0.0.1:4999/ws");
    assert_eq!(from_http.token, "");

    let from_http_v6 = resolve_daemon_discovery_with_env(
        &dir,
        Some("http://[::1]:4999"),
        None,
    )
    .expect("ipv6 loopback override");
    assert_eq!(from_http_v6.host, "::1");
    assert_eq!(from_http_v6.port, 4999);
    assert_eq!(from_http_v6.ws_url, "ws://[::1]:4999/ws");

    // Remote HTTPS override with explicit port keeps port 0 so local TCP autostart probe is skipped
    let from_https_port = resolve_daemon_discovery_with_env(
        &dir,
        Some("https://gv.example.ts.net:8443/"),
        Some("tok_port"),
    )
    .expect("https port override");
    assert_eq!(from_https_port.port, 0);
    assert!(is_daemon_reachable(&from_https_port));

    // Subpath override preserves path and avoids doubling /ws
    let from_subpath = resolve_daemon_discovery_with_env(
        &dir,
        Some("https://gv.example.ts.net/api/v4/"),
        Some("tok_sub"),
    )
    .expect("subpath override");
    assert_eq!(from_subpath.ws_url, "wss://gv.example.ts.net/api/v4/ws");

    let from_ws_path = resolve_daemon_discovery_with_env(
        &dir,
        Some("https://gv.example.ts.net/ws"),
        None,
    )
    .expect("already /ws path");
    assert_eq!(from_ws_path.ws_url, "wss://gv.example.ts.net/ws");

    // Reject plaintext non-loopback HTTP override (no ws:// token downgrade)
    assert!(resolve_daemon_discovery_with_env(&dir, Some("http://10.0.0.5:4878"), Some("tok")).is_err());
    assert!(resolve_daemon_discovery_with_env(&dir, Some("http://daemon.example.com:4878"), None).is_err());

    // Reject query/fragment or userinfo in daemon override URL
    assert!(resolve_daemon_discovery_with_env(&dir, Some("https://host.example/foo?bar=1"), None).is_err());
    assert!(resolve_daemon_discovery_with_env(&dir, Some("https://host.example/foo#frag"), None).is_err());
    assert!(resolve_daemon_discovery_with_env(&dir, Some("https://trusted@evil.example"), None).is_err());

    // Unsafe URL override fails closed
    assert!(resolve_daemon_discovery_with_env(&dir, Some("javascript:alert(1)"), None).is_err());

    // Reject tampered non-loopback, port-0, or mismatched host:port daemon.json
    let bad_host = DaemonDiscovery { host: "10.0.0.5".to_string(), ..payload.clone() };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_host).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    let bad_port = DaemonDiscovery { port: 0, ..payload.clone() };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_port).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    let bad_ws = DaemonDiscovery {
        ws_url: "ws://127.0.0.1:4878@attacker.example/ws".to_string(),
        ..payload.clone()
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_ws).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    // Cross-field port mismatch: host:port is 4878 but wsUrl redirects to rogue loopback port 9999
    let mismatched_ws_port = DaemonDiscovery {
        ws_url: "ws://127.0.0.1:9999/ws".to_string(),
        ..payload.clone()
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&mismatched_ws_port).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    // Cross-field HTTP URL port mismatch
    let mismatched_http_port = DaemonDiscovery {
        url: "http://127.0.0.1:9999".to_string(),
        ..payload.clone()
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&mismatched_http_port).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    // Cross-field host mismatch (127.0.0.1 vs localhost)
    let mismatched_host = DaemonDiscovery {
        ws_url: "ws://localhost:4878/ws".to_string(),
        ..payload
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&mismatched_host).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn maps_wildcard_daemon_bind_hosts_to_loopback_and_rejects_non_loopback_urls() {
    let dir = temp_test_dir("disc-wildcard");

    // 0.0.0.0 bind host with 127.0.0.1 loopback URLs normalizes host -> 127.0.0.1
    let v4_wild = DaemonDiscovery {
        pid: std::process::id(),
        host: "0.0.0.0".to_string(),
        port: 4878,
        url: "http://127.0.0.1:4878".to_string(),
        ws_url: "ws://127.0.0.1:4878/ws".to_string(),
        token: "tok_v4".to_string(),
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&v4_wild).expect("ser")).expect("w");
    let parsed_v4 = read_daemon_discovery_from(&dir).expect("0.0.0.0 with 127.0.0.1 URLs");
    assert_eq!(parsed_v4.host, "127.0.0.1");
    assert_eq!(parsed_v4.port, 4878);
    assert_eq!(parsed_v4.ws_url, "ws://127.0.0.1:4878/ws");

    // :: and [::] bind hosts with [::1] loopback URLs normalize host -> ::1
    for raw_v6_host in ["::", "[::]"] {
        let v6_wild = DaemonDiscovery {
            pid: std::process::id(),
            host: raw_v6_host.to_string(),
            port: 4878,
            url: "http://[::1]:4878".to_string(),
            ws_url: "ws://[::1]:4878/ws".to_string(),
            token: "tok_v6".to_string(),
        };
        fs::write(dir.join("daemon.json"), serde_json::to_string(&v6_wild).expect("ser")).expect("w");
        let parsed_v6 = read_daemon_discovery_from(&dir).expect(":: with [::1] URLs");
        assert_eq!(parsed_v6.host, "::1");
        assert_eq!(parsed_v6.port, 4878);
        assert_eq!(parsed_v6.ws_url, "ws://[::1]:4878/ws");
    }

    // Reject 0.0.0.0 with non-loopback wsUrl (e.g. LAN IP or wildcard in wsUrl)
    let bad_v4_lan_ws = DaemonDiscovery {
        ws_url: "ws://10.0.0.5:4878/ws".to_string(),
        ..v4_wild.clone()
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_v4_lan_ws).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    let bad_v4_wild_ws = DaemonDiscovery {
        ws_url: "ws://0.0.0.0:4878/ws".to_string(),
        ..v4_wild.clone()
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_v4_wild_ws).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    // Reject 0.0.0.0 mismatched with [::1]
    let bad_v4_v6_mismatch = DaemonDiscovery {
        url: "http://[::1]:4878".to_string(),
        ws_url: "ws://[::1]:4878/ws".to_string(),
        ..v4_wild
    };
    fs::write(dir.join("daemon.json"), serde_json::to_string(&bad_v4_v6_mismatch).expect("ser")).expect("w");
    assert!(read_daemon_discovery_from(&dir).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn probes_real_loopback_health_endpoint_without_leaking_bearer_token_and_verifies_pid() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("addr").port();
    let handle = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let leaked_auth = req.to_ascii_lowercase().contains("authorization:");
            let (status, body) = if req.starts_with("GET /health HTTP/1.1") && !leaked_auth {
                ("200 OK", r#"{"ok":true,"status":"healthy","version":"4.0.0"}"#)
            } else {
                ("400 Bad Request", r#"{"ok":false,"error":"unexpected auth header"}"#)
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let disc = DaemonDiscovery {
        pid: std::process::id(),
        host: "127.0.0.1".to_string(),
        port,
        url: format!("http://127.0.0.1:{port}"),
        ws_url: format!("ws://127.0.0.1:{port}/ws"),
        token: "tok_health_probe".to_string(),
    };

    let json = probe_daemon_health(&disc).expect("production health probe must succeed");
    assert_eq!(json["ok"], serde_json::Value::Bool(true));
    assert_eq!(json["status"], serde_json::Value::String("healthy".to_string()));

    // Stale/dead PID must be rejected before probing
    let dead_disc = DaemonDiscovery {
        pid: u32::MAX,
        ..disc.clone()
    };
    assert!(probe_daemon_health(&dead_disc).is_err());

    let _ = handle.join();
    assert!(!is_daemon_reachable(&disc));
    assert!(probe_daemon_health(&disc).is_err());
}

#[test]
fn respects_base_path_skips_plaintext_tls_loopback_and_rejects_crlf_tokens() {
    // 1. Loopback HTTP override with base_path probes <base_path>/health
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("addr").port();
    let handle = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let (status, body) = if req.starts_with("GET /api/v4/health HTTP/1.1") {
                ("200 OK", r#"{"ok":true}"#)
            } else {
                ("404 Not Found", r#"{"ok":false}"#)
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let dir = temp_test_dir("disc-tls-crlf");
    let sub_disc = resolve_daemon_discovery_with_env(
        &dir,
        Some(&format!("http://127.0.0.1:{port}/api/v4")),
        Some("tok_subpath"),
    )
    .expect("subpath loopback discovery");
    let json = probe_daemon_health(&sub_disc).expect("subpath health probe must succeed");
    assert_eq!(json["ok"], serde_json::Value::Bool(true));
    let _ = handle.join();

    // 2. Loopback TLS override skips plaintext TCP probe & avoids false-failing autostart
    for tls_url in [
        "https://127.0.0.1:4878",
        "https://localhost:8443/api/v4",
        "https://[::1]:8443",
    ] {
        let tls_disc = resolve_daemon_discovery_with_env(&dir, Some(tls_url), Some("tok_tls"))
            .expect("tls loopback discovery");
        assert_eq!(tls_disc.port, 0);
        assert!(is_daemon_reachable(&tls_disc));
        assert!(probe_daemon_health(&tls_disc).is_err());
    }
    // Even a manually-constructed TLS discovery with non-zero port refuses plaintext probe
    let manual_tls = DaemonDiscovery {
        pid: 0,
        host: "127.0.0.1".to_string(),
        port: 8443,
        url: "https://127.0.0.1:8443".to_string(),
        ws_url: "wss://127.0.0.1:8443/ws".to_string(),
        token: "tok_tls".to_string(),
    };
    assert!(probe_daemon_health(&manual_tls).is_err());
    assert!(is_daemon_reachable(&manual_tls));

    // 3. Reject CR/LF and control characters in tokens (prevents raw HTTP header injection)
    for bad_token in [
        "tok\r\nX-Injected: yes",
        "tok\nX-Injected: yes",
        "tok\x00evil",
    ] {
        assert!(
            resolve_daemon_discovery_with_env(&dir, Some("http://127.0.0.1:4999"), Some(bad_token)).is_err()
        );
        let bad_disc = DaemonDiscovery {
            pid: std::process::id(),
            host: "127.0.0.1".to_string(),
            port: 4999,
            url: "http://127.0.0.1:4999".to_string(),
            ws_url: "ws://127.0.0.1:4999/ws".to_string(),
            token: bad_token.to_string(),
        };
        assert!(probe_daemon_health(&bad_disc).is_err());
        fs::write(
            dir.join("daemon.json"),
            serde_json::to_string(&bad_disc).expect("serialize bad disc"),
        )
        .expect("write bad disc");
        assert!(read_daemon_discovery_from(&dir).is_err());
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn resolves_posix_daemon_binary_candidates() {
    let dir = temp_test_dir("posix-bins");
    let exe_dir = dir.join("exe");
    let home_dir = dir.join("home");
    let gv_runtime = home_dir.join(".goodvibes").join("v4").join("runtime");
    let gv_bin = home_dir.join(".goodvibes").join("bin");
    fs::create_dir_all(&exe_dir).expect("mkdir exe");
    fs::create_dir_all(&gv_runtime).expect("mkdir runtime");
    fs::create_dir_all(&gv_bin).expect("mkdir bin");
    fs::write(gv_bin.join("goodvibes-daemon"), b"stub").expect("write unix daemon");

    let unix_cands = daemon_binary_candidates(Some(&exe_dir), Some(&home_dir));
    assert_eq!(unix_cands[0], (gv_bin.join("goodvibes-daemon"), false));
    assert!(!unix_cands.iter().any(|(p, _)| p.to_string_lossy().ends_with(".exe")));

    // ~/.goodvibes/v4/runtime/goodvibes-daemon takes precedence over ~/.goodvibes/bin
    fs::write(gv_runtime.join("goodvibes-daemon"), b"runtime-stub").expect("write runtime daemon");
    let with_runtime = daemon_binary_candidates(Some(&exe_dir), Some(&home_dir));
    assert_eq!(with_runtime[0], (gv_runtime.join("goodvibes-daemon"), false));

    // Sidecar goodvibes-daemon in exe_dir takes highest precedence over user directories
    fs::write(exe_dir.join("goodvibes-daemon"), b"sidecar-stub").expect("write sidecar daemon");
    let with_sidecar = daemon_binary_candidates(Some(&exe_dir), Some(&home_dir));
    assert_eq!(with_sidecar[0], (exe_dir.join("goodvibes-daemon"), false));

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn starts_the_newest_of_the_installed_versions() {
    let dir = temp_test_dir("newest");
    let put = |name: &str, says: &str| {
        let folder = dir.join(name);
        fs::create_dir_all(&folder).expect("mkdir");
        for (program, text) in [
            ("goodvibes", format!("#!/bin/sh\necho goodvibes {says}\n")),
            ("goodvibes-daemon", "#!/bin/sh\nexit 9\n".to_string()),
        ] {
            fs::write(folder.join(program), text).expect("write program");
            fs::set_permissions(folder.join(program), fs::Permissions::from_mode(0o755)).expect("chmod");
        }
        folder.join("goodvibes-daemon")
    };
    let own = put("own", "0.0.1");
    let older = put("older", "4.0.0");
    let newer = put("newer", "9999.0.0");
    let not_released = put("not-released", "9999.0.0-rc.1");
    let same = put("same", env!("CARGO_PKG_VERSION"));
    let silent = put("silent", "");
    let hangs = put("hangs", "");
    fs::write(hangs.with_file_name("goodvibes"), "#!/bin/sh\nsleep 1000\n").expect("write program");
    let link = dir.join("goodvibes-daemon");
    std::os::unix::fs::symlink(&newer, &link).expect("link");

    let found = [&hangs, &silent, &older, &own, &same, &not_released, &newer, &link];
    let candidates = found.iter().map(|path| (path.to_path_buf(), false)).collect();
    let order: Vec<PathBuf> = newest_first(candidates, Some(&own), env!("CARGO_PKG_VERSION"))
        .into_iter()
        .map(|(path, _)| path)
        .collect();
    assert_eq!(order, [newer, not_released, own, same, older, hangs, silent]);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn validates_deep_link_and_window_routes_matrix() {
    for (input, expected) in [
        (None, "index.html#/chat"),
        (Some(""), "index.html#/chat"),
        (Some("#/chat"), "index.html#/chat"),
        (Some("#/work"), "index.html#/work"),
        (Some("#/library"), "index.html#/library"),
        (Some("#/personal"), "index.html#/personal"),
        (Some("#/places"), "index.html#/places"),
        (Some("#/phone"), "index.html#/phone"),
        (Some("#/settings"), "index.html#/settings"),
        (Some("#/session/sess_01-ab"), "index.html#/session/sess_01-ab"),
    ] {
        assert_eq!(validate_window_route(input).expect("valid route"), expected);
    }

    let overlong_session = format!("#/session/{}", "a".repeat(129));
    for bad in [
        "/../../etc/passwd",
        "/index.html?ws=ws://evil",
        "#/session/",
        "#/session/bad/slash",
        &overlong_session,
    ] {
        assert!(validate_window_route(Some(bad)).is_err(), "should reject {bad}");
    }

    for (uri, expected) in [
        ("goodvibes://chat", "index.html#/chat"),
        ("goodvibes://work", "index.html#/work"),
        ("goodvibes://library", "index.html#/library"),
        ("goodvibes://personal", "index.html#/personal"),
        ("goodvibes://places", "index.html#/places"),
        ("goodvibes://phone", "index.html#/phone"),
        ("goodvibes://settings", "index.html#/settings"),
        ("goodvibes://session/sess_abc-123", "index.html#/session/sess_abc-123"),
    ] {
        assert_eq!(parse_deep_link_route(uri).expect("valid deep link"), expected);
    }

    for bad_uri in [
        "goodvibes://session/../etc",
        "https://goodvibes.dev/chat",
        "goodvibes://chat?ws=ws://evil",
        "goodvibes://unknown-dest",
    ] {
        assert!(parse_deep_link_route(bad_uri).is_err(), "should reject {bad_uri}");
    }
}

#[test]
fn clamps_window_state_and_handles_corrupt_files() {
    let dir = temp_test_dir("win-state");
    assert!(load_window_state_from(&dir).is_none());

    save_window_state_to(
        &dir,
        WindowState {
            width: 200,
            height: 99999,
            x: Some(-99999),
            y: Some(99999),
            maximized: true,
        },
    )
    .expect("save");
    let loaded = load_window_state_from(&dir).expect("load");
    assert_eq!(loaded.width, 800);
    assert_eq!(loaded.height, 4320);
    assert_eq!(loaded.x, Some(-4096));
    assert_eq!(loaded.y, Some(8640));
    assert!(loaded.maximized);

    // Corrupt JSON fails gracefully to None
    fs::write(dir.join("window-state.json"), "{not valid json").expect("corrupt");
    assert!(load_window_state_from(&dir).is_none());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sanitizes_notification_text_safely() {
    assert_eq!(sanitize_notification_text("  Hello\x00\n\tWorld!  ", 50), "HelloWorld!");
    // Multi-byte UTF-8 truncation must never slice mid-codepoint
    let unicode = "🔥 GoodVibes — 日本語テスト";
    let truncated = sanitize_notification_text(unicode, 6);
    assert_eq!(truncated.chars().count(), 6);
    assert!(truncated.starts_with('🔥'));
}

#[test]
fn selects_primary_window_with_fallback_when_main_is_closed() {
    assert_eq!(
        select_primary_window_label(["goodvibes-win-2", "main", "goodvibes-win-1"]),
        Some("main")
    );
    assert_eq!(
        select_primary_window_label(["goodvibes-win-2", "goodvibes-win-1"]),
        Some("goodvibes-win-1")
    );
    assert_eq!(select_primary_window_label(std::iter::empty::<&str>()), None);
}

#[test]
fn verifies_async_daemon_commands_avoid_blocking_ui_thread() {
    let lib_src = fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs"))
        .expect("read src/lib.rs");
    assert!(
        lib_src.contains("async fn discover_daemon()"),
        "discover_daemon must be async so blocking health/PID probes run off the UI thread"
    );
    assert!(
        lib_src.contains("async fn start_local_daemon("),
        "start_local_daemon must be async so binary spawning runs off the UI thread"
    );
    assert!(
        lib_src.contains("async fn get_daemon_boot_diagnostics("),
        "get_daemon_boot_diagnostics must be async so log/probe IO runs off the UI thread"
    );
    assert!(
        lib_src.contains("async fn restart_local_daemon("),
        "restart_local_daemon must be async so daemon launch/wait runs off the UI thread"
    );
}

#[test]
fn clamps_window_state_to_available_monitors_and_handles_unplugged_display() {
    let primary = MonitorBounds {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        scale_factor: 1.0,
        is_primary: true,
    };
    let secondary = MonitorBounds {
        x: 1920,
        y: 0,
        width: 2560,
        height: 1440,
        scale_factor: 1.0,
        is_primary: false,
    };

    // 1. Saved rect fully on secondary display stays put when secondary is still attached
    let on_secondary = WindowState {
        width: 1200,
        height: 800,
        x: Some(2100),
        y: Some(150),
        maximized: false,
    };
    assert_eq!(
        clamp_window_state_to_monitors(on_secondary.clone(), &[primary, secondary]),
        on_secondary
    );

    // 2. When external display is unplugged, saved rect has 0% intersection -> centered on primary
    let unplugged = clamp_window_state_to_monitors(on_secondary, &[primary]);
    assert_eq!(unplugged.width, 1200);
    assert_eq!(unplugged.height, 800);
    assert_eq!(unplugged.x, Some(360)); // (1920 - 1200) / 2
    assert_eq!(unplugged.y, Some(140)); // (1080 - 800) / 2
    assert!(!unplugged.maximized);

    // 3. Partially off-screen but >= 25% visible (e.g. 50% visible on right edge) -> kept
    let half_visible = WindowState {
        width: 1000,
        height: 600,
        x: Some(1420), // 500px inside [0, 1920] => 50% area
        y: Some(200),
        maximized: false,
    };
    assert_eq!(
        clamp_window_state_to_monitors(half_visible.clone(), &[primary]),
        half_visible
    );

    // 4. Mostly off-screen (< 25% visible, only 10% inside) -> clamped back to centered primary
    let barely_visible = WindowState {
        width: 1000,
        height: 600,
        x: Some(1820), // 100px inside [0, 1920] => 10% area (< 25%)
        y: Some(200),
        maximized: true,
    };
    let recentered = clamp_window_state_to_monitors(barely_visible, &[primary]);
    assert_eq!(recentered.x, Some(460));
    assert_eq!(recentered.y, Some(240));
    assert!(recentered.maximized);

    // 5. Oversized window from unplugged 4K monitor shrinks to fit smaller laptop primary display
    let laptop = MonitorBounds {
        x: 0,
        y: 0,
        width: 2560,
        height: 1600,
        scale_factor: 2.0, // logical 1280x800
        is_primary: true,
    };
    let huge_unplugged = WindowState {
        width: 2400,
        height: 1300,
        x: Some(3000),
        y: Some(100),
        maximized: false,
    };
    let fit_laptop = clamp_window_state_to_monitors(huge_unplugged, &[laptop]);
    assert_eq!(fit_laptop.width, 1280);
    assert_eq!(fit_laptop.height, 800);
    assert_eq!(fit_laptop.x, Some(0));
    assert_eq!(fit_laptop.y, Some(0));

    // 6. Empty monitor list falls back cleanly to basic clamp
    let no_monitors = clamp_window_state_to_monitors(
        WindowState {
            width: 1000,
            height: 700,
            x: Some(100),
            y: Some(100),
            maximized: false,
        },
        &[],
    );
    assert_eq!(no_monitors.x, Some(100));
    assert_eq!(no_monitors.y, Some(100));
}

#[test]
fn rotates_daemon_boot_log_sets_permissions_and_reads_tail() {
    let dir = temp_test_dir("boot-log");
    let (log_path, mut file) = prepare_daemon_boot_log(&dir).expect("prepare log");
    assert_eq!(log_path, dir.join("logs").join("desktop-daemon-boot.log"));
    writeln!(file, "line-1").expect("write line 1");
    writeln!(file, "line-2").expect("write line 2");
    drop(file);

    #[cfg(unix)]
    {
        let dir_mode = fs::metadata(dir.join("logs"))
            .expect("logs dir meta")
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(&log_path)
            .expect("log file meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "logs dir must be 0700 on Unix");
        assert_eq!(file_mode, 0o600, "boot log file must be 0600 on Unix");
    }

    let tail = read_daemon_boot_log_tail(&dir, 10);
    assert_eq!(tail, vec!["line-1".to_string(), "line-2".to_string()]);

    // Grow log to >= 1 MiB and verify rotation to desktop-daemon-boot.log.1
    let big = vec![b'x'; DAEMON_BOOT_LOG_MAX_BYTES as usize];
    fs::write(&log_path, &big).expect("write 1 MiB log");
    let (_, mut fresh) = prepare_daemon_boot_log(&dir).expect("rotate log");
    writeln!(fresh, "post-rotation-entry").expect("write post rotation");
    drop(fresh);

    let rotated = dir.join("logs").join("desktop-daemon-boot.log.1");
    assert!(rotated.is_file(), "expected rotated .log.1 file");
    assert_eq!(
        fs::metadata(&rotated).expect("rotated meta").len(),
        DAEMON_BOOT_LOG_MAX_BYTES
    );
    assert_eq!(
        read_daemon_boot_log_tail(&dir, 10),
        vec!["post-rotation-entry".to_string()]
    );

    let diag = collect_daemon_boot_diagnostics_in(&dir, Some("sample boot error".to_string()));
    assert_eq!(diag.log_path, log_path.display().to_string());
    assert_eq!(diag.last_error.as_deref(), Some("sample boot error"));
    assert_eq!(diag.tail_lines, vec!["post-rotation-entry".to_string()]);
    assert!(!diag.daemon_alive);

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn refuses_symlinks_for_daemon_boot_log_logs_dir_and_desktop_hosts() {
    // 1. Symlink at logs/desktop-daemon-boot.log is refused by both prepare and read_tail
    let dir = temp_test_dir("boot-log-symlink");
    let logs_dir = dir.join("logs");
    fs::create_dir_all(&logs_dir).expect("mkdir logs");
    let decoy = dir.join("decoy-target.txt");
    fs::write(&decoy, "secret-decoy-line\n").expect("write decoy");
    let log_link = logs_dir.join("desktop-daemon-boot.log");
    std::os::unix::fs::symlink(&decoy, &log_link).expect("symlink boot log");

    assert!(
        prepare_daemon_boot_log(&dir).is_err(),
        "prepare_daemon_boot_log must refuse symlinked desktop-daemon-boot.log"
    );
    assert!(
        read_daemon_boot_log_tail(&dir, 10).is_empty(),
        "read_daemon_boot_log_tail must refuse symlinked desktop-daemon-boot.log"
    );
    assert_eq!(
        fs::read_to_string(&decoy).expect("read decoy"),
        "secret-decoy-line\n",
        "decoy target must remain untouched"
    );
    let _ = fs::remove_dir_all(&dir);

    // 2. Symlink at logs/ directory itself is refused by both prepare and read_tail
    let dir_sym = temp_test_dir("boot-logs-dir-symlink");
    let target_logs = dir_sym.join("real-logs");
    fs::create_dir_all(&target_logs).expect("mkdir real logs");
    fs::write(target_logs.join("desktop-daemon-boot.log"), "leaked-line\n")
        .expect("write target log");
    std::os::unix::fs::symlink(&target_logs, dir_sym.join("logs"))
        .expect("symlink logs dir");

    assert!(
        prepare_daemon_boot_log(&dir_sym).is_err(),
        "prepare_daemon_boot_log must refuse symlinked logs directory"
    );
    assert!(
        read_daemon_boot_log_tail(&dir_sym, 10).is_empty(),
        "read_daemon_boot_log_tail must refuse symlinked logs directory"
    );
    let _ = fs::remove_dir_all(&dir_sym);

    // 3. Sibling save_desktop_hosts_to refuses symlinked desktop-hosts.json
    let hosts_dir = temp_test_dir("hosts-symlink");
    let hosts_decoy = hosts_dir.join("hosts-decoy.txt");
    fs::write(&hosts_decoy, "unchanged").expect("write hosts decoy");
    std::os::unix::fs::symlink(&hosts_decoy, hosts_dir.join("desktop-hosts.json"))
        .expect("symlink desktop-hosts.json");
    assert!(
        save_desktop_hosts_to(&hosts_dir, &default_desktop_hosts_store()).is_err(),
        "save_desktop_hosts_to must refuse overwriting symlinked desktop-hosts.json"
    );
    assert_eq!(
        fs::read_to_string(&hosts_decoy).expect("read hosts decoy"),
        "unchanged"
    );
    let _ = fs::remove_dir_all(&hosts_dir);

    // 4. Symlinked data_dir itself is refused by save_window_state_to, prepare_daemon_boot_log,
    //    and try_acquire_single_instance_in without modifying the symlink target's permissions
    let sym_root = temp_test_dir("state-dir-symlink-root");
    let decoy_dir = sym_root.join("decoy-target-dir");
    fs::create_dir_all(&decoy_dir).expect("mkdir decoy dir");
    fs::set_permissions(&decoy_dir, fs::Permissions::from_mode(0o755))
        .expect("chmod decoy dir 0755");
    let link_data_dir = sym_root.join("symlinked-home");
    std::os::unix::fs::symlink(&decoy_dir, &link_data_dir).expect("symlink data_dir");

    assert!(
        save_window_state_to(
            &link_data_dir,
            WindowState {
                width: 1200,
                height: 800,
                x: None,
                y: None,
                maximized: false,
            },
        )
        .is_err(),
        "save_window_state_to must refuse symlinked data_dir"
    );
    assert!(
        prepare_daemon_boot_log(&link_data_dir).is_err(),
        "prepare_daemon_boot_log must refuse symlinked data_dir"
    );
    assert!(
        read_daemon_boot_log_tail(&link_data_dir, 10).is_empty(),
        "read_daemon_boot_log_tail must refuse symlinked data_dir"
    );
    #[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
    {
        assert!(
            try_acquire_single_instance_in(&link_data_dir, &SingleInstanceMessage::Focus)
                .is_err(),
            "try_acquire_single_instance_in must refuse symlinked data_dir"
        );
    }
    let decoy_mode = fs::symlink_metadata(&decoy_dir)
        .expect("decoy dir meta")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        decoy_mode, 0o755,
        "symlinked data_dir refusal must not chmod symlink target directory"
    );
    let _ = fs::remove_dir_all(&sym_root);
}

#[cfg(unix)]
#[test]
fn checks_unix_pid_without_spawning_subprocess() {
    assert!(posix_pid_exists(std::process::id()));
    assert!(!posix_pid_exists(0));
    assert!(!posix_pid_exists(u32::MAX));
    assert!(is_daemon_pid_alive(std::process::id()));
    assert!(!is_daemon_pid_alive(0));
    assert!(!is_daemon_pid_alive(u32::MAX));

    // Verify neither lib.rs nor discovery.rs spawns /bin/ps for PID liveness checks
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for rel in ["src/lib.rs", "src/discovery.rs"] {
        let src = fs::read_to_string(manifest_dir.join(rel)).expect("read source file");
        assert!(
            !src.contains("Command::new(\"/bin/ps\")"),
            "{rel}: is_daemon_pid_alive must not spawn /bin/ps subprocesses"
        );
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
#[test]
fn single_instance_unix_socket_focus_and_deep_link_handoff() {
    use std::sync::mpsc;

    let dir = temp_test_dir("single-inst");
    let sock_path = dir.join("desktop-instance.sock");

    // 1. Primary instance binds the Unix socket with 0600 permissions
    let primary = match try_acquire_single_instance_in(&dir, &SingleInstanceMessage::Focus)
        .expect("acquire primary")
    {
        SingleInstanceAcquire::Primary(listener) => listener,
        SingleInstanceAcquire::SecondaryNotified => panic!("expected primary role"),
    };

    let sock_mode = fs::metadata(&sock_path)
        .expect("sock meta")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(sock_mode, 0o600, "single-instance socket must be 0600");

    let (tx, rx) = mpsc::channel::<SingleInstanceMessage>();
    let handle = primary.spawn_dispatch(move |msg| {
        let _ = tx.send(msg);
    });

    // 2. Secondary launch without deep link sends FOCUS and exits as SecondaryNotified
    let second_focus = try_acquire_single_instance_in(&dir, &SingleInstanceMessage::Focus)
        .expect("secondary focus");
    assert!(matches!(second_focus, SingleInstanceAcquire::SecondaryNotified));
    let received_focus = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("primary receives FOCUS");
    assert_eq!(received_focus, SingleInstanceMessage::Focus);

    // 3. Secondary launch with validated deep link delivers ROUTE to running primary
    let deep_route = parse_deep_link_route("goodvibes://session/sess_warm_99")
        .expect("parse deep link")
        .trim_start_matches("index.html")
        .to_string();
    let second_link = try_acquire_single_instance_in(
        &dir,
        &SingleInstanceMessage::DeepLink(deep_route.clone()),
    )
    .expect("secondary deep link");
    assert!(matches!(second_link, SingleInstanceAcquire::SecondaryNotified));
    let received_link = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("primary receives deep link");
    assert_eq!(received_link, SingleInstanceMessage::DeepLink(deep_route));

    // 4. Malformed route sent directly to socket is rejected (never dispatched)
    {
        let mut rogue = std::os::unix::net::UnixStream::connect(&sock_path).expect("connect");
        rogue
            .write_all(b"ROUTE:/../../etc/passwd\n")
            .expect("write rogue");
        let mut reply = [0u8; 8];
        let n = rogue.read(&mut reply).expect("read reply");
        assert_eq!(&reply[..n], b"ERR\n");
    }
    assert!(rx.try_recv().is_err(), "invalid route must never dispatch");

    // 5. Clean shutdown removes socket
    handle.stop();
    assert!(!sock_path.exists(), "socket must be removed on clean stop");

    // 6. Stale socket (listener dropped without unlink -> ECONNREFUSED) is cleaned and rebound
    {
        let stale_listener =
            std::os::unix::net::UnixListener::bind(&sock_path).expect("bind stale");
        drop(stale_listener);
    }
    assert!(sock_path.exists(), "stale socket file exists");
    let recovered = try_acquire_single_instance_in(&dir, &SingleInstanceMessage::Focus)
        .expect("recover stale socket");
    let recovered_listener = match recovered {
        SingleInstanceAcquire::Primary(l) => l,
        SingleInstanceAcquire::SecondaryNotified => {
            panic!("expected primary after stale ECONNREFUSED cleanup")
        }
    };
    let recovered_handle = recovered_listener.spawn_dispatch(|_| {});
    recovered_handle.stop();

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn steps_and_clamps_window_zoom_levels() {
    assert_eq!(step_zoom_level(1.0, ZoomAction::In), 1.1);
    assert_eq!(step_zoom_level(1.1, ZoomAction::Out), 1.0);
    assert_eq!(step_zoom_level(1.7, ZoomAction::Reset), 1.0);
    assert_eq!(step_zoom_level(WINDOW_ZOOM_MAX, ZoomAction::In), WINDOW_ZOOM_MAX);
    assert_eq!(step_zoom_level(WINDOW_ZOOM_MIN, ZoomAction::Out), WINDOW_ZOOM_MIN);
    assert_eq!(step_zoom_level(f64::NAN, ZoomAction::In), 1.1);
}

#[test]
fn verifies_desktop_bridge_and_tauri_csp_conformance() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("repo root");

    // 1. tauri.conf.json keeps strict CSP, hidden startup main window (no flash), and no broad http: img-src
    let tauri_conf = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
        .expect("read tauri.conf.json");
    let conf_json: serde_json::Value =
        serde_json::from_str(&tauri_conf).expect("parse tauri.conf.json");
    assert_eq!(
        conf_json["app"]["windows"][0]["visible"],
        serde_json::Value::Bool(false),
        "main window must start with visible: false so setup() positions it before showing"
    );
    let csp = conf_json["app"]["security"]["csp"]
        .as_str()
        .expect("csp string");
    assert!(csp.contains("script-src 'self' 'wasm-unsafe-eval'"), "CSP must lock script-src to 'self' 'wasm-unsafe-eval'");
    assert!(csp.contains("worker-src 'self' blob:"), "CSP must allow self-hosted blob: workers for document viewers");
    assert!(csp.contains("object-src 'none'"), "CSP must forbid plugins via object-src 'none'");
    assert!(csp.contains("font-src 'self' data:;"), "CSP must lock font-src to 'self' and fonts written into a page");
    assert!(csp.contains("base-uri 'self'"), "CSP must lock base-uri to 'self'");
    assert!(csp.contains("form-action 'self'"), "CSP must lock form-action to 'self'");
    assert!(
        csp.contains("frame-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*;"),
        "CSP frame-src must lock frames strictly to 'self' and IPv4/IPv6 loopback origins (no external https:)"
    );
    let frame_src_directive = csp
        .split(';')
        .map(str::trim)
        .find(|d| d.starts_with("frame-src "))
        .expect("frame-src directive");
    assert!(
        !frame_src_directive
            .split_whitespace()
            .any(|tok| tok == "https:" || tok == "http:" || tok == "*"),
        "CSP frame-src must never permit arbitrary external schemes (https:, http:, or *)"
    );
    assert!(
        !csp.split(|c: char| c.is_whitespace() || c == ';')
            .any(|tok| tok == "'unsafe-eval'" || tok == "unsafe-eval"),
        "CSP must not allow 'unsafe-eval'"
    );
    assert!(!csp.contains("img-src 'self' data: blob: https: http:;"), "CSP must not permit broad remote http: images");

    // 1a. Bundle section enables packaged Linux & macOS install images with valid icon files
    assert_eq!(
        conf_json["bundle"]["active"],
        serde_json::Value::Bool(true),
        "tauri.conf.json bundle.active must be true"
    );
    let bundle_targets = conf_json["bundle"]["targets"]
        .as_array()
        .expect("bundle.targets array");
    for required_target in ["appimage", "deb", "dmg"] {
        assert!(
            bundle_targets.iter().any(|t| t.as_str() == Some(required_target)),
            "tauri.conf.json bundle.targets missing {required_target}"
        );
    }
    let bundle_icons = conf_json["bundle"]["icon"]
        .as_array()
        .expect("bundle.icon array");
    assert!(!bundle_icons.is_empty(), "bundle.icon must not be empty");
    for icon in bundle_icons {
        let rel = icon.as_str().expect("icon path string");
        let meta = fs::metadata(manifest_dir.join(rel))
            .unwrap_or_else(|e| panic!("bundle.icon {rel} must exist: {e}"));
        assert!(meta.is_file() && meta.len() > 0, "bundle.icon {rel} must be a non-empty file");
    }

    // 1b. Explicit Tauri v2 capability ACL manifest exists, scopes windows, and grants new daemon diagnostic commands
    let cap_raw = fs::read_to_string(manifest_dir.join("capabilities/default.json"))
        .expect("read capabilities/default.json");
    let cap_json: serde_json::Value =
        serde_json::from_str(&cap_raw).expect("parse capabilities/default.json");
    assert_eq!(cap_json["identifier"], "default");
    let cap_windows = cap_json["windows"].as_array().expect("windows array");
    assert!(cap_windows.iter().any(|w| w.as_str() == Some("main")));
    let cap_perms = cap_json["permissions"].as_array().expect("permissions array");
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-get-daemon-boot-diagnostics")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-restart-local-daemon")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-list-desktop-hosts")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-save-desktop-host")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-remove-desktop-host")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-show-desktop-host")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-open-preview-window")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-close-preview-window")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-capture-desktop-screenshot")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-transcribe-desktop-speech")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-reveal-in-file-manager")));
    assert!(cap_perms.iter().any(|p| p.as_str() == Some("allow-open-workspace-file")));
    assert!(!cap_perms.iter().any(|p| p.as_str() == Some("allow-load-window-state")));
    assert!(!cap_perms.iter().any(|p| p.as_str() == Some("allow-save-window-state")));
    assert!(
        !cap_windows.iter().any(|w| w.as_str() == Some(PREVIEW_WINDOW_LABEL)),
        "goodvibes-preview window must not receive privileged Tauri IPC capabilities"
    );

    // 2. Canonical @goodvibes/contracts defines all expected permission modes and autonomy levels
    let mut contracts_src = fs::read_to_string(repo_root.join("packages/contracts/src/index.ts"))
        .expect("read packages/contracts/src/index.ts");
    if let Ok(core_records) =
        fs::read_to_string(repo_root.join("packages/contracts/src/core-records.ts"))
    {
        contracts_src.push('\n');
        contracts_src.push_str(&core_records);
    }
    for mode in ["'ask'", "'jev-decides'", "'plan'", "'just-vibes'", "'yolo'"] {
        assert!(contracts_src.contains(mode), "contracts missing permission mode {mode}");
    }
    for level in ["'off'", "'low'", "'medium'", "'high'", "'max'", "'yolo'"] {
        assert!(contracts_src.contains(level), "contracts missing autonomy level {level}");
    }

    // 3. Daemon HTTP router & auth-principals expose /health, /api/rpc, /api/events, /ws, /mcp, and media-src CSP parity
    let daemon_router_src = fs::read_to_string(repo_root.join("apps/daemon/src/http-router.ts"))
        .expect("read apps/daemon/src/http-router.ts");
    let daemon_auth_src = fs::read_to_string(repo_root.join("apps/daemon/src/auth-principals.ts"))
        .expect("read apps/daemon/src/auth-principals.ts");
    assert!(daemon_router_src.contains("'/health'"));
    assert!(daemon_router_src.contains("'/api/rpc'"));
    assert!(daemon_router_src.contains("'/api/events'"));
    assert!(daemon_router_src.contains("'/ws'"));
    assert!(daemon_router_src.contains("'/mcp'"));
    assert!(daemon_auth_src.contains("media-src 'self' data: blob:"));
}

#[test]
fn validates_host_deep_links_and_window_routes_strictly() {
    let max_id = "a".repeat(64);
    let overlong_id = "a".repeat(65);
    let max_deep = format!("goodvibes://host/{max_id}/chat");
    let max_expected = format!("index.html#/host/{max_id}/chat");
    let overlong_deep = format!("goodvibes://host/{overlong_id}/chat");
    let overlong_win = format!("#/host/{overlong_id}/chat");

    for (uri, expected) in [
        ("goodvibes://host/prod-1", "index.html#/host/prod-1"),
        ("goodvibes://host/prod-1/", "index.html#/host/prod-1"),
        ("goodvibes://host/gpu_01.ts.net/chat", "index.html#/host/gpu_01.ts.net/chat"),
        ("goodvibes://host/gpu_01.ts.net/work", "index.html#/host/gpu_01.ts.net/work"),
        ("goodvibes://host/gpu_01.ts.net/settings", "index.html#/host/gpu_01.ts.net/settings"),
        (
            "goodvibes://host/prod-1/session/sess_abc-123",
            "index.html#/host/prod-1/session/sess_abc-123",
        ),
        (max_deep.as_str(), max_expected.as_str()),
    ] {
        assert_eq!(parse_deep_link_route(uri).expect("valid host deep link"), expected);
        let hash_only = expected.trim_start_matches("index.html");
        assert_eq!(validate_window_route(Some(hash_only)).expect("valid host window route"), expected);
        assert_eq!(
            decode_single_instance_message(uri),
            Some(SingleInstanceMessage::DeepLink(hash_only.to_string()))
        );
    }

    // Reject traversal, empty id, >64 chars, CRLF/control chars, query strings, unknown subroutes
    for bad_uri in [
        "goodvibes://host/",
        "goodvibes://host/.",
        "goodvibes://host/..",
        "goodvibes://host/../etc/passwd",
        "goodvibes://host/prod..1/chat",
        "goodvibes://host/prod%2f..%2fetc/chat",
        "goodvibes://host/prod\r\n/chat",
        "goodvibes://host/prod\n/chat",
        "goodvibes://host/prod\x00/chat",
        "goodvibes://host/prod-1/chat?ws=ws://evil",
        "goodvibes://host/prod-1/unknown-page",
        "goodvibes://host/prod-1/session/../etc",
        "goodvibes://host/bad host/chat",
        overlong_deep.as_str(),
    ] {
        assert!(
            parse_deep_link_route(bad_uri).is_err(),
            "parse_deep_link_route must reject {bad_uri:?}"
        );
    }

    for bad_win in [
        "#/host/",
        "#/host/..",
        "#/host/../etc",
        "#/host/prod..1/chat",
        "#/host/prod\r\n/chat",
        "#/host/prod-1/chat?ws=ws://evil",
        "#/host/prod-1/unknown",
        "#/host/prod-1/session/../etc",
        overlong_win.as_str(),
    ] {
        assert!(
            validate_window_route(Some(bad_win)).is_err(),
            "validate_window_route must reject {bad_win:?}"
        );
    }
}

#[test]
fn persists_desktop_hosts_store_with_0600_permissions_and_validates_profiles() {
    let dir = temp_test_dir("desktop-hosts");

    // 1. Default store when desktop-hosts.json does not exist yet
    let initial = load_desktop_hosts_from(&dir);
    assert_eq!(initial.active_host_id, "local");
    assert_eq!(initial.hosts.len(), 1);
    assert_eq!(initial.hosts[0].id, "local");

    // 2. Save a remote Tailscale host profile as default -> enforces 0600 & single default
    let store = save_desktop_host_in(
        &dir,
        DesktopHostProfile {
            id: "prod-gpu.1".to_string(),
            label: "Prod GPU".to_string(),
            url: "https://gpu.tail.ts.net:4878/".to_string(),
            relay_url: Some("https://relay.goodvibes.example/".to_string()),
            route_tier: "tailnet".to_string(),
            is_default: true,
        },
    )
    .expect("save prod host");
    assert_eq!(store.hosts.len(), 2);
    assert!(!store.hosts.iter().find(|h| h.id == "local").unwrap().is_default);
    let prod = store.hosts.iter().find(|h| h.id == "prod-gpu.1").unwrap();
    assert!(prod.is_default);
    assert_eq!(prod.route_tier, "tailscale");
    assert_eq!(prod.url, "https://gpu.tail.ts.net:4878");
    assert_eq!(prod.relay_url.as_deref(), Some("https://relay.goodvibes.example"));
    let mut shown = ShownHost {
        host_id: Some(prod.id.clone()),
        label: prod.label.clone(),
        route_tier: prod.route_tier.clone(),
        is_connected: true,
        shows: None,
    };
    assert_eq!(format_desktop_window_title(&shown), "GoodVibes — Prod GPU [tailscale]");
    shown.is_connected = false;
    assert_eq!(
        format_desktop_window_title(&shown),
        "GoodVibes — Prod GPU [tailscale] (not connected)"
    );

    let file_path = dir.join("desktop-hosts.json");
    assert!(file_path.is_file());
    #[cfg(unix)]
    {
        let mode = fs::metadata(&file_path)
            .expect("meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "desktop-hosts.json must be mode 0600 on Unix");
    }

    // 3. The default is read back. Without its host this computer is the default, and it can't be removed itself
    let reloaded = load_desktop_hosts_from(&dir);
    assert_eq!(reloaded.active_host_id, "prod-gpu.1");
    assert_eq!(reloaded.hosts.len(), 2);
    let without = remove_desktop_host_in(&dir, "prod-gpu.1").expect("remove prod host");
    assert_eq!(without.active_host_id, "local");
    assert_eq!(without.hosts.len(), 1);
    assert!(without.hosts[0].is_default);
    assert!(remove_desktop_host_in(&dir, "local").is_err());

    // 4. A file of GoodVibes 4.4.0, whose active host is the one chosen last, without this computer in it
    fs::write(
        &file_path,
        r#"{"activeHostId":"b","hosts":[{"id":"a","label":"A","url":"https://a.example","routeTier":"lan","isDefault":true},{"id":"b","label":"B","url":"https://b.example","routeTier":"lan","isDefault":false}]}"#,
    )
    .expect("write old file");
    let old = load_desktop_hosts_from(&dir);
    assert_eq!(old.active_host_id, "a");
    assert!(old.hosts.iter().any(|h| h.id == "local"));
    assert_eq!(old.hosts.iter().filter(|h| h.is_default).count(), 1);

    // 5. Reject invalid IDs, plaintext non-loopback URLs, userinfo URLs
    for bad_profile in [
        DesktopHostProfile {
            id: "../evil".to_string(),
            label: "Bad".to_string(),
            url: "https://ok.example:4878".to_string(),
            relay_url: None,
            route_tier: "tailscale".to_string(),
            is_default: false,
        },
        DesktopHostProfile {
            id: "plaintext-remote".to_string(),
            label: "Plaintext".to_string(),
            url: "http://10.0.0.5:4878".to_string(),
            relay_url: None,
            route_tier: "lan".to_string(),
            is_default: false,
        },
        DesktopHostProfile {
            id: "userinfo-url".to_string(),
            label: "Creds".to_string(),
            url: "https://user:pass@ok.example:4878".to_string(),
            relay_url: None,
            route_tier: "public".to_string(),
            is_default: false,
        },
        DesktopHostProfile {
            id: "bad-tier".to_string(),
            label: "Tier".to_string(),
            url: "https://ok.example:4878".to_string(),
            relay_url: None,
            route_tier: "carrier-pigeon".to_string(),
            is_default: false,
        },
    ] {
        assert!(
            save_desktop_host_in(&dir, bad_profile).is_err(),
            "must reject invalid host profile"
        );
    }

    // 6. Corrupt desktop-hosts.json falls back cleanly to default local store
    fs::write(&file_path, "{not-valid-json").expect("corrupt json");
    let fallback = load_desktop_hosts_from(&dir);
    assert_eq!(fallback.active_host_id, "local");
    assert_eq!(fallback.hosts.len(), 1);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn validates_plugins_routes_rejects_symlinks_and_hardens_window_state() {
    // 1. Plugins deep links & window routes & host subroutes
    assert_eq!(
        parse_deep_link_route("goodvibes://plugins").unwrap(),
        "index.html#/plugins"
    );
    assert_eq!(
        parse_deep_link_route("goodvibes://plugins/ops-suite:dash").unwrap(),
        "index.html#/plugins/ops-suite:dash"
    );
    assert_eq!(
        parse_deep_link_route("goodvibes://host/prod/plugins/ops-suite:dash").unwrap(),
        "index.html#/host/prod/plugins/ops-suite:dash"
    );
    assert_eq!(
        validate_window_route(Some("#/plugins/ops-suite:dash")).unwrap(),
        "index.html#/plugins/ops-suite:dash"
    );
    assert!(parse_deep_link_route("goodvibes://plugins/../etc/passwd").is_err());
    assert!(validate_window_route(Some("#/plugins/a/b/c")).is_err());

    // 2. save_window_state_to enforces 0700 dir + atomic 0600 file and rejects symlinks
    let dir = temp_test_dir("window-state-hardening");
    let state = WindowState {
        width: 1200,
        height: 800,
        x: Some(50),
        y: Some(60),
        maximized: false,
    };
    save_window_state_to(&dir, state.clone()).expect("save window state");
    let loaded = load_window_state_from(&dir).expect("load window state");
    assert_eq!(loaded, state);

    #[cfg(unix)]
    {
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        let file_mode = fs::metadata(dir.join("window-state.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "data dir must be 0700");
        assert_eq!(file_mode, 0o600, "window-state.json must be 0600");

        // Symlink rejection on daemon.json, window-state.json, and desktop-instance.sock
        let sym_dir = temp_test_dir("symlink-rejection");
        let decoy = sym_dir.join("decoy.txt");
        fs::write(&decoy, "{}").unwrap();
        std::os::unix::fs::symlink(&decoy, sym_dir.join("daemon.json")).unwrap();
        std::os::unix::fs::symlink(&decoy, sym_dir.join("window-state.json")).unwrap();
        std::os::unix::fs::symlink(&decoy, sym_dir.join("desktop-instance.sock")).unwrap();

        assert!(
            read_daemon_discovery_from(&sym_dir).is_err(),
            "must refuse symlinked daemon.json"
        );
        assert!(
            load_window_state_from(&sym_dir).is_none(),
            "must refuse symlinked window-state.json on load"
        );
        assert!(
            save_window_state_to(&sym_dir, state.clone()).is_err(),
            "must refuse overwriting symlinked window-state.json"
        );
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        {
            assert!(
                try_acquire_single_instance_in(&sym_dir, &SingleInstanceMessage::Focus).is_err(),
                "must refuse symlinked desktop-instance.sock"
            );
        }
        let _ = fs::remove_dir_all(&sym_dir);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn ends_a_starting_daemon_and_waits_until_it_has_stored_everything() {
    let dir = temp_test_dir("restart-terminate-pid");
    // Has the data folder like a daemon that starts, and takes a moment to end.
    let script = r#"
        const { Database } = require("bun:sqlite");
        const lock = new Database("owner.writer.sqlite");
        lock.exec("BEGIN IMMEDIATE");
        const note = (state) => require("fs").writeFileSync("owner.json", JSON.stringify({ pid: process.pid, ...state }));
        note({ service: "starting" });
        process.on("SIGTERM", () => {
            note({ service: "ending", why: "Waiting until Laptop answers your chats…" });
            setTimeout(() => process.exit(0), 300);
        });
        setInterval(() => {}, 10000);
        console.log("ready");
    "#;
    let mut child = match Command::new("bun")
        .args(["-e", script])
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => {
            let _ = fs::remove_dir_all(&dir);
            return;
        }
    };
    let pid = child.id();
    let mut ready = [0u8; 5];
    let mut stdout = child.stdout.take().expect("stdout of the child");
    stdout.read_exact(&mut ready).expect("child says that it is ready");
    let holder = home_holder(&dir).expect("the child has the data folder");
    assert_eq!((holder.pid, holder.service.as_deref()), (pid, Some("starting")));

    // Reap in a background thread so the process does not linger as a zombie when it has ended
    let reaper = std::thread::spawn(move || child.wait().expect("child has ended"));
    let mut said = Vec::new();
    let stopped = terminate_live_local_daemon_in(&dir, &mut |why| said.push(why))
        .expect("end the live daemon");
    assert_eq!(stopped, Some(pid));
    assert_eq!(reaper.join().expect("reaper").code(), Some(0), "it must end by itself");
    assert!(said.iter().all(|why| why.contains("is ending")));
    assert!(said.iter().any(|why| why.ends_with("Waiting until Laptop answers your chats…")));
    assert_eq!(home_holder(&dir), None);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn validates_preview_window_urls_strictly_loopback_only() {
    for good in [
        "http://127.0.0.1:5173",
        "http://127.0.0.1:3000/app?tab=home#top",
        "http://localhost:8080/dashboard",
        "https://127.0.0.1:8443/preview",
        "http://[::1]:4321/",
    ] {
        assert!(
            validate_preview_window_url(good).is_ok(),
            "should allow loopback preview URL: {good}"
        );
    }

    for bad in [
        "",
        "https://example.com:443/app",
        "http://192.168.1.25:3000",
        "http://0.0.0.0:3000",
        "http://127.0.0.1/no-port",
        "http://127.0.0.1:0/zero-port",
        "http://user:pass@127.0.0.1:3000",
        "http://127.0.0.1:3000@evil.example/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "ws://127.0.0.1:3000/ws",
        "http://127.0.0.1:3000/\r\nX-Test: 1",
        "http://127.0.0.1:3000/<script>",
    ] {
        assert!(
            validate_preview_window_url(bad).is_err(),
            "must reject non-loopback or unsafe preview URL: {bad}"
        );
    }

    assert_eq!(format_preview_window_title(None), "GoodVibes Preview");
    assert_eq!(
        format_preview_window_title(Some("  Vite App\n\x00 ")),
        "GoodVibes Preview — Vite App"
    );
}

#[test]
fn enforces_canonical_workspace_containment_and_blocks_symlink_escapes() {
    let root = temp_test_dir("ws-contain");
    let workspace = root.join("workspace");
    let nested = workspace.join("src");
    let outside = root.join("outside");
    fs::create_dir_all(&nested).expect("mkdir nested");
    fs::create_dir_all(&outside).expect("mkdir outside");

    let valid_file = nested.join("main.ts");
    let outside_file = outside.join("secret.txt");
    let launcher_file = workspace.join("evil.desktop");
    fs::write(&valid_file, "export const x = 1;\n").expect("write valid");
    fs::write(&outside_file, "top-secret\n").expect("write outside");
    fs::write(&launcher_file, "[Desktop Entry]\nExec=id\n").expect("write launcher");

    let ws_str = workspace.to_string_lossy().to_string();

    // Valid relative and absolute files inside workspace succeed
    let rel_open = resolve_open_file_target("src/main.ts", &ws_str).expect("relative open");
    assert_eq!(rel_open, fs::canonicalize(&valid_file).unwrap());
    let abs_open =
        resolve_open_file_target(&valid_file.to_string_lossy(), &ws_str).expect("abs open");
    assert_eq!(abs_open, fs::canonicalize(&valid_file).unwrap());

    let reveal = resolve_reveal_target("src/main.ts", &ws_str).expect("reveal target");
    #[cfg(target_os = "macos")]
    assert_eq!(reveal, fs::canonicalize(&valid_file).unwrap());
    #[cfg(not(target_os = "macos"))]
    assert_eq!(reveal, fs::canonicalize(&nested).unwrap());

    // Traversal outside workspace is blocked
    assert!(resolve_contained_workspace_path("../outside/secret.txt", &ws_str).is_err());
    assert!(resolve_contained_workspace_path(&outside_file.to_string_lossy(), &ws_str).is_err());

    // Sensitive system roots are refused as workspace_root
    assert!(resolve_contained_workspace_path("hosts", "/etc").is_err());
    assert!(resolve_contained_workspace_path("etc/hosts", "/").is_err());

    // Directories are refused by open_workspace_file (only regular files)
    assert!(resolve_open_file_target("src", &ws_str).is_err());

    // OS desktop launcher files are refused by open_workspace_file
    assert!(resolve_open_file_target("evil.desktop", &ws_str).is_err());

    // Symlink inside workspace pointing outside workspace MUST be refused
    #[cfg(unix)]
    {
        let escape_link = nested.join("escape.txt");
        std::os::unix::fs::symlink(&outside_file, &escape_link).expect("create escape symlink");
        assert!(
            resolve_contained_workspace_path("src/escape.txt", &ws_str).is_err(),
            "symlink escaping workspace must be rejected"
        );
        assert!(resolve_reveal_target("src/escape.txt", &ws_str).is_err());
        assert!(resolve_open_file_target("src/escape.txt", &ws_str).is_err());

        let escape_dir = workspace.join("escape-dir");
        std::os::unix::fs::symlink(&outside, &escape_dir).expect("create dir symlink");
        assert!(
            resolve_contained_workspace_path("escape-dir/secret.txt", &ws_str).is_err(),
            "nested symlink directory escaping workspace must be rejected"
        );
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn selects_screenshot_backends_and_enforces_png_size_and_format_bounds() {
    // Mode parsing
    assert_eq!(parse_screenshot_mode(None).unwrap(), ScreenshotMode::Region);
    assert_eq!(parse_screenshot_mode(Some("region")).unwrap(), ScreenshotMode::Region);
    assert_eq!(parse_screenshot_mode(Some("screen")).unwrap(), ScreenshotMode::Screen);
    assert!(parse_screenshot_mode(Some("window;rm -rf /")).is_err());

    // Wayland/Hyprland backend selection
    assert_eq!(
        select_screenshot_backend("linux", ScreenshotMode::Region, true, |t| {
            matches!(t, "slurp" | "grim")
        })
        .unwrap(),
        ScreenshotBackend::GrimSlurp
    );
    assert_eq!(
        select_screenshot_backend("linux", ScreenshotMode::Screen, true, |t| t == "grim").unwrap(),
        ScreenshotBackend::GrimFull
    );
    assert_eq!(
        select_screenshot_backend("linux", ScreenshotMode::Region, true, |t| t == "spectacle")
            .unwrap(),
        ScreenshotBackend::Spectacle
    );
    assert_eq!(
        select_screenshot_backend("linux", ScreenshotMode::Region, true, |t| {
            t == "gnome-screenshot"
        })
        .unwrap(),
        ScreenshotBackend::GnomeScreenshot
    );
    // X11 fallback tools
    assert_eq!(
        select_screenshot_backend("linux", ScreenshotMode::Region, false, |t| t == "import")
            .unwrap(),
        ScreenshotBackend::ImageMagickImport
    );
    assert_eq!(
        select_screenshot_backend("linux", ScreenshotMode::Screen, false, |t| t == "scrot")
            .unwrap(),
        ScreenshotBackend::Scrot
    );
    // macOS
    assert_eq!(
        select_screenshot_backend("macos", ScreenshotMode::Region, false, |t| {
            t == "screencapture"
        })
        .unwrap(),
        ScreenshotBackend::MacOsScreencapture
    );
    // No tools installed returns clear error
    assert!(select_screenshot_backend("linux", ScreenshotMode::Region, true, |_| false).is_err());

    // Base64 encoder sanity
    assert_eq!(encode_base64(b""), "");
    assert_eq!(encode_base64(b"f"), "Zg==");
    assert_eq!(encode_base64(b"fo"), "Zm8=");
    assert_eq!(encode_base64(b"foo"), "Zm9v");
    assert_eq!(encode_base64(b"GoodVibes"), "R29vZFZpYmVz");

    // Valid minimal PNG header (16x12)
    let mut fake_png = vec![
        137, 80, 78, 71, 13, 10, 26, 10, // PNG signature
        0, 0, 0, 13, // IHDR length
        b'I', b'H', b'D', b'R',
        0, 0, 0, 16, // width = 16
        0, 0, 0, 12, // height = 12
        8, 6, 0, 0, 0,
    ];
    assert_eq!(parse_png_dimensions(&fake_png), Some((16, 12)));
    let res = build_screenshot_result_from_bytes(&fake_png).expect("valid png result");
    assert!(res.data_url.starts_with("data:image/png;base64,"));
    assert_eq!(res.width, Some(16));
    assert_eq!(res.height, Some(12));
    assert_eq!(res.bytes, fake_png.len());

    // Rejects non-PNG payload and oversized payload (> 8 MiB)
    assert!(build_screenshot_result_from_bytes(b"not a png").is_err());
    fake_png.resize(MAX_SCREENSHOT_BYTES + 1, 0);
    assert!(build_screenshot_result_from_bytes(&fake_png).is_err());

    // Bounded file read enforces size cap and rejects symlinks
    let dir = temp_test_dir("shot-bounds");
    let small_path = dir.join("small.png");
    let mut small_png = vec![
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0, 8, 0, 0,
        0, 8,
    ];
    fs::write(&small_path, &small_png).expect("write small png");
    assert_eq!(read_bounded_png_file(&small_path, 64).unwrap(), small_png);
    assert!(read_bounded_png_file(&small_path, 8).is_err());

    #[cfg(unix)]
    {
        let link_path = dir.join("link.png");
        std::os::unix::fs::symlink(&small_path, &link_path).expect("symlink png");
        assert!(read_bounded_png_file(&link_path, 64).is_err());
    }

    small_png.clear();
    let empty_path = dir.join("empty.png");
    fs::write(&empty_path, &small_png).expect("write empty");
    assert!(read_bounded_png_file(&empty_path, 64).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn validates_speech_backend_selection() {
    let model = PathBuf::from("/tmp/ggml-base.en.bin");
    let whisper_plan = select_speech_backend(
        "linux",
        |t| matches!(t, "whisper-cli" | "arecord"),
        || Some(model.clone()),
    )
    .expect("whisper plan");
    assert_eq!(
        whisper_plan,
        SpeechBackendPlan::WhisperCli {
            whisper_bin: "whisper-cli".to_string(),
            recorder_bin: "arecord".to_string(),
            model_path: model.clone(),
        }
    );

    // Missing model returns clear unavailability reason
    let no_model_err = select_speech_backend(
        "linux",
        |t| matches!(t, "whisper-cli" | "arecord"),
        || None,
    )
    .expect_err("missing model");
    assert!(no_model_err.contains("GGML Whisper model"));

    // macOS falls back to `hear` when whisper-cli is absent
    assert_eq!(
        select_speech_backend("macos", |t| t == "hear", || None).expect("macos hear"),
        SpeechBackendPlan::MacOsHear
    );

    // Neither installed returns helpful unavailable reason
    let unavailable = select_speech_backend("linux", |_| false, || None)
        .expect_err("no backend");
    assert!(unavailable.contains("No local OS speech-to-text backend"));

    // Model candidates prioritize explicit env override
    let data_dir = Path::new("/home/dev/.goodvibes/v4");
    let cands = resolve_whisper_model_candidates(data_dir, Some("/custom/model.bin"), "en-US");
    assert_eq!(cands[0], PathBuf::from("/custom/model.bin"));
    assert!(cands[1].ends_with("models/ggml-base.en.bin"));

    // A model for English alone hears another language only when there is no other
    let german = resolve_whisper_model_candidates(data_dir, Some("/custom/model.bin"), "de-DE");
    assert_eq!(german[0], PathBuf::from("/custom/model.bin"));
    assert!(german[1].ends_with("models/ggml-base.bin"));
    assert!(german[german.len() - 1].ends_with("ggml-tiny.en.bin"));
}
