//! Files that a page saves: into the Downloads folder, under a name that is still free there. A page hands a file over in
//! pieces, and it stands in the folder once it is whole.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

/// What a file system takes as one name, with some room for a number.
const MAX_NAME_BYTES: usize = 240;
/// A longer ending is part of the name.
const MAX_ENDING_BYTES: usize = 40;

/// A file of which pieces are still to come. What there is of it goes with it.
struct Arriving {
    window: String,
    file: File,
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

fn begin(folder: &Path, window: &str) -> std::io::Result<u64> {
    fs::create_dir_all(folder)?;
    let mut all = arriving();
    let all = all.get_or_insert_default();
    all.last_id += 1;
    let id = all.last_id;
    let path = folder.join(format!(".goodvibes-{}-{id}.part", std::process::id()));
    let file = OpenOptions::new().write(true).create_new(true).open(&path)?;
    all.files.insert(
        id,
        Arriving {
            window: window.to_string(),
            file,
            path,
        },
    );
    Ok(id)
}

fn finish(arrived: &Arriving, folder: &Path, name: &str) -> std::io::Result<PathBuf> {
    arrived.file.sync_all()?;
    mark_as_from_outside(&arrived.path)?;
    let path = take_name(folder, name)?;
    fs::rename(&arrived.path, &path).inspect_err(|_| {
        let _ = fs::remove_file(&path);
    })?;
    Ok(path)
}

/// Takes the next piece of a file, or the first one when `file` is not given.
pub(crate) fn save_piece(
    folder: &Path,
    window: &str,
    file: Option<u64>,
    name: &str,
    piece: &str,
    is_last: bool,
) -> Result<SavedPiece, String> {
    let bytes = STANDARD
        .decode(piece)
        .map_err(|err| format!("The file could not be read: {err}"))?;
    let failed = |err: std::io::Error| format!("The file could not be saved in {}: {err}", folder.display());
    let id = match file {
        Some(id) => id,
        None => begin(folder, window).map_err(failed)?,
    };
    // Out of the list while it is written, so that a failure leaves nothing of it behind
    let mut file = arriving()
        .as_mut()
        .filter(|all| all.files.get(&id).is_some_and(|file| file.window == window))
        .and_then(|all| all.files.remove(&id))
        .ok_or("The file could not be saved, because its first part is gone")?;
    file.file.write_all(&bytes).map_err(failed)?;
    if is_last {
        let path = finish(&file, folder, name).map_err(failed)?;
        return Ok(SavedPiece {
            file: id,
            path: Some(path.display().to_string()),
        });
    }
    arriving().get_or_insert_default().files.insert(id, file);
    Ok(SavedPiece {
        file: id,
        path: None,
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
        let save = |name: &str, pieces: &[&[u8]]| {
            let mut file = None;
            let mut path = None;
            for (index, piece) in pieces.iter().enumerate() {
                let is_last = index + 1 == pieces.len();
                let saved = save_piece(&folder, "main", file, name, &STANDARD.encode(piece), is_last).unwrap();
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

        let begun = save_piece(&folder, "main", None, "half", "", false).unwrap();
        assert!(save_piece(&folder, "other", Some(begun.file), "half", "", true).is_err());
        save_piece(&folder, "main", None, "half", "", false).unwrap();
        forget_files_of("main");
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 3);
        fs::remove_dir_all(&folder).unwrap();
    }
}
