//! Files that a page saves: into the Downloads folder, under a name that is still free there. A page hands a file over in
//! pieces, and it stands in the folder once it is whole.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::SystemTime;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

#[cfg(unix)]
use crate::discovery::posix_pid_exists;
use crate::discovery::resolve_v4_home;
use crate::hosts::ensure_safe_state_dir;
use crate::kept_dictations::ms_since_1970;

/// What a file system takes as one name, with some room for a number.
const MAX_NAME_BYTES: usize = 240;
/// A longer ending is part of the name.
const MAX_ENDING_BYTES: usize = 40;

/// A file of which pieces are still to come. What there is of it goes with it.
struct Arriving {
    window: String,
    file: Arc<File>,
    path: PathBuf,
}

impl Drop for Arriving {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Default)]
struct AllArriving {
    last_id: u64,
    files: HashMap<u64, Arriving>,
}

static ARRIVING: Mutex<Option<AllArriving>> = Mutex::new(None);

fn arriving() -> MutexGuard<'static, Option<AllArriving>> {
    ARRIVING.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) fn is_a_file_arriving() -> bool {
    arriving().as_ref().is_some_and(|all| !all.files.is_empty())
}

#[derive(Debug, serde::Serialize)]
pub struct SavedPiece {
    /// Goes with the next piece of the same file.
    pub file: u64,
    /// Where the file is, once it is whole.
    pub path: Option<String>,
}

/// A name of a mail or a page as one the file system takes.
fn file_name(name: &str, number: u32) -> String {
    let name = name.replace(['/', '\\', '\0'], "_");
    let name = if name.is_empty() { "file" } else { &name };
    let (stem, ending) = match name.rfind('.') {
        Some(dot) if dot > 0 && name.len() - dot < MAX_ENDING_BYTES => name.split_at(dot),
        _ => (name, ""),
    };
    let end = if number > 0 {
        format!(" ({number}){ending}")
    } else {
        ending.to_string()
    };
    let mut length = stem.len().min(MAX_NAME_BYTES - end.len());
    while !stem.is_char_boundary(length) {
        length -= 1;
    }
    format!("{}{end}", &stem[..length])
}

/// Takes the first name that is still free.
fn take_name(folder: &Path, name: &str) -> std::io::Result<PathBuf> {
    let mut number = 0;
    loop {
        let path = folder.join(file_name(name, number));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => return Ok(path),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => number += 1,
            Err(err) => return Err(err),
        }
    }
}

/// Marks a file as one that came from outside, as browsers and mail programs do: macOS then asks before it runs a program.
#[cfg(target_os = "macos")]
fn mark_as_from_outside(path: &Path) -> std::io::Result<()> {
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::os::unix::ffi::OsStrExt;

    extern "C" {
        fn setxattr(
            path: *const c_char,
            name: *const c_char,
            value: *const c_void,
            size: usize,
            position: u32,
            options: c_int,
        ) -> c_int;
    }
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |time| time.as_secs());
    let value = format!("0081;{seconds:08x};GoodVibes;");
    let path = CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: Both strings end with NUL, and `value` is as long as is said.
    let result = unsafe {
        setxattr(
            path.as_ptr(),
            c"com.apple.quarantine".as_ptr(),
            value.as_ptr().cast(),
            value.len(),
            0,
            0,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "macos"))]
fn mark_as_from_outside(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Where the app notes each file that is on its way, for its next start: when it is ended by force, that one deletes what
/// is there of them. To look for them in the Downloads folder instead, macOS would ask the person at the start.
pub(crate) fn note_of_files() -> PathBuf {
    resolve_v4_home().join("locks").join("desktop-saving")
}

fn add_to_note(note: &Path, path: &Path) -> std::io::Result<()> {
    if let Some(folder) = note.parent() {
        ensure_safe_state_dir(folder, "locks folder").map_err(std::io::Error::other)?;
    }
    let mut file = OpenOptions::new().append(true).create(true).open(note)?;
    file.write_all(format!("{}\0", path.display()).as_bytes())?;
    file.sync_data()
}

/// The files that an earlier run of the app has noted. To be read before a page can save one.
pub(crate) fn read_note(note: &Path) -> Vec<String> {
    let noted = fs::read(note).unwrap_or_default();
    String::from_utf8_lossy(&noted)
        .split_terminator('\0')
        .map(str::to_string)
        .collect()
}

/// The number of the app that saves a file under this name for the time being.
fn saved_by(path: &str) -> Option<u32> {
    let name = Path::new(path).file_name()?.to_str()?;
    let (app, _) = name
        .strip_prefix(".goodvibes-")?
        .strip_suffix(".part")?
        .split_once('-')?;
    app.parse().ok()
}

fn is_another_app(pid: u32) -> bool {
    #[cfg(unix)]
    let is_running = posix_pid_exists(pid);
    #[cfg(not(unix))]
    let is_running = false;
    is_running && pid != std::process::id()
}

/// Deletes what is left of files that were on their way when the app was ended.
pub(crate) fn clear_unfinished(noted: &[String], note: &Path) {
    if noted.is_empty() {
        return;
    }
    let is_cleared = |path: &&String| match saved_by(path) {
        Some(pid) if is_another_app(pid) => false,
        Some(_) => match fs::remove_file(path.as_str()) {
            Ok(()) => true,
            // Its disk can be away, then the next start tries again
            Err(err) => {
                err.kind() == ErrorKind::NotFound
                    && Path::new(path.as_str()).parent().is_some_and(Path::exists)
            }
        },
        None => true,
    };
    let cleared: Vec<&String> = noted.iter().filter(is_cleared).collect();
    let _all = arriving();
    let left: String = read_note(note)
        .iter()
        .filter(|path| !cleared.contains(path))
        .map(|path| format!("{path}\0"))
        .collect();
    let _ = if left.is_empty() {
        fs::remove_file(note)
    } else {
        fs::write(note, left)
    };
}

fn begin(folder: &Path, note: &Path, window: &str) -> std::io::Result<u64> {
    fs::create_dir_all(folder)?;
    let mut all = arriving();
    let all = all.get_or_insert_default();
    // No earlier app with the same number can have had it
    all.last_id = ms_since_1970(SystemTime::now()).max(all.last_id + 1);
    let id = all.last_id;
    let path = folder.join(format!(".goodvibes-{}-{id}.part", std::process::id()));
    // It is saved without the note as well
    let _ = add_to_note(note, &path);
    let file = OpenOptions::new().write(true).create_new(true).open(&path)?;
    all.files.insert(
        id,
        Arriving {
            window: window.to_string(),
            file: Arc::new(file),
            path,
        },
    );
    Ok(id)
}

fn finish(file: &File, arrived: &Path, folder: &Path, name: &str) -> std::io::Result<PathBuf> {
    file.sync_all()?;
    mark_as_from_outside(arrived)?;
    let path = take_name(folder, name)?;
    fs::rename(arrived, &path).inspect_err(|_| {
        let _ = fs::remove_file(&path);
    })?;
    Ok(path)
}

/// Takes the next piece of a file, or the first one when `file` is not given. Without a piece the page can't go on with it.
pub(crate) fn save_piece(
    folder: &Path,
    note: &Path,
    window: &str,
    file: Option<u64>,
    name: &str,
    piece: Option<&str>,
    is_last: bool,
) -> Result<SavedPiece, String> {
    let failed = |err: std::io::Error| format!("The file could not be saved in {}: {err}", folder.display());
    let id = match file {
        Some(id) => id,
        None => begin(folder, note, window).map_err(failed)?,
    };
    // It stays in the list meanwhile, from where it goes when its window is closed
    let (file, arrived) = arriving()
        .as_ref()
        .and_then(|all| all.files.get(&id))
        .filter(|file| file.window == window)
        .map(|file| (Arc::clone(&file.file), file.path.clone()))
        .ok_or("The file could not be saved, because its first part is gone")?;
    let saved = piece
        .ok_or_else(|| "The page could not read the rest of the file".to_string())
        .and_then(|piece| STANDARD.decode(piece).map_err(|err| format!("The file could not be read: {err}")))
        .and_then(|bytes| (&*file).write_all(&bytes).map_err(failed))
        .and_then(|()| if is_last { finish(&file, &arrived, folder, name).map(Some).map_err(failed) } else { Ok(None) });
    if is_last || saved.is_err() {
        if let Some(all) = arriving().as_mut() {
            all.files.remove(&id);
        }
    }
    Ok(SavedPiece {
        file: id,
        path: saved?.map(|path| path.display().to_string()),
    })
}

/// Nobody sends the rest of a window's files any more.
pub(crate) fn forget_files_of(window: &str) {
    if let Some(all) = arriving().as_mut() {
        all.files.retain(|_, file| file.window != window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_in_pieces_gets_a_free_name_and_an_unfinished_one_leaves_nothing() {
        let folder = std::env::temp_dir().join(format!("gv-saved-files-{}", std::process::id()));
        fs::create_dir(&folder).unwrap();
        let note = std::env::temp_dir().join(format!("gv-saved-files-locks-{}", std::process::id())).join("desktop-saving");
        let save = |name: &str, pieces: &[&[u8]]| {
            let mut file = None;
            let mut path = None;
            for (index, piece) in pieces.iter().enumerate() {
                let is_last = index + 1 == pieces.len();
                let saved = save_piece(&folder, &note, "main", file, name, Some(&STANDARD.encode(piece)), is_last).unwrap();
                file = Some(saved.file);
                path = saved.path;
            }
            PathBuf::from(path.unwrap())
        };
        let first = save("../a/report.pdf", &[b"one ", b"two ", b"three"]);
        assert_eq!(first, folder.join(".._a_report.pdf"));
        assert_eq!(fs::read(&first).unwrap(), b"one two three");
        assert_eq!(save("../a/report.pdf", &[b"other"]), folder.join(".._a_report (1).pdf"));
        assert_eq!(fs::read(&first).unwrap(), b"one two three");
        let long = save(&format!("{}.pdf", "ä".repeat(300)), &[b""]);
        assert!(long.file_name().unwrap().len() <= MAX_NAME_BYTES);
        assert!(long.to_str().unwrap().ends_with("ä.pdf"));

        let begun = save_piece(&folder, &note, "main", None, "half", Some(""), false).unwrap();
        assert!(save_piece(&folder, &note, "other", Some(begun.file), "half", Some(""), true).is_err());
        assert!(is_a_file_arriving());
        assert!(save_piece(&folder, &note, "main", Some(begun.file), "half", None, true).is_err());
        assert!(!is_a_file_arriving());
        save_piece(&folder, &note, "main", None, "half", Some(""), false).unwrap();
        forget_files_of("main");
        assert!(!is_a_file_arriving());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 3);

        // What an app leaves that is ended by force goes at the next start, and nothing else that stands in the note
        let left = folder.join(format!(".goodvibes-{}-7.part", i32::MAX));
        fs::write(&left, "ha").unwrap();
        add_to_note(&note, &left).unwrap();
        add_to_note(&note, &first).unwrap();
        clear_unfinished(&read_note(&note), &note);
        assert!(!left.exists() && first.exists() && !note.exists());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 3);
        fs::remove_dir_all(&folder).unwrap();
        fs::remove_dir_all(note.parent().unwrap()).unwrap();
    }
}
