//! The dictations on disk: what was recorded, and the text once there is one. They stay until the text is in a message or
//! the person throws them away, so nothing is lost with a window, a failed try or the app. They lie with the user's own
//! data, because a temporary folder can be in memory.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::discovery::resolve_v4_home;

/// The start of a WAV file, before any sound.
pub(crate) const WAV_HEADER_BYTES: u64 = 44;
/// 16,000 samples of two bytes in a second.
const WAV_BYTES_PER_MS: u64 = 32;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeptDictation {
    pub id: String,
    pub started_at: u64,
    pub duration_ms: u64,
    pub state: &'static str,
    /// From 0 to 1.
    pub written: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// What happens to a dictation right now, and what became of the last try to write it down.
#[derive(Default)]
struct Work {
    is_recording: bool,
    is_writing: bool,
    is_asked_to_stop: bool,
    problem: Option<String>,
}

static WORK: Mutex<BTreeMap<String, Work>> = Mutex::new(BTreeMap::new());

fn work() -> MutexGuard<'static, BTreeMap<String, Work>> {
    WORK.lock().unwrap_or_else(PoisonError::into_inner)
}

fn folder() -> PathBuf {
    resolve_v4_home().join("dictation")
}

pub(crate) fn ms_since_1970(at: SystemTime) -> u64 {
    at.duration_since(UNIX_EPOCH)
        .map_or(0, |since| u64::try_from(since.as_millis()).unwrap_or(0))
}

pub(crate) struct Kept {
    pub(crate) id: String,
    folder: PathBuf,
}

impl Kept {
    /// A new one that is being recorded.
    pub(crate) fn begin() -> Result<Self, String> {
        let folder = folder();
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        builder.mode(0o700);
        builder
            .create(&folder)
            .map_err(|e| format!("The folder {} could not be made: {e}", folder.display()))?;
        #[cfg(unix)]
        let _ = fs::set_permissions(&folder, fs::Permissions::from_mode(0o700));
        let mut all = work();
        let mut at = ms_since_1970(SystemTime::now());
        while all.contains_key(&at.to_string()) {
            at += 1;
        }
        let id = at.to_string();
        all.insert(
            id.clone(),
            Work {
                is_recording: true,
                ..Work::default()
            },
        );
        Ok(Self { id, folder })
    }

    /// One the page names.
    pub(crate) fn find(id: &str) -> Result<Self, String> {
        let kept = Self {
            id: id.to_string(),
            folder: folder(),
        };
        let is_name = !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit());
        if is_name && (kept.wav().is_file() || kept.text_path().is_file()) {
            Ok(kept)
        } else {
            Err("This dictation is not here any more".to_string())
        }
    }

    pub(crate) fn wav(&self) -> PathBuf {
        self.folder.join(format!("{}.wav", self.id))
    }

    fn text_path(&self) -> PathBuf {
        self.folder.join(format!("{}.txt", self.id))
    }

    pub(crate) fn text(&self) -> Option<String> {
        fs::read_to_string(self.text_path()).ok()
    }

    fn unfinished_text_path(&self) -> PathBuf {
        self.folder.join(format!("{}.txt.tmp", self.id))
    }

    /// The text stays with the recording until it is in a message. Half of one, as on a full disk, would be taken for all that
    /// was said, and an empty one for a recording that can go.
    pub(crate) fn keep_text(&self, text: &str) {
        let unfinished = self.unfinished_text_path();
        let kept = File::create(&unfinished)
            .and_then(|mut file| file.write_all(text.as_bytes()).and_then(|()| file.sync_all()))
            .and_then(|()| fs::rename(&unfinished, self.text_path()));
        if kept.is_err() {
            let _ = fs::remove_file(&unfinished);
        }
    }

    pub(crate) fn recording_ended(&self) {
        if let Some(work) = work().get_mut(&self.id) {
            work.is_recording = false;
        }
    }

    /// False when it is being written down already.
    pub(crate) fn begin_writing(&self) -> bool {
        let mut all = work();
        let work = all.entry(self.id.clone()).or_default();
        if work.is_writing {
            return false;
        }
        *work = Work {
            is_writing: true,
            ..Work::default()
        };
        true
    }

    pub(crate) fn writing_ended(&self, problem: Option<&str>) {
        if let Some(work) = work().get_mut(&self.id) {
            work.is_writing = false;
            work.problem = problem.map(str::to_string);
        }
    }

    pub(crate) fn stop_writing(&self) {
        if let Some(work) = work().get_mut(&self.id) {
            work.is_asked_to_stop = true;
        }
    }

    /// Also when it was thrown away in between.
    pub(crate) fn is_asked_to_stop(&self) -> bool {
        work().get(&self.id).is_none_or(|work| work.is_asked_to_stop)
    }

    pub(crate) fn discard(&self) {
        work().remove(&self.id);
        for file in [self.wav(), self.text_path(), self.unfinished_text_path()] {
            let _ = fs::remove_file(file);
        }
    }

    fn describe(&self, work: Option<&Work>) -> KeptDictation {
        let started_at = self.id.parse().unwrap_or(0);
        let has_text = self.text_path().is_file();
        let duration_ms = match fs::metadata(self.wav()) {
            Ok(sound) => sound.len().saturating_sub(WAV_HEADER_BYTES) / WAV_BYTES_PER_MS,
            // The Mac's own recogniser leaves only the text
            Err(_) => fs::metadata(self.text_path())
                .and_then(|text| text.modified())
                .map_or(0, |ended| ms_since_1970(ended).saturating_sub(started_at)),
        };
        KeptDictation {
            id: self.id.clone(),
            started_at,
            duration_ms,
            state: match work {
                Some(work) if work.is_recording => "recording",
                Some(work) if work.is_writing => "writing",
                _ => "kept",
            },
            written: if has_text { 1.0 } else { 0.0 },
            problem: work.and_then(|work| work.problem.clone()),
        }
    }
}

pub(crate) fn kept_dictations_blocking() -> Vec<KeptDictation> {
    let Ok(files) = fs::read_dir(folder()) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = files
        .flatten()
        .filter_map(|file| Some(file.path().file_stem()?.to_str()?.to_string()))
        .collect();
    ids.sort();
    ids.dedup();
    let all = work();
    ids.iter()
        .filter_map(|id| Kept::find(id).ok())
        .map(|kept| kept.describe(all.get(&kept.id)))
        .collect()
}

/// A recorder that was cut off has not written down how much sound there is, and programs believe what stands there.
pub(crate) fn mend_wav(path: &Path) -> io::Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).open(path)?;
    let len = file.metadata()?.len();
    let four_bytes = |size: u64| u32::try_from(size).unwrap_or(u32::MAX).to_le_bytes();
    let mut at = 12;
    while at + 8 <= len {
        let mut head = [0; 8];
        file.seek(SeekFrom::Start(at))?;
        file.read_exact(&mut head)?;
        let [a, b, c, d, size @ ..] = head;
        let size = u64::from(u32::from_le_bytes(size));
        let sound = len - at - 8;
        if [a, b, c, d] == *b"data" {
            if size == 0 || size > sound {
                file.seek(SeekFrom::Start(at + 4))?;
                file.write_all(&four_bytes(sound))?;
                file.seek(SeekFrom::Start(4))?;
                file.write_all(&four_bytes(len - 8))?;
            }
            return Ok(());
        }
        at += 8 + size + size % 2;
    }
    Ok(())
}
