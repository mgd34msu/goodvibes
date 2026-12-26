//! The app that is in its place on the disk. An update, or the user, may have put another version there since this one was
//! started. The app then starts again with the same windows.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock, PoisonError};

use crate::hosts::ShownHost;
use crate::installed::version_of;
use crate::outside::{self, own_app_image};
use crate::routes::validate_window_route;
use crate::window_state::WindowState;

pub(crate) const OWN_VERSION: &str = env!("CARGO_PKG_VERSION");
const SERVICE: &str = "goodvibes-daemon";
const WINDOWS_ARG: &str = "--windows=";

// --- Its place ---------------------------------------------------------------------------------------------------------

/// What changes when another version is put in the place of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Identity {
    file: (u64, u64),
    size: u64,
    changed: Option<std::time::SystemTime>,
}

fn identity_of(file: &Path) -> Option<Identity> {
    let meta = fs::metadata(file).ok()?;
    #[cfg(unix)]
    let number = (std::os::unix::fs::MetadataExt::dev(&meta), std::os::unix::fs::MetadataExt::ino(&meta));
    #[cfg(not(unix))]
    let number = (0, 0);
    Some(Identity { file: number, size: meta.len(), changed: meta.modified().ok() })
}

/// Where the app is, as far as an update is concerned.
struct Place {
    /// The AppImage, or else the program itself.
    file: PathBuf,
    /// The folder of the app on a Mac.
    bundle: Option<PathBuf>,
    /// What an update takes the place of, as the service calls it that came with the app. None for an app that is no package
    /// of a release.
    package: Option<PathBuf>,
    /// The file as it was when this app was started.
    identity: Option<Identity>,
}

fn bundle_of(program: &Path) -> Option<PathBuf> {
    let programs = program.parent().filter(|folder| folder.ends_with("Contents/MacOS"))?;
    let bundle = programs.parent()?.parent()?;
    bundle.extension().is_some_and(|ending| ending == "app").then(|| bundle.to_path_buf())
}

fn place() -> &'static Place {
    static PLACE: OnceLock<Place> = OnceLock::new();
    PLACE.get_or_init(|| {
        let program = std::env::current_exe().unwrap_or_default();
        let file = own_app_image().map_or_else(
            || program.clone(),
            |image| fs::canonicalize(&image.file).unwrap_or_else(|_| image.file.clone()),
        );
        let bundle = bundle_of(&program);
        let service = program.with_file_name(SERVICE);
        // The archive of a release has `goodvibes` as well, and is updated by itself.
        let is_installed = service.is_file() && !program.with_file_name("goodvibes").exists();
        let package = match (own_app_image(), &bundle) {
            (Some(_), _) => Some(file.clone()),
            (None, Some(bundle)) => Some(bundle.clone()),
            (None, None) => is_installed.then_some(service),
        };
        Place { identity: identity_of(&file), file, bundle, package }
    })
}

/// To be called before anything can have taken the place of the app.
pub(crate) fn remember_place() {
    let _ = place();
}

/// The service that came with this app.
pub(crate) fn own_service() -> Option<PathBuf> {
    std::env::current_exe().ok().map(|program| program.with_file_name(SERVICE))
}

/// The version in the `Info.plist` of an app on a Mac. There, the app before 4.5.0 would show a window when it is asked.
fn version_of_bundle(bundle: &Path) -> Option<String> {
    let said = fs::read_to_string(bundle.join("Contents/Info.plist")).ok()?;
    let (_, rest) = said.split_once("<key>CFBundleShortVersionString</key>")?;
    let (_, rest) = rest.split_once("<string>")?;
    rest.split_once("</string>").map(|(version, _)| version.trim().to_string())
}

/// The app that starts the next time.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOnDisk {
    /// Empty when it doesn't say it, as the versions up to 4.4.0.
    pub version: String,
    /// What an update takes the place of. None for an app that is no package of a release.
    pub place: Option<String>,
    /// Whether it is another version than the one that runs.
    pub is_another: bool,
}

/// It is asked for its version only once, and only when it has changed.
pub(crate) fn app_on_disk() -> AppOnDisk {
    static ASKED: Mutex<Option<(Identity, Option<String>)>> = Mutex::new(None);
    let own = place();
    // It is still being written when it can't be started. The next look sees another file.
    let version = identity_of(&own.file).filter(|now| Some(*now) != own.identity).and_then(|now| {
        let mut asked = ASKED.lock().unwrap_or_else(PoisonError::into_inner);
        if asked.as_ref().is_none_or(|(known, _)| *known != now) {
            let version = match &own.bundle {
                Some(bundle) => version_of_bundle(bundle),
                None => version_of(own.file.clone()),
            };
            *asked = Some((now, version));
        }
        asked.as_ref().and_then(|(_, version)| version.clone())
    });
    let version = version.unwrap_or_else(|| OWN_VERSION.to_string());
    AppOnDisk {
        is_another: version != OWN_VERSION,
        version,
        place: own.package.as_ref().map(|package| package.display().to_string()),
    }
}

/// The version of the service that comes with this app, as it starts now. With it the AppImage, when that has another one by
/// now than this app can reach in its own folder. An AppImage that doesn't say its version can't start the service.
pub(crate) fn service_now() -> (String, Option<&'static Path>) {
    let AppOnDisk { version, is_another, .. } = app_on_disk();
    if own_app_image().is_none() {
        (version, None)
    } else if is_another && !version.is_empty() {
        (version, Some(place().file.as_path()))
    } else {
        (OWN_VERSION.to_string(), None)
    }
}

// --- Without a window --------------------------------------------------------------------------------------------------

/// An update asks a new version whether it runs here, and an AppImage is the only way to start the service in it. The program
/// ends with that.
pub fn answer_without_window() {
    let mut args = std::env::args_os().skip(1);
    match args.next().as_ref().and_then(|first| first.to_str()) {
        Some("--version") => {
            println!("goodvibes-desktop {OWN_VERSION}");
            std::process::exit(0);
        }
        Some("--service") => {
            let mut service = Command::new(own_service().unwrap_or_default());
            service.args(args);
            #[cfg(unix)]
            let why = std::os::unix::process::CommandExt::exec(&mut service).to_string();
            #[cfg(not(unix))]
            let why = match service.status() {
                Ok(status) => std::process::exit(status.code().unwrap_or(1)),
                Err(err) => err.to_string(),
            };
            eprintln!("The service that comes with the desktop app can't be started: {why}");
            std::process::exit(1);
        }
        _ => {}
    }
}

// --- Its windows -------------------------------------------------------------------------------------------------------

/// A window as the app had it before it was started again.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeptWindow {
    /// What it shows, as `#/host/local/session/<id>`.
    #[serde(default)]
    pub route: Option<String>,
    #[serde(default)]
    pub state: Option<WindowState>,
    #[serde(default)]
    pub zoom: Option<f64>,
}

/// What a window shows, for a new one. None for a computer that isn't in the list: nobody could find it again.
pub fn route_of(shown: &ShownHost) -> Option<String> {
    let host = shown.host_id.as_deref()?;
    [shown.shows.as_deref().unwrap_or("chat"), "chat"]
        .into_iter()
        .map(|shows| format!("#/host/{host}/{shows}"))
        .find(|route| validate_window_route(Some(route)).is_ok())
}

/// The windows this app is to begin with, when it was started again.
pub fn windows_in(args: impl IntoIterator<Item = String>) -> Vec<KeptWindow> {
    args.into_iter()
        .find_map(|arg| serde_json::from_str::<Vec<KeptWindow>>(arg.strip_prefix(WINDOWS_ARG)?).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|window| KeptWindow {
            route: window.route.filter(|route| validate_window_route(Some(route)).is_ok()),
            ..window
        })
        .collect()
}

/// The windows the app is started again with as soon as this one has ended.
static START_WITH: Mutex<Option<Vec<KeptWindow>>> = Mutex::new(None);

pub(crate) fn start_again_with(windows: Vec<KeptWindow>) {
    *START_WITH.lock().unwrap_or_else(PoisonError::into_inner) = Some(windows);
}

/// To be called at the very end, when this app does not answer for the only one any more.
pub(crate) fn start_again_if_wanted() {
    let Some(windows) = START_WITH.lock().unwrap_or_else(PoisonError::into_inner).take() else {
        return;
    };
    let windows = format!("{WINDOWS_ARG}{}", serde_json::to_string(&windows).unwrap_or_default());
    let place = place();
    let mut next = match &place.bundle {
        Some(bundle) => {
            let mut open = outside::command("/usr/bin/open");
            open.arg("-n").arg(bundle).arg("--args");
            open
        }
        None => outside::command(&place.file),
    };
    if let Err(err) = next.arg(windows).stdin(Stdio::null()).spawn() {
        eprintln!("GoodVibes could not be started again: {err}");
    }
}

// --- Updating it -------------------------------------------------------------------------------------------------------

/// Has the service that came with this app update the package both are in, or only look for a newer version. That is for an
/// app beside another installation, whose service runs and updates only itself. `on_state` hears how far it is. What is given
/// back is the last of it.
pub(crate) fn update_app(
    is_look_only: bool,
    on_state: &mut dyn FnMut(&serde_json::Value),
) -> Result<serde_json::Value, String> {
    static UNDERWAY: Mutex<()> = Mutex::new(());
    let _only = match UNDERWAY.try_lock() {
        Err(std::sync::TryLockError::WouldBlock) if !is_look_only => {
            return Err("The desktop app is being updated already.".to_string());
        }
        Err(std::sync::TryLockError::WouldBlock) => UNDERWAY.lock().unwrap_or_else(PoisonError::into_inner),
        Err(std::sync::TryLockError::Poisoned(err)) => err.into_inner(),
        Ok(only) => only,
    };
    let could_not = |why: String| format!("The desktop app can't be updated: {why}");
    // It is in the AppImage as this app is, so it gets the same environment.
    let mut service = Command::new(own_service().unwrap_or_default());
    service.arg("--update-app");
    if is_look_only {
        service.arg("look");
    }
    let mut child = service
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| could_not(err.to_string()))?;
    let complaint = child.stderr.take().map(|mut stderr| {
        std::thread::spawn(move || {
            let mut said = Vec::new();
            let _ = stderr.read_to_end(&mut said);
            String::from_utf8_lossy(&said).into_owned()
        })
    });
    let mut last = None;
    for line in child.stdout.take().into_iter().flat_map(|out| BufReader::new(out).lines()).map_while(Result::ok) {
        if let Ok(state) = serde_json::from_str::<serde_json::Value>(&line) {
            on_state(&state);
            last = Some(state);
        }
    }
    let status = child.wait().map_err(|err| could_not(err.to_string()))?;
    let said = complaint.and_then(|reader| reader.join().ok()).unwrap_or_default();
    match last {
        Some(state) if status.success() => Ok(state),
        _ => Err(could_not(
            said.lines().rfind(|line| !line.trim().is_empty()).map_or_else(|| status.to_string(), str::to_string),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_windows_for_the_next_start() {
        let shown = |host: Option<&str>, shows: &str| ShownHost {
            host_id: host.map(str::to_string),
            shows: Some(shows.to_string()),
            ..ShownHost::default()
        };
        assert_eq!(route_of(&shown(Some("local"), "session/a-1")).as_deref(), Some("#/host/local/session/a-1"));
        assert_eq!(route_of(&shown(Some("work"), "settings")).as_deref(), Some("#/host/work/settings"));
        assert_eq!(route_of(&shown(None, "session/a-1")), None, "a computer that isn't in the list");
        assert_eq!(route_of(&shown(Some("local"), "../x")).as_deref(), Some("#/host/local/chat"));

        let state = WindowState { width: 900, height: 700, x: Some(5), y: None, maximized: false };
        let kept = KeptWindow { route: route_of(&shown(Some("local"), "session/a-1")), state: Some(state), zoom: Some(1.2) };
        let said = serde_json::to_string(&[&kept, &KeptWindow { route: Some("file:///etc".to_string()), ..kept.clone() }]).expect("json");
        let windows = windows_in(["goodvibes://chat".to_string(), format!("{WINDOWS_ARG}{said}")]);
        assert_eq!(windows, [kept.clone(), KeptWindow { route: None, ..kept }]);
        assert!(windows_in([format!("{WINDOWS_ARG}[")]).is_empty());
    }

    #[test]
    fn finds_the_app_on_a_mac() {
        let bundle_in = |program: &str| bundle_of(Path::new(program)).map(|bundle| bundle.display().to_string());
        assert_eq!(bundle_in("/Applications/GoodVibes.app/Contents/MacOS/goodvibes-desktop").as_deref(), Some("/Applications/GoodVibes.app"));
        assert_eq!(bundle_in("/usr/bin/goodvibes-desktop"), None);
    }
}
