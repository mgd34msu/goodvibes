use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

use crate::outside;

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
        return Err("Workspace root must be a non-empty valid path".to_string());
    }
    if has_control_or_nul(trimmed_path) {
        return Err("Target path must be a non-empty valid path".to_string());
    }

    let canon_root = fs::canonicalize(trimmed_root)
        .map_err(|e| format!("Could not resolve workspace root: {e}"))?;
    if !canon_root.is_dir() {
        return Err("Workspace root must be an existing directory".to_string());
    }
    if is_forbidden_workspace_root(&canon_root) {
        return Err(format!(
            "Refusing system directory as workspace root: {}",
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
        .map_err(|e| format!("Could not resolve target path inside workspace: {e}"))?;

    if !canon_target.starts_with(&canon_root) {
        return Err(format!(
            "Refusing path outside workspace root (traversal or symlink escape blocked): {}",
            trimmed_path
        ));
    }
    if is_forbidden_target_system_path(&canon_target) {
        return Err("Refusing sensitive system path".to_string());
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
        let parent = canon_target
            .parent()
            .ok_or_else(|| "Target file has no parent directory".to_string())?;
        if !parent.starts_with(&canon_root) {
            return Err("Refusing parent directory outside workspace root".to_string());
        }
        Ok(parent.to_path_buf())
    }
}

/// Resolve a safe regular workspace file target for opening with the OS default application.
/// Enforces canonical containment inside `workspace_root`, requires a regular file, and blocks OS launcher bundles/files.
pub fn resolve_open_file_target(path: &str, workspace_root: &str) -> Result<PathBuf, String> {
    let (_canon_root, canon_target) = resolve_contained_workspace_path(path, workspace_root)?;
    let meta = fs::metadata(&canon_target)
        .map_err(|e| format!("Could not inspect target file: {e}"))?;
    if !meta.is_file() {
        return Err("Target path must be a regular file inside the workspace".to_string());
    }
    if let Some(ext) = canon_target.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if BLOCKED_LAUNCHER_EXTENSIONS.contains(&lower.as_str()) {
            return Err(format!(
                "Refusing to launch desktop executable/launcher file (.{lower})"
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
    let mut child = outside::command(opener)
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
