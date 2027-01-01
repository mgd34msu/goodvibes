use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::Ordering;

use crate::discovery::resolve_v4_home;
use crate::{appimage_env, sanitize_notification_text, NEXT_WINDOW_SEQ};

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
pub struct DesktopSpeechResult {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Why the recording ended before anybody stopped it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_because: Option<String>,
    /// The dictation is kept under this name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept: Option<String>,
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

pub(crate) struct PrivateTempDir {
    dir: PathBuf,
}

impl PrivateTempDir {
    pub(crate) fn create(prefix: &str) -> Result<Self, String> {
        let seq = NEXT_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gv-desktop-{prefix}-{}-{seq}",
            std::process::id()
        ));
        #[cfg(unix)]
        {
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            builder
                .create(&dir)
                .map_err(|e| format!("The folder {} could not be made: {e}", dir.display()))?;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        #[cfg(not(unix))]
        {
            fs::create_dir(&dir)
                .map_err(|e| format!("The folder {} could not be made: {e}", dir.display()))?;
        }
        Ok(Self { dir })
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
            .map_err(|e| format!("The file {} could not be made: {e}", path.display()))?;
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

const NOT_TAKEN: &str = "The picture of the screen could not be taken";

/// What a program for pictures of the screen has done: a PNG, or nothing when the person gave it up.
pub(crate) fn picture_of(
    mode: ScreenshotMode,
    is_done: bool,
    complaint: &str,
    picture: Vec<u8>,
) -> Result<Option<Vec<u8>>, String> {
    if is_done && picture.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok(Some(picture));
    }
    let complaint = sanitize_notification_text(complaint, 200);
    let words = complaint.to_lowercase();
    // Most of them say nothing about it, slurp "selection cancelled", and scrot "aborting shot"
    let is_given_up = is_done || words.is_empty() || words.contains("cancel") || words.contains("abort");
    if mode == ScreenshotMode::Region && picture.is_empty() && is_given_up {
        return Ok(None);
    }
    Err(if complaint.is_empty() {
        NOT_TAKEN.to_string()
    } else {
        format!("{NOT_TAKEN}: {complaint}")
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
                Err("The program of macOS for pictures of the screen (screencapture) was not found.".to_string())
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
            // These see only black where Wayland draws the screen
            if !is_wayland {
                if has_tool("import") {
                    return Ok(ScreenshotBackend::ImageMagickImport);
                }
                if has_tool("scrot") {
                    return Ok(ScreenshotBackend::Scrot);
                }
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
            Err(if is_wayland {
                "Install a program for pictures of the screen first: grim and slurp (Hyprland, Sway), Spectacle (KDE) or gnome-screenshot (GNOME)."
            } else {
                "Install a program for pictures of the screen first: Spectacle (KDE), gnome-screenshot (GNOME), scrot or ImageMagick."
            }
            .to_string())
        }
        _ => Err("Pictures of the screen can't be taken on this system.".to_string()),
    }
}

/// Such as "-1920,0 800x600", because a monitor can stand left of the first one, or above it.
pub(crate) fn is_part_of_screen(place: &str) -> bool {
    let is_size = |text: &str| !text.is_empty() && text.bytes().all(|sign| sign.is_ascii_digit());
    let is_place = |text: &str| is_size(text.strip_prefix('-').unwrap_or(text));
    place.split_once(' ').is_some_and(|(start, size)| {
        start.split_once(',').is_some_and(|(x, y)| is_place(x) && is_place(y))
            && size.split_once('x').is_some_and(|(width, height)| is_size(width) && is_size(height))
    })
}

fn output_of(command: &mut Command) -> Result<Output, String> {
    command.stdin(Stdio::null()).output().map_err(|e| {
        format!("{} could not be started: {e}", Path::new(command.get_program()).display())
    })
}

pub(crate) fn capture_desktop_screenshot_blocking(
    mode_raw: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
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
        |tool| appimage_env::find(tool).is_some(),
    )?;

    let temp_dir = PrivateTempDir::create("shot")?;
    let out_path = temp_dir.create_private_file("capture.png")?;

    let is_region = mode == ScreenshotMode::Region;
    let mut command = match backend {
        ScreenshotBackend::GrimSlurp => {
            let chosen = output_of(&mut appimage_env::command("slurp"))?;
            let place = String::from_utf8_lossy(&chosen.stdout).trim().to_string();
            if !chosen.status.success() || !is_part_of_screen(&place) {
                let complaint = String::from_utf8_lossy(&chosen.stderr);
                return picture_of(mode, false, &format!("{complaint} {place}"), Vec::new());
            }
            let mut grim = appimage_env::command("grim");
            grim.args(["-g", &place]);
            grim
        }
        ScreenshotBackend::GrimFull => appimage_env::command("grim"),
        ScreenshotBackend::Spectacle => {
            let mut spectacle = appimage_env::command("spectacle");
            spectacle.args(["-b", "-n", if is_region { "-r" } else { "-f" }, "-o"]);
            spectacle
        }
        ScreenshotBackend::GnomeScreenshot => {
            let mut gnome = appimage_env::command("gnome-screenshot");
            gnome.args(is_region.then_some("-a")).arg("-f");
            gnome
        }
        ScreenshotBackend::ImageMagickImport => {
            let mut import = appimage_env::command("import");
            import.args(if is_region { &[][..] } else { &["-window", "root"] });
            import
        }
        ScreenshotBackend::Scrot => {
            let mut scrot = appimage_env::command("scrot");
            scrot.arg("--overwrite").args(is_region.then_some("-s"));
            scrot
        }
        ScreenshotBackend::MacOsScreencapture => {
            let mut screencapture = appimage_env::command("screencapture");
            screencapture.args(is_region.then_some("-i")).arg("-x");
            screencapture
        }
    };
    let done = output_of(command.arg(&out_path))?;
    // Some programs take the file away before they write it anew
    let picture = fs::read(&out_path).unwrap_or_default();
    picture_of(mode, done.status.success(), &String::from_utf8_lossy(&done.stderr), picture)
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
                "{w_bin} is installed, but it has no model yet. Put one into {}: ggml-base.en.bin for English, or ggml-base.bin for every language. A model in another place can be named in GOODVIBES_WHISPER_MODEL.",
                resolve_v4_home().join("models").display()
            ));
        }
        return Err(format!(
            "{w_bin} is installed, but nothing that records from the microphone. Install one of these: {}.",
            recorder_candidates.join(", ")
        ));
    }

    if os == "macos" && has_tool("hear") {
        return Ok(SpeechBackendPlan::MacOsHear);
    }

    Err(
        "Nothing on this computer writes down what is said. Install whisper-cli with a model, or set up a speech service in the settings under Voice."
            .to_string(),
    )
}
