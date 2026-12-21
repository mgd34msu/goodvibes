#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::fs;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::io::{Read, Write};
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::os::unix::fs::PermissionsExt;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::path::{Path, PathBuf};
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::sync::Arc;
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
use std::sync::Mutex;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use std::time::Duration;

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
use crate::hosts::ensure_safe_state_dir;
use crate::routes::{parse_deep_link_route, validate_window_route};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SingleInstanceMessage {
    Focus,
    DeepLink(String),
}

/// Encode a single-instance handoff line (`FOCUS\n` or `ROUTE:<hash_route>\n`).
pub fn encode_single_instance_message(msg: &SingleInstanceMessage) -> String {
    match msg {
        SingleInstanceMessage::Focus => "FOCUS\n".to_string(),
        SingleInstanceMessage::DeepLink(route) => format!("ROUTE:{route}\n"),
    }
}

/// Strictly decode and re-validate a single-instance IPC message received from a secondary process.
pub fn decode_single_instance_message(raw: &str) -> Option<SingleInstanceMessage> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return None;
    }
    if trimmed == "FOCUS" {
        return Some(SingleInstanceMessage::Focus);
    }
    if let Some(route) = trimmed.strip_prefix("ROUTE:") {
        let validated = validate_window_route(Some(route)).ok()?;
        let hash_route = validated.trim_start_matches("index.html").to_string();
        return Some(SingleInstanceMessage::DeepLink(hash_route));
    }
    if trimmed.starts_with("goodvibes://") {
        let validated = parse_deep_link_route(trimmed).ok()?;
        let hash_route = validated.trim_start_matches("index.html").to_string();
        return Some(SingleInstanceMessage::DeepLink(hash_route));
    }
    None
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub enum SingleInstanceAcquire {
    Primary(SingleInstanceListener),
    SecondaryNotified,
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub struct SingleInstanceListener {
    listener: std::os::unix::net::UnixListener,
    sock_path: PathBuf,
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub struct SingleInstanceHandle {
    sock_path: PathBuf,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
impl SingleInstanceHandle {
    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = std::os::unix::net::UnixStream::connect(&self.sock_path);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
        let _ = fs::remove_file(&self.sock_path);
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
impl Drop for SingleInstanceHandle {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
impl SingleInstanceListener {
    pub fn spawn_dispatch<F>(self, mut on_message: F) -> SingleInstanceHandle
    where
        F: FnMut(SingleInstanceMessage) + Send + 'static,
    {
        use std::io::BufRead;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let listener = self.listener;
        let sock_path = self.sock_path.clone();
        let join = std::thread::spawn(move || {
            for incoming in listener.incoming() {
                if stop_clone.load(Ordering::Acquire) {
                    break;
                }
                let Ok(mut stream) = incoming else {
                    continue;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                let mut reader = std::io::BufReader::new(Read::by_ref(&mut stream).take(512));
                let mut line = String::new();
                if reader.read_line(&mut line).is_ok() {
                    if let Some(msg) = decode_single_instance_message(&line) {
                        on_message(msg);
                        let _ = stream.write_all(b"OK\n");
                    } else {
                        let _ = stream.write_all(b"ERR\n");
                    }
                    let _ = stream.flush();
                }
            }
            let _ = fs::remove_file(&sock_path);
        });
        SingleInstanceHandle {
            sock_path: self.sock_path,
            stop,
            join: Some(join),
        }
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
fn notify_existing_unix_instance(
    sock_path: &Path,
    message: &SingleInstanceMessage,
) -> std::io::Result<()> {
    let mut stream = std::os::unix::net::UnixStream::connect(sock_path)?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let encoded = encode_single_instance_message(message);
    stream.write_all(encoded.as_bytes())?;
    stream.flush()?;
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let mut ack = [0u8; 16];
    let _ = stream.read(&mut ack);
    Ok(())
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "ios"))))]
pub fn try_acquire_single_instance_in(
    data_dir: &Path,
    message: &SingleInstanceMessage,
) -> Result<SingleInstanceAcquire, String> {
    ensure_safe_state_dir(data_dir, "single-instance state dir")?;
    let sock_path = data_dir.join("desktop-instance.sock");

    if let Ok(meta) = fs::symlink_metadata(&sock_path) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(format!(
                "Refusing symlink or directory at single-instance socket path {}",
                sock_path.display()
            ));
        }
    }

    match notify_existing_unix_instance(&sock_path, message) {
        Ok(()) => return Ok(SingleInstanceAcquire::SecondaryNotified),
        Err(err) => match err.kind() {
            std::io::ErrorKind::NotFound => {}
            std::io::ErrorKind::ConnectionRefused => {
                // Clean stale socket ONLY when connect fails with ECONNREFUSED and entry is NOT a symlink/dir.
                if let Ok(meta) = fs::symlink_metadata(&sock_path) {
                    if meta.file_type().is_symlink() || meta.is_dir() {
                        return Err(format!(
                            "Refusing to remove symlink or directory at {}",
                            sock_path.display()
                        ));
                    }
                    let _ = fs::remove_file(&sock_path);
                }
            }
            _ => {
                return Err(format!(
                    "Single-instance socket check failed for {}: {err}",
                    sock_path.display()
                ));
            }
        },
    }

    match std::os::unix::net::UnixListener::bind(&sock_path) {
        Ok(listener) => {
            let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));
            Ok(SingleInstanceAcquire::Primary(SingleInstanceListener {
                listener,
                sock_path,
            }))
        }
        Err(bind_err) if bind_err.kind() == std::io::ErrorKind::AddrInUse => {
            // Another instance won the bind race — hand off to it.
            notify_existing_unix_instance(&sock_path, message)
                .map(|()| SingleInstanceAcquire::SecondaryNotified)
                .map_err(|e| format!("Failed notifying racing primary instance: {e}"))
        }
        Err(bind_err) => Err(format!(
            "Failed binding single-instance socket {}: {bind_err}",
            sock_path.display()
        )),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub(crate) struct SingleInstanceGuard(pub(crate) Mutex<Option<SingleInstanceHandle>>);
