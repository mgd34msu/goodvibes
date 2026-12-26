//! Dictation: one recording at a time, which ends by itself or when the microphone is clicked a second time.
//! Whatever was said until then becomes text.

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::discovery::resolve_v4_home;
use crate::media::{
    clamp_speech_timeout_secs, command_exists_in_path, resolve_whisper_model_candidates,
    select_speech_backend, spoken_language, whisper_language, DesktopSpeechResult, PrivateTempDir,
    SpeechBackendPlan,
};
use crate::sanitize_notification_text;

/// `hear` ends when it has understood nothing new for so many seconds.
const SILENCE_SECS: &str = "5";
/// After a pause this long, `hear` may begin again with only what was said since.
const PAUSE: Duration = Duration::from_secs(1);
/// `hear` writes down the last words a moment after they were said.
const TIME_FOR_LAST_WORDS: Duration = Duration::from_secs(1);
/// A recorder that was asked to end gets this long to finish its file.
const TIME_TO_FINISH: Duration = Duration::from_secs(3);
/// The start of a WAV file, before any sound.
const WAV_HEADER_BYTES: u64 = 44;
const MAX_TEXT_CHARS: usize = 4000;

/// Each click that begins a recording takes the next turn.
struct Recordings {
    last_turn: u64,
    /// The turns up to this one are over.
    ended: u64,
    is_running: bool,
    /// The window of the last turn.
    window: String,
}

static RECORDINGS: Mutex<Recordings> = Mutex::new(Recordings {
    last_turn: 0,
    ended: 0,
    is_running: false,
    window: String::new(),
});
static RECORDING_ENDED: Condvar = Condvar::new();

fn recordings() -> MutexGuard<'static, Recordings> {
    RECORDINGS.lock().unwrap_or_else(PoisonError::into_inner)
}

fn until_none_runs(mut all: MutexGuard<'static, Recordings>) -> MutexGuard<'static, Recordings> {
    while all.is_running {
        all = RECORDING_ENDED
            .wait(all)
            .unwrap_or_else(PoisonError::into_inner);
    }
    all
}

pub(crate) struct Turn(u64);

impl Turn {
    /// Ends every earlier recording.
    pub(crate) fn next(window: &str) -> Self {
        let mut all = recordings();
        all.ended = all.last_turn;
        all.last_turn += 1;
        all.window = window.to_string();
        Self(all.last_turn)
    }

    fn is_over(&self, all: &Recordings) -> bool {
        all.ended >= self.0
    }

    /// Waits until the earlier recording has let go of the microphone. Nothing when the turn is over by then.
    fn microphone(self) -> Option<Microphone> {
        let mut all = until_none_runs(recordings());
        if self.is_over(&all) {
            return None;
        }
        all.is_running = true;
        Some(Microphone(self))
    }
}

/// Nothing else records while this is held.
pub(crate) struct Microphone(Turn);

impl Microphone {
    fn is_asked_to_end(&self) -> bool {
        self.0.is_over(&recordings())
    }
}

impl Drop for Microphone {
    fn drop(&mut self) {
        recordings().is_running = false;
        RECORDING_ENDED.notify_all();
    }
}

/// Ends the recording a window began. What was said becomes the result of the call that began it.
pub(crate) fn end_recording(window: &str) {
    let mut all = recordings();
    if all.window == window {
        all.ended = all.last_turn;
    }
}

/// Lets go of the microphone before the app is gone.
pub(crate) fn end_last_recording() {
    let mut all = recordings();
    all.ended = all.last_turn;
    drop(until_none_runs(all));
}

/// Reads on another thread, so a command never waits for somebody to take its output.
fn read_along<R, T, F>(stream: Option<R>, read: F) -> JoinHandle<T>
where
    R: Read + Send + 'static,
    T: Default + Send + 'static,
    F: FnOnce(R) -> T + Send + 'static,
{
    thread::spawn(move || stream.map(read).unwrap_or_default())
}

fn all_text<R: Read>(mut stream: R) -> String {
    let mut bytes = Vec::new();
    let _ = stream.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

fn start(cmd: &mut Command) -> Result<Child, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning command: {e}"))
}

/// Asks a recorder to end the way Ctrl+C does, so that it finishes its file.
fn interrupt(child: &mut Child) {
    #[cfg(unix)]
    crate::daemon::send_signal(child.id(), libc::SIGINT);
    #[cfg(not(unix))]
    let _ = child.kill();
}

/// Waits for the end of a recording command. It brings the end about after `limit`, or `last_words` after it was asked to.
/// Gives back how the command ended, or nothing when it did not end by itself.
fn wait_for_end(
    child: &mut Child,
    limit: Duration,
    last_words: Duration,
    microphone: &Microphone,
) -> Result<Option<ExitStatus>, String> {
    let mut end = Instant::now() + limit;
    let mut is_asked = false;
    let mut interrupted: Option<Instant> = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(interrupted.is_none().then_some(status)),
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed polling command status: {e}"));
            }
        }
        if !is_asked && microphone.is_asked_to_end() {
            is_asked = true;
            end = end.min(Instant::now() + last_words);
        }
        match interrupted {
            None if Instant::now() >= end => {
                interrupt(child);
                interrupted = Some(Instant::now());
            }
            Some(at) if at.elapsed() >= TIME_TO_FINISH => {
                let _ = child.kill();
            }
            _ => {}
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// What `hear` has understood. It writes a line with all of it whenever it understands more.
#[derive(Default)]
struct Heard {
    before: Vec<String>,
    latest: String,
    at: Option<Instant>,
}

impl Heard {
    fn add(&mut self, line: &str, now: Instant) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        let paused = self.at.is_some_and(|at| now.duration_since(at) >= PAUSE);
        if paused && !goes_on(&self.latest, line) {
            self.before.push(std::mem::take(&mut self.latest));
        }
        self.latest = line.to_string();
        self.at = Some(now);
    }

    fn text(mut self) -> String {
        self.before.push(self.latest);
        self.before.join(" ").trim().to_string()
    }
}

/// Whether a line is an earlier one with more in it, or read better.
fn goes_on(earlier: &str, line: &str) -> bool {
    let letters = |text: &str| -> Vec<char> {
        text.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect()
    };
    let (earlier, line) = (letters(earlier), letters(line));
    let start = earlier
        .iter()
        .zip(&line)
        .take_while(|(a, b)| a == b)
        .count();
    let end = earlier
        .iter()
        .rev()
        .zip(line.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    (start + end) * 2 >= earlier.len()
}

fn heard(backend: &str, text: &str) -> DesktopSpeechResult {
    let text = sanitize_notification_text(text, MAX_TEXT_CHARS);
    DesktopSpeechResult {
        available: true,
        text: (!text.is_empty()).then_some(text),
        backend: backend.to_string(),
        reason: None,
    }
}

/// Nothing was recorded, so another way to record can take over.
fn unavailable(backend: &str, reason: String) -> DesktopSpeechResult {
    DesktopSpeechResult {
        available: false,
        text: None,
        backend: backend.to_string(),
        reason: Some(reason),
    }
}

/// Something was recorded and did not become text.
fn failed(backend: &str, reason: String) -> DesktopSpeechResult {
    DesktopSpeechResult {
        available: true,
        ..unavailable(backend, reason)
    }
}

pub(crate) fn dictate_with_hear(
    program: &Path,
    language: &str,
    limit: Duration,
    microphone: &Microphone,
) -> DesktopSpeechResult {
    const BACKEND: &str = "macos-hear";
    let mut child = match start(
        Command::new(program).args(["-p", "-d", "-t", SILENCE_SECS, "-l", language]),
    ) {
        Ok(child) => child,
        Err(reason) => return unavailable(BACKEND, reason),
    };
    let lines = read_along(child.stdout.take(), |stdout| {
        let mut heard = Heard::default();
        for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            heard.add(&String::from_utf8_lossy(&line), Instant::now());
        }
        heard.text()
    });
    let complaint = read_along(child.stderr.take(), all_text);
    let ended = wait_for_end(&mut child, limit, TIME_FOR_LAST_WORDS, microphone);
    let text = lines.join().unwrap_or_default();
    let complaint = complaint.join().unwrap_or_default();
    match ended {
        Ok(Some(status)) if text.is_empty() && !status.success() => unavailable(
            BACKEND,
            format!(
                "macOS speech helper exited with status {status}: {}",
                sanitize_notification_text(&complaint, 200)
            ),
        ),
        Err(reason) if text.is_empty() => unavailable(BACKEND, reason),
        _ => heard(BACKEND, &text),
    }
}

fn record_command(recorder: &str, wav: &Path, secs: u32) -> Command {
    let secs = secs.to_string();
    let mut cmd = Command::new(recorder);
    match recorder {
        "arecord" => {
            cmd.args(["-q", "-d", &secs, "-f", "S16_LE", "-r", "16000", "-c", "1"])
                .arg(wav);
        }
        "rec" => {
            cmd.args(["-q", "-r", "16000", "-c", "1", "-b", "16"])
                .arg(wav)
                .args(["trim", "0", &secs]);
        }
        _ => {
            let (format, device) = if std::env::consts::OS == "macos" {
                ("avfoundation", ":0")
            } else {
                ("pulse", "default")
            };
            cmd.args(["-y", "-nostats", "-loglevel", "error"])
                .args(["-f", format, "-i", device])
                .args(["-ar", "16000", "-ac", "1", "-t", &secs])
                .arg(wav);
        }
    }
    cmd
}

/// Records into a file until the recording is ended.
fn record(recorder: &str, wav: &Path, secs: u32, microphone: &Microphone) -> Result<(), String> {
    let mut child = start(&mut record_command(recorder, wav, secs))?;
    let _said = read_along(child.stdout.take(), all_text);
    let complaint = read_along(child.stderr.take(), all_text);
    // The recorder keeps to the time itself; this is for one that does not
    let limit = Duration::from_secs(u64::from(secs)) + TIME_TO_FINISH;
    wait_for_end(&mut child, limit, Duration::ZERO, microphone)?;
    let recorded = fs::metadata(wav).map(|file| file.len()).unwrap_or(0);
    if recorded > WAV_HEADER_BYTES {
        return Ok(());
    }
    let complaint = sanitize_notification_text(&complaint.join().unwrap_or_default(), 200);
    Err(format!("Audio recording failed: {complaint}"))
}

fn transcribe(whisper: &str, model: &Path, wav: &Path, language: &str) -> DesktopSpeechResult {
    let output = Command::new(whisper)
        .arg("-m")
        .arg(model)
        .arg("-f")
        .arg(wav)
        .args(["--no-timestamps", "-nt", "-l", whisper_language(language)])
        .stdin(Stdio::null())
        .output();
    match output {
        Ok(out) if out.status.success() => heard(whisper, &String::from_utf8_lossy(&out.stdout)),
        Ok(out) => failed(
            whisper,
            format!(
                "Whisper transcription failed: {}",
                sanitize_notification_text(&String::from_utf8_lossy(&out.stderr), 200)
            ),
        ),
        Err(e) => failed(whisper, format!("Whisper transcription failed: {e}")),
    }
}

pub(crate) fn transcribe_desktop_speech_blocking(
    turn: Turn,
    timeout_secs: Option<u32>,
    language: Option<&str>,
) -> DesktopSpeechResult {
    let secs = clamp_speech_timeout_secs(timeout_secs);
    let language = spoken_language(language);
    let data_dir = resolve_v4_home();
    let explicit_model = std::env::var("GOODVIBES_WHISPER_MODEL").ok();
    let plan = select_speech_backend(std::env::consts::OS, command_exists_in_path, || {
        resolve_whisper_model_candidates(&data_dir, explicit_model.as_deref(), language)
            .into_iter()
            .find(|p| fs::metadata(p).map(|m| m.is_file()).unwrap_or(false))
    });
    match plan {
        Err(reason) => unavailable("none", reason),
        Ok(SpeechBackendPlan::MacOsHear) => match turn.microphone() {
            Some(microphone) => dictate_with_hear(
                Path::new("hear"),
                language,
                Duration::from_secs(u64::from(secs)),
                &microphone,
            ),
            None => heard("macos-hear", ""),
        },
        Ok(SpeechBackendPlan::WhisperCli {
            whisper_bin,
            recorder_bin,
            model_path,
        }) => {
            let temp_dir = match PrivateTempDir::create("speech") {
                Ok(dir) => dir,
                Err(reason) => return unavailable(&whisper_bin, reason),
            };
            let wav = temp_dir.path().join("dictation.wav");
            let recorded = match turn.microphone() {
                Some(microphone) => record(&recorder_bin, &wav, secs, &microphone),
                None => return heard(&whisper_bin, ""),
            };
            // The next recording can begin while this one becomes text
            match recorded {
                Ok(()) => transcribe(&whisper_bin, &model_path, &wav, language),
                Err(reason) => unavailable(&whisper_bin, reason),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_said_before_a_pause_stays() {
        let begun = Instant::now();
        let mut heard = Heard::default();
        for (ms, line) in [
            (0, "Open"),
            (300, "Open the pull"),
            (600, "Open the pull request"),
            (2600, "Open the pull requests."),
            (5000, "And"),
            (5300, "And close the old one"),
        ] {
            heard.add(line, begun + Duration::from_millis(ms));
        }
        assert_eq!(heard.text(), "Open the pull requests. And close the old one");
    }
}
