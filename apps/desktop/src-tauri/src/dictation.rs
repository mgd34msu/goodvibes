//! Dictation: one recording at a time, which lasts until the microphone is clicked a second time or its window is gone.
//! Whatever was said until then becomes text.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::discovery::resolve_v4_home;
use crate::kept_dictations::{mend_wav, Kept, WAV_HEADER_BYTES};
use crate::media::{
    command_exists_in_path, resolve_whisper_model_candidates, select_speech_backend,
    spoken_language, whisper_language, DesktopSpeechResult, SpeechBackendPlan,
};
use crate::{outside, sanitize_notification_text};

/// `hear` ends when it has understood nothing new for so many seconds.
const SILENCE_SECS: &str = "5";
/// After a pause this long, `hear` may begin again with only what was said since.
const PAUSE: Duration = Duration::from_secs(1);
/// `hear` writes down the last words a moment after they were said.
const TIME_FOR_LAST_WORDS: Duration = Duration::from_secs(1);
/// A recorder that was asked to end gets this long to finish its file.
const TIME_TO_FINISH: Duration = Duration::from_secs(3);
/// A recorder writes many times a second. One that writes nothing for this long gets no sound.
const TIME_WITHOUT_SOUND: Duration = Duration::from_secs(15);

/// More than any recorder writes as the start of its file.
const BYTES_BEFORE_SOUND: u64 = 512;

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

pub(crate) struct Turn {
    number: u64,
    /// Called once, with the first sound: from then on everything that is said is recorded.
    on_sound: Box<dyn Fn() + Send>,
}

impl Turn {
    /// Ends every earlier recording.
    pub(crate) fn next(window: &str, on_sound: impl Fn() + Send + 'static) -> Self {
        let mut all = recordings();
        all.ended = all.last_turn;
        all.last_turn += 1;
        all.window = window.to_string();
        Self {
            number: all.last_turn,
            on_sound: Box::new(on_sound),
        }
    }

    fn is_over(&self, all: &Recordings) -> bool {
        all.ended >= self.number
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

    fn has_sound(&self) {
        (self.0.on_sound)();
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

pub(crate) fn is_recording() -> bool {
    recordings().is_running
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

/// How a recording command ended.
enum End {
    Asked,
    ByItself(ExitStatus),
    WithoutSound,
}

/// Waits for the end of a recording command. It brings the end about `last_words` after it was asked to, and when the
/// file it writes to doesn't grow any more.
fn wait_for_end(
    child: &mut Child,
    last_words: Duration,
    microphone: &Microphone,
    file: Option<&Path>,
) -> Result<End, String> {
    let mut end: Option<Instant> = None;
    let mut interrupted: Option<Instant> = None;
    let mut is_silent = false;
    let mut written = 0;
    let mut written_at = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) if is_silent => return Ok(End::WithoutSound),
            Ok(Some(_)) if end.is_some() => return Ok(End::Asked),
            Ok(Some(status)) => return Ok(End::ByItself(status)),
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed polling command status: {e}"));
            }
        }
        if end.is_none() && microphone.is_asked_to_end() {
            end = Some(Instant::now() + last_words);
        }
        if let (Some(file), None) = (file, end) {
            let size = fs::metadata(file).map_or(0, |file| file.len());
            if size != written {
                if (written..size).contains(&BYTES_BEFORE_SOUND) {
                    microphone.has_sound();
                }
                written = size;
                written_at = Instant::now();
            } else if written_at.elapsed() >= TIME_WITHOUT_SOUND {
                is_silent = true;
                end = Some(Instant::now());
            }
        }
        match interrupted {
            None if end.is_some_and(|end| Instant::now() >= end) => {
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
    let text = sanitize_notification_text(text, usize::MAX);
    DesktopSpeechResult {
        available: true,
        text: (!text.is_empty()).then_some(text),
        backend: backend.to_string(),
        reason: None,
        ended_because: None,
        kept: None,
    }
}

/// Nothing was recorded, so another way to record can take over.
fn unavailable(backend: &str, reason: String) -> DesktopSpeechResult {
    DesktopSpeechResult {
        available: false,
        reason: Some(reason),
        ..heard(backend, "")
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
    microphone: &Microphone,
) -> DesktopSpeechResult {
    const BACKEND: &str = "macos-hear";
    let mut child = match start(
        outside::command(program).args(["-p", "-d", "-t", SILENCE_SECS, "-l", language]),
    ) {
        Ok(child) => child,
        Err(reason) => return unavailable(BACKEND, reason),
    };
    // It doesn't tell when the first sound comes
    microphone.has_sound();
    let lines = read_along(child.stdout.take(), |stdout| {
        let mut heard = Heard::default();
        for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            heard.add(&String::from_utf8_lossy(&line), Instant::now());
        }
        heard.text()
    });
    let complaint = read_along(child.stderr.take(), all_text);
    let ended = wait_for_end(&mut child, TIME_FOR_LAST_WORDS, microphone, None);
    let text = lines.join().unwrap_or_default();
    let complaint = complaint.join().unwrap_or_default();
    match ended {
        Ok(End::ByItself(status)) if !status.success() => {
            let reason = format!(
                "macOS speech helper exited with status {status}: {}",
                sanitize_notification_text(&complaint, 200)
            );
            if text.is_empty() {
                return unavailable(BACKEND, reason);
            }
            DesktopSpeechResult {
                ended_because: Some(reason),
                ..heard(BACKEND, &text)
            }
        }
        Err(reason) if text.is_empty() => unavailable(BACKEND, reason),
        _ => heard(BACKEND, &text),
    }
}

/// It gives the sound to its output, so that it can't go on when the app is gone.
fn record_command(recorder: &str) -> Command {
    let mut cmd = outside::command(recorder);
    match recorder {
        "arecord" => {
            cmd.args(["-q", "-f", "S16_LE", "-r", "16000", "-c", "1"])
                .args(["-t", "wav", "-"]);
        }
        "rec" => {
            cmd.args(["-q", "-r", "16000", "-c", "1", "-b", "16"])
                .args(["-t", "wav", "-"]);
        }
        _ => {
            let (format, device) = if std::env::consts::OS == "macos" {
                ("avfoundation", ":0")
            } else {
                ("pulse", "default")
            };
            cmd.args(["-nostats", "-loglevel", "error"])
                .args(["-f", format, "-i", device])
                .args(["-ar", "16000", "-ac", "1"])
                .args(["-f", "wav", "pipe:1"]);
        }
    }
    cmd
}

/// Records into a file until the recording is ended. Gives back why it ended before that, if it did.
fn record(
    recorder: &str,
    wav: &Path,
    microphone: &Microphone,
) -> Result<Option<String>, Box<DesktopSpeechResult>> {
    let broken = |reason: String| Box::new(unavailable(recorder, reason));
    let mut file = File::create(wav).map_err(|e| broken(e.to_string()))?;
    let mut child = start(&mut record_command(recorder)).map_err(broken)?;
    // Without anybody who reads it, the recorder ends as well
    let sound = read_along(child.stdout.take(), move |mut sound| {
        io::copy(&mut sound, &mut file).err()
    });
    let complaint = read_along(child.stderr.take(), all_text);
    let ended = wait_for_end(&mut child, Duration::ZERO, microphone, Some(wav)).map_err(broken)?;
    let not_written = sound.join().unwrap_or_default();
    let complaint = || sanitize_notification_text(&complaint.join().unwrap_or_default(), 200);
    let why = match ended {
        End::Asked => None,
        End::WithoutSound => Some("No sound comes from the microphone".to_string()),
        End::ByItself(_) => Some(match not_written {
            Some(e) => format!("What was said can't be kept on this computer: {e}"),
            None => format!("{recorder} has ended by itself: {}", complaint()),
        }),
    };
    if fs::metadata(wav).map_or(0, |file| file.len()) > WAV_HEADER_BYTES {
        return Ok(why);
    }
    Err(match (ended, why) {
        // Whoever has spoken into it for so long has to know
        (End::WithoutSound, Some(why)) => Box::new(failed(recorder, why)),
        (_, why) => broken(why.unwrap_or_else(|| "Audio recording failed".to_string())),
    })
}

/// Runs for as long as Whisper needs, or until the person stops it.
fn transcribe(whisper: &str, model: &Path, kept: &Kept, language: &str) -> DesktopSpeechResult {
    let failure = |reason: String| failed(whisper, format!("Whisper transcription failed: {reason}"));
    let wav = kept.wav();
    if let Err(e) = mend_wav(&wav) {
        return failure(e.to_string());
    }
    let started = start(
        outside::command(whisper)
            .arg("-m")
            .arg(model)
            .arg("-f")
            .arg(wav)
            .args(["--no-timestamps", "-nt", "-l", whisper_language(language)]),
    );
    let mut child = match started {
        Ok(child) => child,
        Err(reason) => return failure(reason),
    };
    let text = read_along(child.stdout.take(), all_text);
    let complaint = read_along(child.stderr.take(), all_text);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if kept.is_asked_to_stop() => {
                let _ = child.kill();
                let _ = child.wait();
                return failed(whisper, "It was stopped".to_string());
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return failure(e.to_string());
            }
        }
    };
    if status.success() {
        return heard(whisper, &text.join().unwrap_or_default());
    }
    // It ends with what went wrong, after much about the model
    let complaint = complaint.join().unwrap_or_default();
    let last = complaint.lines().rev().find(|line| !line.trim().is_empty());
    failure(sanitize_notification_text(last.unwrap_or("no reason given"), 200))
}

/// Writes a recording down. It stays, with its text, until the page has taken that.
fn write_down(whisper: &str, model: &Path, kept: &Kept, language: &str) -> DesktopSpeechResult {
    if !kept.begin_writing() {
        return failed(whisper, "It is being written down already".to_string());
    }
    let result = transcribe(whisper, model, kept, language);
    kept.writing_ended(result.reason.as_deref());
    keep(kept, result)
}

fn keep(kept: &Kept, result: DesktopSpeechResult) -> DesktopSpeechResult {
    match &result.text {
        Some(text) => kept.keep_text(text),
        // Nothing was said
        None if result.reason.is_none() => {
            kept.discard();
            return result;
        }
        None => {}
    }
    DesktopSpeechResult {
        kept: Some(kept.id.clone()),
        ..result
    }
}

fn speech_plan(language: &str) -> Result<SpeechBackendPlan, String> {
    let data_dir = resolve_v4_home();
    let explicit_model = std::env::var("GOODVIBES_WHISPER_MODEL").ok();
    select_speech_backend(std::env::consts::OS, command_exists_in_path, || {
        resolve_whisper_model_candidates(&data_dir, explicit_model.as_deref(), language)
            .into_iter()
            .find(|p| fs::metadata(p).map(|m| m.is_file()).unwrap_or(false))
    })
}

pub(crate) fn transcribe_desktop_speech_blocking(
    turn: Turn,
    language: Option<&str>,
) -> DesktopSpeechResult {
    let language = spoken_language(language);
    let plan = match speech_plan(language) {
        Ok(plan) => plan,
        Err(reason) => return unavailable("none", reason),
    };
    let backend = match &plan {
        SpeechBackendPlan::MacOsHear => "macos-hear",
        SpeechBackendPlan::WhisperCli { whisper_bin, .. } => whisper_bin,
    };
    let Some(microphone) = turn.microphone() else {
        return heard(backend, "");
    };
    let kept = match Kept::begin() {
        Ok(kept) => kept,
        Err(reason) => return unavailable(backend, reason),
    };
    match &plan {
        SpeechBackendPlan::MacOsHear => {
            let result = dictate_with_hear(Path::new("hear"), language, &microphone);
            kept.recording_ended();
            keep(&kept, result)
        }
        SpeechBackendPlan::WhisperCli {
            whisper_bin,
            recorder_bin,
            model_path,
        } => {
            let recorded = record(recorder_bin, &kept.wav(), &microphone);
            // The next recording can begin while this one becomes text
            drop(microphone);
            match recorded {
                Ok(ended_because) => DesktopSpeechResult {
                    ended_because,
                    ..write_down(whisper_bin, model_path, &kept, language)
                },
                Err(result) => {
                    kept.discard();
                    *result
                }
            }
        }
    }
}

/// The text of a kept dictation, from an earlier try or a new one.
pub(crate) fn write_down_dictation_blocking(
    id: &str,
    language: Option<&str>,
) -> Result<DesktopSpeechResult, String> {
    let kept = Kept::find(id)?;
    if let Some(text) = kept.text() {
        return Ok(keep(&kept, heard("kept", &text)));
    }
    let language = spoken_language(language);
    match speech_plan(language)? {
        SpeechBackendPlan::WhisperCli {
            whisper_bin,
            model_path,
            ..
        } => Ok(write_down(&whisper_bin, &model_path, &kept, language)),
        SpeechBackendPlan::MacOsHear => Err("whisper-cli is not installed any more".to_string()),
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
