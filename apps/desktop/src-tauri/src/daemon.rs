use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

use crate::discovery::{
    home_holder, is_daemon_pid_alive, is_daemon_reachable, resolve_daemon_discovery,
    DaemonDiscovery, HomeHolder,
};
use crate::emit_webview_app_event;
use crate::hosts::ensure_safe_state_dir;

pub(crate) const DAEMON_BOOT_LOG_MAX_BYTES: u64 = 1024 * 1024;
const DAEMON_BOOT_LOG_TAIL_LINES: usize = 40;
const DAEMON_BOOT_LOG_TAIL_BYTES: u64 = 16 * 1024;

pub(crate) struct DaemonBootTracker(pub(crate) Mutex<Option<String>>);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonReadyPayload {
    pub url: String,
    pub ws_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonBootErrorPayload {
    pub message: String,
    pub log_tail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonWaitingPayload {
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonBootDiagnostics {
    pub log_path: String,
    pub last_error: Option<String>,
    pub tail_lines: Vec<String>,
    pub daemon_alive: bool,
    /// What is waited for while the daemon does not answer yet.
    pub waiting: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRestartResult {
    pub ok: bool,
    pub message: String,
    pub url: Option<String>,
    pub ws_url: Option<String>,
    pub log_path: String,
    pub last_error: Option<String>,
    pub tail_lines: Vec<String>,
    pub daemon_alive: bool,
}

/// Build ordered candidate `(binary_path, needs_daemon_subcommand)` list for local daemon auto-start.
pub fn daemon_binary_candidates(
    exe_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Vec<(PathBuf, bool)> {
    let mut candidates: Vec<(PathBuf, bool)> = Vec::new();
    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = exe_dir {
        search_dirs.push(dir.to_path_buf());
    }
    if let Some(home) = home_dir {
        search_dirs.push(home.join(".goodvibes").join("v4").join("runtime"));
        search_dirs.push(home.join(".goodvibes").join("bin"));
        search_dirs.push(home.join(".local").join("bin"));
    }
    let bin_names: &[(&str, bool)] = &[("goodvibes-daemon", false), ("goodvibes", true)];

    for dir in &search_dirs {
        for &(name, needs_arg) in bin_names {
            let p = dir.join(name);
            if p.is_file() {
                candidates.push((p, needs_arg));
            }
        }
    }
    for &(name, needs_arg) in bin_names {
        candidates.push((PathBuf::from(name), needs_arg));
    }
    candidates
}

/// Its three numbers, and whether it was released: `4.5.0-rc.1` comes before `4.5.0`.
pub type Version = (u64, u64, u64, bool);

/// The version in `goodvibes 4.5.0` and the like.
pub fn version_in(said: &str) -> Option<Version> {
    let word = said.split_whitespace().last()?.trim_start_matches('v');
    let (numbers, is_release) = match word.split_once('-') {
        Some((numbers, _)) => (numbers, false),
        None => (word.split('+').next()?, true),
    };
    let mut parts = numbers.split('.').map(|part| part.parse::<u64>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??, is_release))
}

/// The file behind a candidate, also of one that is only a name on the search path.
fn file_of(program: &Path) -> Option<PathBuf> {
    if program.components().count() > 1 {
        return fs::canonicalize(program).ok();
    }
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .map(|dir| dir.join(program))
        .find(|path| path.is_file())
        .and_then(|path| fs::canonicalize(path).ok())
}

/// What the programs in a folder say about their version. Only `goodvibes` is asked: a
/// `goodvibes-daemon` of 4.4.0 and earlier would start the service instead.
fn version_in_folder(folder: &Path) -> Option<Version> {
    let program = folder.join("goodvibes");
    if !program.is_file() {
        return None;
    }
    // The programs up to 4.4.0 run what a `bunfig.toml` names in the folder they are started in.
    let said = Command::new(program)
        .arg("--version")
        .current_dir("/")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    version_in(&String::from_utf8_lossy(&said.stdout))
}

/// The newest one comes first, since an older version can't read data that a newer one has used.
/// Where there are several of the same version, their order stays. `own_daemon` came with this app.
pub fn newest_first(
    candidates: Vec<(PathBuf, bool)>,
    own_daemon: Option<&Path>,
) -> Vec<(PathBuf, bool)> {
    let own_daemon = own_daemon.and_then(file_of);
    let mut programs: Vec<(PathBuf, bool, PathBuf)> = Vec::new();
    for (program, needs_arg) in candidates {
        if let Some(file) = file_of(&program) {
            if !programs.iter().any(|(_, _, known)| *known == file) {
                programs.push((program, needs_arg, file));
            }
        }
    }
    let folder_of = |file: &Path| file.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut folders: Vec<PathBuf> = programs
        .iter()
        .filter(|(_, _, file)| Some(file) != own_daemon.as_ref())
        .map(|(_, _, file)| folder_of(file))
        .collect();
    folders.sort();
    folders.dedup();
    let versions: Vec<(PathBuf, Option<Version>)> = std::thread::scope(|scope| {
        let asked: Vec<_> = folders
            .iter()
            .map(|folder| (folder, scope.spawn(|| version_in_folder(folder))))
            .collect();
        asked
            .into_iter()
            .map(|(folder, answer)| (folder.clone(), answer.join().ok().flatten()))
            .collect()
    });
    let version_of = |file: &PathBuf| {
        if Some(file) == own_daemon.as_ref() {
            return version_in(env!("CARGO_PKG_VERSION"));
        }
        let folder = folder_of(file);
        versions
            .iter()
            .find(|(asked, _)| *asked == folder)
            .and_then(|(_, version)| *version)
    };
    programs.sort_by_key(|(_, _, file)| std::cmp::Reverse(version_of(file)));
    programs
        .into_iter()
        .map(|(program, needs_arg, _)| (program, needs_arg))
        .collect()
}

fn find_checkout_daemon_entry(start_dir: Option<&Path>) -> Option<PathBuf> {
    let mut cur = start_dir?.to_path_buf();
    for _ in 0..8 {
        let candidate = cur.join("apps").join("daemon").join("src").join("index.ts");
        if candidate.is_file() {
            return Some(candidate);
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

/// Canonical path to the desktop-managed local daemon boot diagnostics log.
pub fn daemon_boot_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("desktop-daemon-boot.log")
}

/// Ensure `<data_dir>/logs/desktop-daemon-boot.log` exists with owner-only permissions
/// (`0700` dir / `0600` file on Unix), rotating to `.log.1` when the current file reaches 1 MiB.
/// Refuses symlinks or non-regular files at `logs/`, `desktop-daemon-boot.log`, and `.log.1`.
pub fn prepare_daemon_boot_log(data_dir: &Path) -> Result<(PathBuf, fs::File), String> {
    ensure_safe_state_dir(data_dir, "daemon state dir")?;
    let logs_dir = data_dir.join("logs");
    ensure_safe_state_dir(&logs_dir, "daemon logs dir")?;
    let log_path = daemon_boot_log_path(data_dir);
    let existing_meta = match fs::symlink_metadata(&log_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "Refusing symlink or non-regular daemon boot log: {}",
                    log_path.display()
                ));
            }
            Some(meta)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(format!(
                "Failed inspecting daemon boot log {}: {err}",
                log_path.display()
            ));
        }
    };
    if let Some(meta) = existing_meta {
        if meta.len() >= DAEMON_BOOT_LOG_MAX_BYTES {
            let rotated = logs_dir.join("desktop-daemon-boot.log.1");
            if let Ok(rot_meta) = fs::symlink_metadata(&rotated) {
                if rot_meta.file_type().is_symlink() || rot_meta.is_dir() {
                    return Err(format!(
                        "Refusing symlink or directory at rotated daemon boot log: {}",
                        rotated.display()
                    ));
                }
            }
            let _ = fs::rename(&log_path, &rotated);
            #[cfg(unix)]
            {
                if let Ok(rot_meta) = fs::symlink_metadata(&rotated) {
                    if !rot_meta.file_type().is_symlink() && rot_meta.is_file() {
                        let _ = fs::set_permissions(&rotated, fs::Permissions::from_mode(0o600));
                    }
                }
            }
        }
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let file = opts
        .open(&log_path)
        .map_err(|e| format!("Failed opening daemon boot log {}: {e}", log_path.display()))?;
    let post_link_meta = fs::symlink_metadata(&log_path)
        .map_err(|e| format!("Failed verifying daemon boot log {}: {e}", log_path.display()))?;
    let file_meta = file
        .metadata()
        .map_err(|e| format!("Failed stating opened daemon boot log {}: {e}", log_path.display()))?;
    if post_link_meta.file_type().is_symlink() || !post_link_meta.is_file() || !file_meta.is_file()
    {
        return Err(format!(
            "Refusing symlink or non-regular daemon boot log: {}",
            log_path.display()
        ));
    }
    #[cfg(unix)]
    {
        if file_meta.dev() != post_link_meta.dev() || file_meta.ino() != post_link_meta.ino() {
            return Err(format!(
                "Refusing daemon boot log whose path changed during open: {}",
                log_path.display()
            ));
        }
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    Ok((log_path, file))
}

fn append_daemon_boot_log_line(data_dir: &Path, line: &str) {
    if let Ok((_, mut file)) = prepare_daemon_boot_log(data_dir) {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{ts}] {line}");
    }
}

/// Read up to the last `max_lines` lines from `<data_dir>/logs/desktop-daemon-boot.log`
/// (bounded to the trailing 16 KiB so large logs never allocate excessively).
/// Refuses symlinks or non-regular files at `logs/` or `desktop-daemon-boot.log`.
pub fn read_daemon_boot_log_tail(data_dir: &Path, max_lines: usize) -> Vec<String> {
    let Ok(root_meta) = fs::symlink_metadata(data_dir) else {
        return Vec::new();
    };
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Vec::new();
    }
    let logs_dir = data_dir.join("logs");
    let Ok(dir_meta) = fs::symlink_metadata(&logs_dir) else {
        return Vec::new();
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Vec::new();
    }
    let path = daemon_boot_log_path(data_dir);
    let Ok(link_meta) = fs::symlink_metadata(&path) else {
        return Vec::new();
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Vec::new();
    }
    let Ok(mut file) = fs::File::open(&path) else {
        return Vec::new();
    };
    let Ok(file_meta) = file.metadata() else {
        return Vec::new();
    };
    if !file_meta.is_file() {
        return Vec::new();
    }
    #[cfg(unix)]
    {
        if file_meta.dev() != link_meta.dev() || file_meta.ino() != link_meta.ino() {
            return Vec::new();
        }
    }
    let len = file_meta.len();
    if len == 0 || max_lines == 0 {
        return Vec::new();
    }
    let start = len.saturating_sub(DAEMON_BOOT_LOG_TAIL_BYTES);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if file.take(DAEMON_BOOT_LOG_TAIL_BYTES).read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect();
    if start > 0 && !lines.is_empty() {
        // Drop potentially partial first line when seeking mid-file.
        lines.remove(0);
    }
    if lines.len() > max_lines {
        let keep_from = lines.len() - max_lines;
        lines.drain(..keep_from);
    }
    lines
}

/// Collect a point-in-time snapshot of local daemon boot diagnostics for `data_dir`.
pub fn collect_daemon_boot_diagnostics_in(
    data_dir: &Path,
    last_error: Option<String>,
) -> DaemonBootDiagnostics {
    let daemon_alive = resolve_daemon_discovery(data_dir)
        .ok()
        .filter(is_daemon_reachable)
        .is_some();
    let holder = if daemon_alive { None } else { home_holder(data_dir) };
    DaemonBootDiagnostics {
        log_path: daemon_boot_log_path(data_dir).display().to_string(),
        last_error,
        tail_lines: read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES),
        daemon_alive,
        waiting: holder.map(|h| h.describe()),
    }
}

/// A daemon that this app has started.
struct StartedDaemon {
    pid: u32,
    message: String,
    /// Its exit code, once it has ended.
    end: Arc<OnceLock<Option<i32>>>,
}

fn spawn_daemon_with_log(
    cmd: &mut Command,
    data_dir: &Path,
    label: &str,
) -> Result<StartedDaemon, String> {
    let (_, mut log_file) = prepare_daemon_boot_log(data_dir)?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(log_file, "[{ts}] Launching local daemon: {label}");
    let stderr_file = log_file
        .try_clone()
        .map_err(|e| format!("Failed cloning daemon boot log handle: {e}"))?;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .map_err(|e| format!("Failed to spawn {label}: {e}"))?;
    let pid = child.id();
    let end = Arc::new(OnceLock::new());
    let noted = Arc::clone(&end);
    std::thread::spawn(move || {
        let _ = noted.set(child.wait().ok().and_then(|status| status.code()));
    });
    Ok(StartedDaemon {
        pid,
        message: format!("Started {label} (pid {pid})"),
        end,
    })
}

fn start_local_daemon_blocking_in(data_dir: &Path) -> Result<StartedDaemon, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let home_dir = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .filter(|h| !h.trim().is_empty())
        .map(PathBuf::from);
    let own_daemon = exe_dir.as_deref().map(|dir| dir.join("goodvibes-daemon"));
    let candidates = newest_first(
        daemon_binary_candidates(exe_dir.as_deref(), home_dir.as_deref()),
        own_daemon.as_deref(),
    );

    for (bin, needs_daemon_arg) in candidates {
        let mut cmd = Command::new(&bin);
        if needs_daemon_arg {
            cmd.arg("daemon");
        }
        let label = if needs_daemon_arg {
            format!("{} daemon", bin.display())
        } else {
            bin.display().to_string()
        };
        if let Ok(started) = spawn_daemon_with_log(&mut cmd, data_dir, &label) {
            return Ok(started);
        }
    }

    // Checkout fallback: when launched from `apps/desktop/src-tauri/target/...` without
    // globally installed binaries, auto-start the workspace daemon via `bun`.
    if let Some(entry) = find_checkout_daemon_entry(exe_dir.as_deref()) {
        let mut bun_bins: Vec<PathBuf> = Vec::new();
        if let Some(home) = home_dir.as_deref() {
            let local_bun = home.join(".bun").join("bin").join("bun");
            if local_bun.is_file() {
                bun_bins.push(local_bun);
            }
        }
        bun_bins.push(PathBuf::from("bun"));
        for bun in bun_bins {
            let mut cmd = Command::new(&bun);
            // `whole-checkout.ts` says what Bun would otherwise read in the folder it is started in.
            cmd.args(["--config=/dev/null", "--no-env-file", "--tsconfig-override=/dev"]);
            cmd.arg(&entry);
            let label = format!("{} {}", bun.display(), entry.display());
            if let Ok(started) = spawn_daemon_with_log(&mut cmd, data_dir, &label) {
                return Ok(started);
            }
        }
    }

    let err = "Could not find `goodvibes-daemon` or `goodvibes` in sibling dir, ~/.goodvibes/bin, ~/.local/bin, or PATH".to_string();
    append_daemon_boot_log_line(data_dir, &format!("Boot error: {err}"));
    Err(err)
}

fn set_last_boot_error(app: &tauri::AppHandle, err: Option<String>) {
    if let Ok(mut guard) = app.state::<DaemonBootTracker>().0.lock() {
        *guard = err;
    }
}

pub(crate) fn get_last_boot_error(app: &tauri::AppHandle) -> Option<String> {
    app.state::<DaemonBootTracker>()
        .0
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

/// Tells every window why nothing happens yet, once for each reason.
struct WaitingNotice<'a> {
    app: &'a tauri::AppHandle,
    said: String,
}

impl<'a> WaitingNotice<'a> {
    fn new(app: &'a tauri::AppHandle) -> Self {
        Self { app, said: String::new() }
    }

    fn tell(&mut self, message: String) {
        if message == self.said {
            return;
        }
        let payload = DaemonWaitingPayload { message };
        emit_webview_app_event(self.app, "goodvibes:daemon-waiting", &payload);
        self.said = payload.message;
    }
}

fn report_ready(
    app: &tauri::AppHandle,
    data_dir: &Path,
    disc: DaemonDiscovery,
    message: String,
) -> DaemonRestartResult {
    set_last_boot_error(app, None);
    let ready = DaemonReadyPayload {
        url: disc.url.clone(),
        ws_url: disc.ws_url.clone(),
    };
    emit_webview_app_event(app, "goodvibes:daemon-ready", &ready);
    DaemonRestartResult {
        ok: true,
        message,
        url: Some(disc.url),
        ws_url: Some(disc.ws_url),
        log_path: daemon_boot_log_path(data_dir).display().to_string(),
        last_error: None,
        tail_lines: read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES),
        daemon_alive: true,
    }
}

fn report_boot_error(app: &tauri::AppHandle, data_dir: &Path, err: String) -> DaemonRestartResult {
    set_last_boot_error(app, Some(err.clone()));
    let tail_lines = read_daemon_boot_log_tail(data_dir, DAEMON_BOOT_LOG_TAIL_LINES);
    let payload = DaemonBootErrorPayload {
        message: err.clone(),
        log_tail: tail_lines.join("\n"),
    };
    emit_webview_app_event(app, "goodvibes:daemon-boot-error", &payload);
    DaemonRestartResult {
        ok: false,
        message: err.clone(),
        url: None,
        ws_url: None,
        log_path: daemon_boot_log_path(data_dir).display().to_string(),
        last_error: Some(err),
        tail_lines,
        daemon_alive: false,
    }
}

/// A daemon ends with this code when it went back to the version before, and wants to be started again.
const START_AGAIN: i32 = 75;

/// Counts the requests to start the daemon. Only the newest goes on: a restart ends the daemon that
/// an earlier one waits for.
static START_REQUESTS: AtomicU64 = AtomicU64::new(0);

/// Waits until the local daemon can be reached, and starts it when nothing has its data folder. A
/// start takes as long as the database needs, so this waits for as long as the process lives.
pub(crate) fn ensure_local_daemon_and_notify(
    app: &tauri::AppHandle,
    data_dir: &Path,
) -> DaemonRestartResult {
    let request = START_REQUESTS.fetch_add(1, Ordering::SeqCst) + 1;
    let mut notice = WaitingNotice::new(app);
    let mut started: Option<StartedDaemon> = None;
    loop {
        if START_REQUESTS.load(Ordering::SeqCst) != request {
            let diag = collect_daemon_boot_diagnostics_in(data_dir, None);
            return DaemonRestartResult {
                ok: diag.daemon_alive,
                message: "The local daemon is being started again".to_string(),
                url: None,
                ws_url: None,
                log_path: diag.log_path,
                last_error: None,
                tail_lines: diag.tail_lines,
                daemon_alive: diag.daemon_alive,
            };
        }
        // Looked at before the daemon is, so that one that has just become ready is not missed.
        let end = started.as_ref().and_then(|s| s.end.get().copied());
        if let Some(disc) = resolve_daemon_discovery(data_dir)
            .ok()
            .filter(is_daemon_reachable)
        {
            let message = match started {
                Some(s) => s.message,
                None => format!("Local daemon is running at {}", disc.url),
            };
            return report_ready(app, data_dir, disc, message);
        }
        if let Some(holder) = home_holder(data_dir) {
            notice.tell(holder.describe());
            if end.is_some() {
                // Another program was faster. When it ends, there is one to start again.
                started = None;
            }
        } else {
            match (&started, end) {
                (Some(s), None) => notice.tell(
                    HomeHolder {
                        pid: s.pid,
                        service: Some("starting".to_string()),
                        why: None,
                    }
                    .describe(),
                ),
                (Some(s), Some(code)) if code != Some(START_AGAIN) => {
                    // What it says last is why it has ended, when it knows that itself.
                    let last = read_daemon_boot_log_tail(data_dir, 1);
                    let why = last
                        .first()
                        .and_then(|line| line.strip_prefix("[goodvibes-daemon] "));
                    let err = why.map(str::to_string).unwrap_or_else(|| {
                        format!(
                            "The local daemon ended before it could be reached ({}). Its log: {}",
                            s.message,
                            daemon_boot_log_path(data_dir).display()
                        )
                    });
                    append_daemon_boot_log_line(data_dir, &format!("Boot error: {err}"));
                    return report_boot_error(app, data_dir, err);
                }
                _ => match start_local_daemon_blocking_in(data_dir) {
                    Ok(s) => started = Some(s),
                    Err(err) => return report_boot_error(app, data_dir, err),
                },
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// The caller has verified that `pid` is a live process of this user, and not this one.
#[cfg(unix)]
pub(crate) fn send_signal(pid: u32, signal: libc::c_int) -> bool {
    let Some(raw_pid) = i32::try_from(pid).ok().filter(|raw_pid| *raw_pid > 0) else {
        return false;
    };
    // SAFETY: `kill` has no memory safety preconditions.
    unsafe { libc::kill(raw_pid, signal) == 0 }
}

#[cfg(unix)]
fn ask_to_end(pid: u32) -> bool {
    send_signal(pid, libc::SIGTERM)
}

#[cfg(not(unix))]
fn ask_to_end(_pid: u32) -> bool {
    false
}

/// Ends the local daemon, also one that is only starting, and waits for as long as it needs to store
/// everything and to end the programs it runs. `on_wait` hears about it all the while.
pub fn terminate_live_local_daemon_in(
    data_dir: &Path,
    on_wait: &mut dyn FnMut(String),
) -> Result<Option<u32>, String> {
    let known = home_holder(data_dir)
        .filter(|holder| holder.service.is_some())
        .map(|holder| holder.pid)
        .or_else(|| resolve_daemon_discovery(data_dir).ok().map(|disc| disc.pid));
    let Some(pid) = known.filter(|pid| *pid != std::process::id() && is_daemon_pid_alive(*pid))
    else {
        return Ok(None);
    };
    append_daemon_boot_log_line(
        data_dir,
        &format!("Stopping existing local daemon pid {pid} before restart"),
    );

    if !ask_to_end(pid) && is_daemon_pid_alive(pid) {
        return Err(format!("The local daemon (process {pid}) could not be asked to end"));
    }
    let ending = HomeHolder {
        pid,
        service: Some("ending".to_string()),
        why: None,
    };
    while is_daemon_pid_alive(pid) {
        on_wait(ending.describe());
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(Some(pid))
}

pub(crate) fn restart_local_daemon_and_notify(
    app: &tauri::AppHandle,
    data_dir: &Path,
) -> DaemonRestartResult {
    START_REQUESTS.fetch_add(1, Ordering::SeqCst);
    let mut notice = WaitingNotice::new(app);
    if let Err(err) = terminate_live_local_daemon_in(data_dir, &mut |why| notice.tell(why)) {
        append_daemon_boot_log_line(data_dir, &format!("Restart stop error: {err}"));
        return DaemonRestartResult {
            daemon_alive: true,
            ..report_boot_error(app, data_dir, err)
        };
    }
    ensure_local_daemon_and_notify(app, data_dir)
}
