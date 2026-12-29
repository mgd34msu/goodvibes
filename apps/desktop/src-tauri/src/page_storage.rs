//! What the pages keep in the browser of the app, such as messages that aren't sent yet. A process of its own holds that. It
//! goes on for a moment after the app has ended and still writes the last of it. A page that is loaded in that moment finds
//! nothing of what is kept, and nothing that is typed in it is kept either. So a start waits until that process is done.
use std::fs::{read_dir, File};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const APP: &str = "dev.goodvibes.desktop";
/// What SQLite locks of a file for whoever has it open.
const SHARED_FIRST: libc::off_t = 0x4000_0002;
const SHARED_SIZE: libc::off_t = 510;
const NOT_LOCKED: libc::c_short = libc::F_UNLCK as _;

fn folder() -> Option<PathBuf> {
    let named = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|folder| folder.is_absolute());
    if cfg!(target_os = "macos") {
        return Some(named("HOME")?.join("Library/WebKit").join(APP).join("WebsiteData"));
    }
    let data = named("XDG_DATA_HOME").or_else(|| Some(named("HOME")?.join(".local/share")))?;
    Some(data.join(APP).join("localstorage"))
}

fn files_in(folder: &Path, depth: u8, files: &mut Vec<PathBuf>) {
    for entry in read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            if depth > 0 {
                files_in(&path, depth - 1, files);
            }
        } else if path.extension().is_some_and(|end| end == "localstorage")
            || path.file_name().is_some_and(|name| name == "localstorage.sqlite3")
        {
            files.push(path);
        }
    }
}

fn is_open_elsewhere(file: &Path) -> bool {
    let Ok(file) = File::open(file) else {
        return false;
    };
    // SAFETY: this struct has only numbers in it, for which zero is a value.
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = libc::F_WRLCK as _;
    lock.l_whence = libc::SEEK_SET as _;
    lock.l_start = SHARED_FIRST;
    lock.l_len = SHARED_SIZE;
    // SAFETY: the file is open, and `lock` is there until the call has ended. Nothing is locked by it, only asked.
    let is_told = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETLK, &mut lock) } == 0;
    is_told && lock.l_type != NOT_LOCKED
}

/// To be called before there is a window. After `limit` the app starts all the same.
pub(crate) fn wait_until_free(limit: Duration) {
    let mut files = Vec::new();
    if let Some(folder) = folder() {
        files_in(&folder, 5, &mut files);
    }
    let end = Instant::now() + limit;
    while files.iter().any(|file| is_open_elsewhere(file)) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(10));
    }
}
