use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

use crate::appimage_env;

const FORBIDDEN_SYSTEM_ROOTS: &[&str] = &[
    "/",
    "/etc",
    "/proc",
    "/sys",
    "/dev",
    "/boot",
    "/root",
    "/sbin",
    "/usr",
    "/var",
    "/System",
    "/Library",
    "/private/etc",
    "/private/var",
];

const BLOCKED_LAUNCHER_EXTENSIONS: &[&str] = &[
    "desktop",
    "command",
    "action",
    "workflow",
    "app",
    "scpt",
];

fn has_control_or_nul(raw: &str) -> bool {
    raw.is_empty() || raw.contains('\0') || raw.chars().any(|c| c.is_control())
}

fn is_forbidden_workspace_root(canon_root: &Path) -> bool {
    FORBIDDEN_SYSTEM_ROOTS
        .iter()
        .any(|sys| canon_root == Path::new(sys))
        || canon_root.starts_with(Path::new("/etc"))
        || canon_root.starts_with(Path::new("/proc"))
        || canon_root.starts_with(Path::new("/sys"))
        || canon_root.starts_with(Path::new("/dev"))
        || canon_root.starts_with(Path::new("/private/etc"))
}

fn is_forbidden_target_system_path(canon_path: &Path) -> bool {
    canon_path == Path::new("/")
        || canon_path.starts_with(Path::new("/etc"))
        || canon_path.starts_with(Path::new("/proc"))
        || canon_path.starts_with(Path::new("/sys"))
        || canon_path.starts_with(Path::new("/dev"))
        || canon_path.starts_with(Path::new("/private/etc"))
}

/// Canonicalize both `workspace_root` and `path`, strictly enforcing that:
/// - Neither is empty or contains NUL/control chars
/// - `workspace_root` is an existing directory and not a sensitive system root
/// - `path` (resolved relative to `workspace_root` if relative) canonicalizes strictly inside `workspace_root`
///   (defeating `..` traversal AND symlink escapes!)
pub fn resolve_contained_workspace_path(
    path: &str,
    workspace_root: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let trimmed_root = workspace_root.trim();
    let trimmed_path = path.trim();
    if has_control_or_nul(trimmed_root) {
        return Err("The chat has no project folder with a valid path.".to_string());
    }
    if has_control_or_nul(trimmed_path) {
        return Err("This is not the path of a file.".to_string());
    }

    let canon_root = fs::canonicalize(trimmed_root)
        .map_err(|e| format!("The project folder {trimmed_root} can't be opened: {e}"))?;
    if !canon_root.is_dir() {
        return Err(format!("The project folder {trimmed_root} is not a folder."));
    }
    if is_forbidden_workspace_root(&canon_root) {
        return Err(format!(
            "The project folder {} belongs to the system, so GoodVibes opens nothing in it.",
            canon_root.display()
        ));
    }

    let raw_target = Path::new(trimmed_path);
    let joined = if raw_target.is_absolute() {
        raw_target.to_path_buf()
    } else {
        canon_root.join(raw_target)
    };

    let canon_target = fs::canonicalize(&joined)
        .map_err(|e| format!("{trimmed_path} can't be opened: {e}"))?;

    if !canon_target.starts_with(&canon_root) {
        return Err(format!(
            "{trimmed_path} is outside of the project folder {}, so GoodVibes doesn't open it.",
            canon_root.display()
        ));
    }
    if is_forbidden_target_system_path(&canon_target) {
        return Err(format!("{trimmed_path} belongs to the system, so GoodVibes doesn't open it."));
    }

    Ok((canon_root, canon_target))
}

/// Resolve the safe reveal target inside `workspace_root`.
/// On Linux returns the contained directory to open in the file manager; on macOS returns the contained path for `open -R`.
pub fn resolve_reveal_target(path: &str, workspace_root: &str) -> Result<PathBuf, String> {
    let (canon_root, canon_target) = resolve_contained_workspace_path(path, workspace_root)?;
    #[cfg(target_os = "macos")]
    {
        let _ = canon_root;
        Ok(canon_target)
    }
    #[cfg(not(target_os = "macos"))]
    {
        if canon_target.is_dir() {
            return Ok(canon_target);
        }
        // It is a file in the project folder, so its own folder is in there too
        Ok(canon_target.parent().unwrap_or(&canon_root).to_path_buf())
    }
}

/// Resolve a safe regular workspace file target for opening with the OS default application.
/// Enforces canonical containment inside `workspace_root`, requires a regular file, and blocks OS launcher bundles/files.
pub fn resolve_open_file_target(path: &str, workspace_root: &str) -> Result<PathBuf, String> {
    let (_canon_root, canon_target) = resolve_contained_workspace_path(path, workspace_root)?;
    let meta = fs::metadata(&canon_target)
        .map_err(|e| format!("{} can't be opened: {e}", canon_target.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file.", canon_target.display()));
    }
    if let Some(ext) = canon_target.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if BLOCKED_LAUNCHER_EXTENSIONS.contains(&lower.as_str()) {
            return Err(format!(
                "Opening a .{lower} file would start a program, so GoodVibes doesn't open it. Start it from its folder."
            ));
        }
    }
    Ok(canon_target)
}

/// Whoever opens nothing says so sooner.
const OPENS_WITHIN: Duration = Duration::from_secs(5);

/// Opens an address, a file or a folder in the program that the user has for it.
pub(crate) fn open_with_system(what: impl AsRef<OsStr>, option: Option<&str>) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let failed = |why: String| format!("This computer did not open it: {opener} {why}");
    let mut child = appimage_env::command(opener)
        .args(option)
        .arg(what)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| failed(format!("could not be started ({e})")))?;
    let begun = Instant::now();
    // It can stay for as long as the browser that it has started
    while begun.elapsed() < OPENS_WITHIN {
        match child.try_wait() {
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(failed(format!("ended with {status}"))),
            Err(e) => return Err(failed(e.to_string())),
        }
    }
    thread::spawn(move || child.wait());
    Ok(())
}

pub(crate) fn reveal_in_file_manager_blocking(
    path: &str,
    workspace_root: &str,
) -> Result<(), String> {
    let target = resolve_reveal_target(path, workspace_root)?;
    // On a Mac it is the file itself, which is chosen in the window of its folder
    open_with_system(target, cfg!(target_os = "macos").then_some("-R"))
}

pub(crate) fn open_workspace_file_blocking(
    path: &str,
    workspace_root: &str,
) -> Result<(), String> {
    open_with_system(resolve_open_file_target(path, workspace_root)?, None)
}
