use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use crate::discovery::resolve_v4_home;
use crate::{sanitize_notification_text, NEXT_WINDOW_SEQ};

pub const MAX_SCREENSHOT_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_SPEECH_TIMEOUT_SECS: u32 = 15;
pub const MIN_SPEECH_TIMEOUT_SECS: u32 = 3;
pub const MAX_SPEECH_TIMEOUT_SECS: u32 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScreenshotMode {
    Region,
    Screen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScreenshotBackend {
    GrimSlurp,
    GrimFull,
    Spectacle,
    GnomeScreenshot,
    ImageMagickImport,
    Scrot,
    MacOsScreencapture,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotCaptureResult {
    pub data_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSpeechResult {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpeechBackendPlan {
    WhisperCli {
        whisper_bin: String,
        recorder_bin: String,
        model_path: PathBuf,
    },
    MacOsHear,
}

struct PrivateTempDir {
    dir: PathBuf,
}

impl PrivateTempDir {
    fn create(prefix: &str) -> Result<Self, String> {
        let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gv-desktop-{prefix}-{}-{seq}",
            std::process::id()
        ));
        #[cfg(unix)]
        {
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            builder.create(&dir).map_err(|e| {
                format!(
                    "Failed creating private temp directory {}: {e}",
                    dir.display()
                )
            })?;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        #[cfg(not(unix))]
        {
            fs::create_dir(&dir).map_err(|e| {
                format!(
                    "Failed creating private temp directory {}: {e}",
                    dir.display()
                )
            })?;
        }
        Ok(Self { dir })
    }

    fn path(&self) -> &Path {
        &self.dir
    }

    fn create_private_file(&self, name: &str) -> Result<PathBuf, String> {
        let path = self.dir.join(name);
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            opts.mode(0o600);
        }
        let file = opts
            .open(&path)
            .map_err(|e| format!("Failed creating private temp file {}: {e}", path.display()))?;
        #[cfg(unix)]
        {
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        drop(file);
        Ok(path)
    }
}

impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

pub fn parse_screenshot_mode(mode: Option<&str>) -> Result<ScreenshotMode, String> {
    match mode.map(str::trim).unwrap_or("") {
        "" | "region" => Ok(ScreenshotMode::Region),
        "screen" | "full" | "fullscreen" => Ok(ScreenshotMode::Screen),
        other => Err(format!(
            "Unsupported screenshot mode '{other}' (expected 'region' or 'screen')"
        )),
    }
}

/// Parse PNG dimensions from an 8-byte PNG signature + 25-byte IHDR header.
pub fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const PNG_SIG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
    if bytes.len() < 24 || bytes[0..8] != PNG_SIG || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

/// Standard RFC 4648 base64 encoder with zero external crate dependencies.
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Read a screenshot PNG file strictly bounded to `max_bytes`, rejecting symlinks, empty files, or oversized files.
pub fn read_bounded_png_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Captured screenshot file missing ({}): {e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Refusing symlink or non-regular screenshot output file".to_string());
    }
    if meta.len() == 0 {
        return Err("Screenshot capture produced an empty file (selection cancelled)".to_string());
    }
    if meta.len() > max_bytes as u64 {
        return Err(format!(
            "Screenshot exceeds maximum allowed size of {} bytes (got {} bytes)",
            max_bytes,
            meta.len()
        ));
    }
    let file = File::open(path)
        .map_err(|e| format!("Failed opening captured screenshot: {e}"))?;
    let mut buf = Vec::with_capacity(meta.len().min(max_bytes as u64) as usize);
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading captured screenshot: {e}"))?;
    if buf.is_empty() {
        return Err("Screenshot capture produced an empty file".to_string());
    }
    if buf.len() > max_bytes {
        return Err(format!(
            "Screenshot exceeds maximum allowed size of {max_bytes} bytes"
        ));
    }
    Ok(buf)
}

pub fn build_screenshot_result_from_bytes(bytes: &[u8]) -> Result<ScreenshotCaptureResult, String> {
    if bytes.is_empty() {
        return Err("Screenshot capture is empty".to_string());
    }
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        return Err(format!(
            "Screenshot exceeds maximum allowed size of {MAX_SCREENSHOT_BYTES} bytes (got {} bytes)",
            bytes.len()
        ));
    }
    let Some((width, height)) = parse_png_dimensions(bytes) else {
        return Err("Screenshot capture did not produce a valid PNG image".to_string());
    };
    let encoded = encode_base64(bytes);
    Ok(ScreenshotCaptureResult {
        data_url: format!("data:image/png;base64,{encoded}"),
        width: Some(width),
        height: Some(height),
        bytes: bytes.len(),
    })
}

pub fn select_screenshot_backend<F>(
    os: &str,
    mode: ScreenshotMode,
    is_wayland: bool,
    has_tool: F,
) -> Result<ScreenshotBackend, String>
where
    F: Fn(&str) -> bool,
{
    match os {
        "macos" => {
            if has_tool("screencapture") {
                Ok(ScreenshotBackend::MacOsScreencapture)
            } else {
                Err("macOS 'screencapture' utility was not found in PATH".to_string())
            }
        }
        "linux" => {
            if is_wayland {
                match mode {
                    ScreenshotMode::Region => {
                        if has_tool("slurp") && has_tool("grim") {
                            return Ok(ScreenshotBackend::GrimSlurp);
                        }
                        if has_tool("spectacle") {
                            return Ok(ScreenshotBackend::Spectacle);
                        }
                        if has_tool("gnome-screenshot") {
                            return Ok(ScreenshotBackend::GnomeScreenshot);
                        }
                    }
                    ScreenshotMode::Screen => {
                        if has_tool("grim") {
                            return Ok(ScreenshotBackend::GrimFull);
                        }
                        if has_tool("spectacle") {
                            return Ok(ScreenshotBackend::Spectacle);
                        }
                        if has_tool("gnome-screenshot") {
                            return Ok(ScreenshotBackend::GnomeScreenshot);
                        }
                    }
                }
            }
            if has_tool("spectacle") {
                return Ok(ScreenshotBackend::Spectacle);
            }
            if has_tool("gnome-screenshot") {
                return Ok(ScreenshotBackend::GnomeScreenshot);
            }
            if has_tool("import") {
                return Ok(ScreenshotBackend::ImageMagickImport);
            }
            if has_tool("scrot") {
                return Ok(ScreenshotBackend::Scrot);
            }
            if !is_wayland {
                match mode {
                    ScreenshotMode::Region if has_tool("slurp") && has_tool("grim") => {
                        return Ok(ScreenshotBackend::GrimSlurp);
                    }
                    ScreenshotMode::Screen if has_tool("grim") => {
                        return Ok(ScreenshotBackend::GrimFull);
                    }
                    _ => {}
                }
            }
            Err(
                "No supported screenshot capture tool found. Install grim + slurp (Wayland/Hyprland), spectacle (KDE), gnome-screenshot (GNOME), or scrot / imagemagick (X11)."
                    .to_string(),
            )
        }
        other => Err(format!(
            "Native screenshot capture is not supported on platform '{other}'"
        )),
    }
}

pub(crate) fn command_exists_in_path(tool: &str) -> bool {
    if tool.is_empty()
        || tool.contains('/')
        || tool.contains('\\')
        || tool.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(tool);
        if let Ok(meta) = fs::metadata(&candidate) {
            if meta.is_file() {
                #[cfg(unix)]
                {
                    if meta.permissions().mode() & 0o111 != 0 {
                        return true;
                    }
                }
                #[cfg(not(unix))]
                {
                    return true;
                }
            }
        }
    }
    false
}

fn is_valid_slurp_geometry(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b',' | b' ' | b'x'))
}

pub(crate) fn capture_desktop_screenshot_blocking(
    mode_raw: Option<&str>,
) -> Result<ScreenshotCaptureResult, String> {
    let mode = parse_screenshot_mode(mode_raw)?;
    let is_wayland = std::env::var_os("WAYLAND_DISPLAY")
        .map(|v| !v.is_empty())
        .unwrap_or(false)
        || std::env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false);
    let backend = select_screenshot_backend(
        std::env::consts::OS,
        mode,
        is_wayland,
        command_exists_in_path,
    )?;

    let temp_dir = PrivateTempDir::create("shot")?;
    let out_path = temp_dir.create_private_file("capture.png")?;

    let status_res = match backend {
        ScreenshotBackend::GrimSlurp => {
            let slurp_out = Command::new("slurp")
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching slurp: {e}"))?;
            if !slurp_out.status.success() {
                return Err("Screenshot selection cancelled".to_string());
            }
            let geom = String::from_utf8_lossy(&slurp_out.stdout)
                .trim()
                .to_string();
            if !is_valid_slurp_geometry(&geom) {
                return Err("Screenshot selection returned invalid geometry".to_string());
            }
            Command::new("grim")
                .args(["-g", &geom])
                .arg(&out_path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching grim: {e}"))?
        }
        ScreenshotBackend::GrimFull => Command::new("grim")
            .arg(&out_path)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Failed launching grim: {e}"))?,
        ScreenshotBackend::Spectacle => {
            let mut cmd = Command::new("spectacle");
            cmd.args(["-b", "-n"]);
            match mode {
                ScreenshotMode::Region => cmd.arg("-r"),
                ScreenshotMode::Screen => cmd.arg("-f"),
            };
            cmd.arg("-o")
                .arg(&out_path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching spectacle: {e}"))?
        }
        ScreenshotBackend::GnomeScreenshot => {
            let mut cmd = Command::new("gnome-screenshot");
            if matches!(mode, ScreenshotMode::Region) {
                cmd.arg("-a");
            }
            cmd.arg("-f")
                .arg(&out_path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching gnome-screenshot: {e}"))?
        }
        ScreenshotBackend::ImageMagickImport => {
            let mut cmd = Command::new("import");
            if matches!(mode, ScreenshotMode::Screen) {
                cmd.args(["-window", "root"]);
            }
            cmd.arg(&out_path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching import: {e}"))?
        }
        ScreenshotBackend::Scrot => {
            let mut cmd = Command::new("scrot");
            cmd.arg("--overwrite");
            if matches!(mode, ScreenshotMode::Region) {
                cmd.arg("-s");
            }
            cmd.arg(&out_path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching scrot: {e}"))?
        }
        ScreenshotBackend::MacOsScreencapture => {
            let mut cmd = Command::new("screencapture");
            match mode {
                ScreenshotMode::Region => cmd.args(["-i", "-x"]),
                ScreenshotMode::Screen => cmd.arg("-x"),
            };
            cmd.arg(&out_path)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("Failed launching screencapture: {e}"))?
        }
    };

    if !status_res.status.success() {
        let stderr = sanitize_notification_text(&String::from_utf8_lossy(&status_res.stderr), 200);
        if stderr.is_empty() {
            return Err("Screenshot capture cancelled or failed".to_string());
        }
        return Err(format!("Screenshot capture failed: {stderr}"));
    }

    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o600));
    }

    let bytes = read_bounded_png_file(&out_path, MAX_SCREENSHOT_BYTES)?;
    build_screenshot_result_from_bytes(&bytes)
}

pub fn clamp_speech_timeout_secs(timeout_secs: Option<u32>) -> u32 {
    timeout_secs
        .unwrap_or(DEFAULT_SPEECH_TIMEOUT_SECS)
        .clamp(MIN_SPEECH_TIMEOUT_SECS, MAX_SPEECH_TIMEOUT_SECS)
}

/// The language somebody speaks, such as "de-DE", or English for anything that is not one.
pub fn spoken_language(language: Option<&str>) -> &str {
    language
        .filter(|tag| {
            tag.len() <= 16
                && tag.starts_with(|first: char| first.is_ascii_lowercase())
                && tag.chars().all(|sign| sign.is_ascii_alphanumeric() || sign == '-')
        })
        .unwrap_or("en-US")
}

const WHISPER_LANGUAGES: &str = "en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue";

/// The same without its country, as Whisper names it. It finds out for itself when it does not know the language.
pub fn whisper_language(language: &str) -> &str {
    let name = match language.split('-').next().unwrap_or("en") {
        "nb" => "no",
        "fil" => "tl",
        "jv" => "jw",
        other => other,
    };
    if WHISPER_LANGUAGES.split(' ').any(|known| known == name) {
        name
    } else {
        "auto"
    }
}

/// The models for English alone come last for any other language.
pub fn resolve_whisper_model_candidates(
    data_dir: &Path,
    explicit_env: Option<&str>,
    language: &str,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(raw) = explicit_env {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !trimmed.contains('\0') {
            out.push(PathBuf::from(trimmed));
        }
    }
    let own = out.len();
    let models_dir = data_dir.join("models");
    for name in [
        "ggml-base.en.bin",
        "ggml-small.en.bin",
        "ggml-tiny.en.bin",
        "ggml-base.bin",
        "ggml-small.bin",
        "ggml-tiny.bin",
    ] {
        out.push(models_dir.join(name));
    }
    for sys_dir in ["/usr/share/whisper.cpp", "/opt/homebrew/share/whisper-cpp"] {
        for name in ["ggml-base.en.bin", "ggml-tiny.en.bin", "ggml-base.bin"] {
            out.push(Path::new(sys_dir).join(name));
        }
    }
    if whisper_language(language) != "en" {
        out[own..].sort_by_key(|path| path.to_string_lossy().ends_with(".en.bin"));
    }
    out
}

pub fn select_speech_backend<F, G>(
    os: &str,
    has_tool: F,
    find_model: G,
) -> Result<SpeechBackendPlan, String>
where
    F: Fn(&str) -> bool,
    G: Fn() -> Option<PathBuf>,
{
    let whisper_bin = ["whisper-cli", "whisper-cpp"]
        .into_iter()
        .find(|bin| has_tool(bin));

    if let Some(w_bin) = whisper_bin {
        let recorder_candidates: &[&str] = if os == "macos" {
            &["rec", "ffmpeg"]
        } else {
            &["arecord", "rec", "ffmpeg"]
        };
        if let Some(r_bin) = recorder_candidates.iter().copied().find(|b| has_tool(b)) {
            if let Some(model_path) = find_model() {
                return Ok(SpeechBackendPlan::WhisperCli {
                    whisper_bin: w_bin.to_string(),
                    recorder_bin: r_bin.to_string(),
                    model_path,
                });
            }
            return Err(format!(
                "Found {w_bin} and {r_bin}, but no local GGML Whisper model was found (set GOODVIBES_WHISPER_MODEL or place ggml-base.en.bin in ~/.goodvibes/v4/models/)"
            ));
        }
        return Err(format!(
            "Found {w_bin}, but no supported audio recorder (arecord, rec, or ffmpeg) is installed"
        ));
    }

    if os == "macos" && has_tool("hear") {
        return Ok(SpeechBackendPlan::MacOsHear);
    }

    Err(
        "No local OS speech-to-text backend installed (install whisper-cli with a GGML model and arecord/rec/ffmpeg, or use WebUI/mod-voice dictation)"
            .to_string(),
    )
}

fn run_command_with_timeout(mut cmd: Command, timeout: Duration) -> Result<std::process::Output, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed spawning command: {e}"))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return child
                    .wait_with_output()
                    .map_err(|e| format!("Failed collecting command output: {e}"));
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("Speech recognition command timed out".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed polling command status: {e}"));
            }
        }
    }
}

pub(crate) fn transcribe_desktop_speech_blocking(
    timeout_secs: Option<u32>,
    language: Option<&str>,
) -> DesktopSpeechResult {
    let secs = clamp_speech_timeout_secs(timeout_secs);
    let language = spoken_language(language);
    let data_dir = resolve_v4_home();
    let explicit_model = std::env::var("GOODVIBES_WHISPER_MODEL").ok();

    let plan = match select_speech_backend(
        std::env::consts::OS,
        command_exists_in_path,
        || {
            resolve_whisper_model_candidates(&data_dir, explicit_model.as_deref(), language)
                .into_iter()
                .find(|p| fs::metadata(p).map(|m| m.is_file()).unwrap_or(false))
        },
    ) {
        Ok(plan) => plan,
        Err(reason) => {
            return DesktopSpeechResult {
                available: false,
                text: None,
                backend: "none".to_string(),
                reason: Some(reason),
            };
        }
    };

    match plan {
        SpeechBackendPlan::MacOsHear => {
            let mut cmd = Command::new("hear");
            cmd.args(["-p", "-d", "-l", language]);
            match run_command_with_timeout(cmd, Duration::from_secs(u64::from(secs) + 2)) {
                Ok(out) if out.status.success() => {
                    let text = sanitize_notification_text(
                        &String::from_utf8_lossy(&out.stdout),
                        4000,
                    );
                    DesktopSpeechResult {
                        available: true,
                        text: if text.is_empty() { None } else { Some(text) },
                        backend: "macos-hear".to_string(),
                        reason: None,
                    }
                }
                Ok(out) => DesktopSpeechResult {
                    available: false,
                    text: None,
                    backend: "macos-hear".to_string(),
                    reason: Some(format!(
                        "macOS speech helper exited with status {}: {}",
                        out.status,
                        sanitize_notification_text(&String::from_utf8_lossy(&out.stderr), 200)
                    )),
                },
                Err(reason) => DesktopSpeechResult {
                    available: false,
                    text: None,
                    backend: "macos-hear".to_string(),
                    reason: Some(reason),
                },
            }
        }
        SpeechBackendPlan::WhisperCli {
            whisper_bin,
            recorder_bin,
            model_path,
        } => {
            let temp_dir = match PrivateTempDir::create("speech") {
                Ok(d) => d,
                Err(reason) => {
                    return DesktopSpeechResult {
                        available: false,
                        text: None,
                        backend: whisper_bin,
                        reason: Some(reason),
                    };
                }
            };
            let wav_path = temp_dir.path().join("dictation.wav");
            let secs_str = secs.to_string();
            let mut rec_cmd = Command::new(&recorder_bin);
            match recorder_bin.as_str() {
                "arecord" => {
                    rec_cmd
                        .args(["-q", "-d", &secs_str, "-f", "S16_LE", "-r", "16000", "-c", "1"])
                        .arg(&wav_path);
                }
                "rec" => {
                    rec_cmd
                        .args(["-q", "-r", "16000", "-c", "1", "-b", "16"])
                        .arg(&wav_path)
                        .args(["trim", "0", &secs_str]);
                }
                _ => {
                    let input_fmt = if std::env::consts::OS == "macos" {
                        "avfoundation"
                    } else {
                        "pulse"
                    };
                    let input_dev = if std::env::consts::OS == "macos" {
                        ":0"
                    } else {
                        "default"
                    };
                    rec_cmd
                        .args([
                            "-y",
                            "-f",
                            input_fmt,
                            "-i",
                            input_dev,
                            "-ar",
                            "16000",
                            "-ac",
                            "1",
                            "-t",
                            &secs_str,
                        ])
                        .arg(&wav_path);
                }
            }

            if let Err(reason) =
                run_command_with_timeout(rec_cmd, Duration::from_secs(u64::from(secs) + 5))
            {
                return DesktopSpeechResult {
                    available: false,
                    text: None,
                    backend: whisper_bin,
                    reason: Some(format!("Audio recording failed: {reason}")),
                };
            }

            let mut whisper_cmd = Command::new(&whisper_bin);
            whisper_cmd
                .arg("-m")
                .arg(&model_path)
                .arg("-f")
                .arg(&wav_path)
                .args(["--no-timestamps", "-nt", "-l", whisper_language(language)]);

            match run_command_with_timeout(whisper_cmd, Duration::from_secs(30)) {
                Ok(out) if out.status.success() => {
                    let text = sanitize_notification_text(
                        &String::from_utf8_lossy(&out.stdout),
                        4000,
                    );
                    DesktopSpeechResult {
                        available: true,
                        text: if text.is_empty() { None } else { Some(text) },
                        backend: whisper_bin,
                        reason: None,
                    }
                }
                Ok(out) => DesktopSpeechResult {
                    available: false,
                    text: None,
                    backend: whisper_bin,
                    reason: Some(format!(
                        "Whisper transcription failed: {}",
                        sanitize_notification_text(&String::from_utf8_lossy(&out.stderr), 200)
                    )),
                },
                Err(reason) => DesktopSpeechResult {
                    available: false,
                    text: None,
                    backend: whisper_bin,
                    reason: Some(reason),
                },
            }
        }
    }
}
