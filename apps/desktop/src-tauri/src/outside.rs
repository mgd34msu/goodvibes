//! Starts programs outside the AppImage of this app. An AppImage has its programs look for libraries, settings and commands in
//! itself first, and what is started in turn takes that over, although it was not made for them.
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

#[cfg(target_os = "linux")]
use crate::hosts::ensure_safe_state_dir;

type Environment = HashMap<OsString, OsString>;

/// The AppImage this app came in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AppImage {
    /// The file itself, wherever the user has put it.
    pub(crate) file: PathBuf,
    /// The environment the user has started it in.
    outside: Environment,
}

fn app_image_of(program: &Path, now: &Environment) -> Option<AppImage> {
    let named = |name: &str| now.get(OsStr::new(name)).filter(|value| !value.is_empty()).map(PathBuf::from);
    let file = named("APPIMAGE")?;
    let mount = named("APPDIR")?;
    let content = [fs::canonicalize(&mount).ok()?, mount];
    // A terminal can be an AppImage too, and hands its names on to whatever is started in it.
    if !program.starts_with(&content[0]) {
        return None;
    }
    let mut outside = environment_given(&file, now, &content).unwrap_or_else(|| without_additions(now, &content));
    // It may have a folder beside it that takes the place of the user's.
    for name in ["HOME", "XDG_CONFIG_HOME"].map(OsStr::new) {
        if let Some(value) = now.get(name) {
            outside.insert(name.to_owned(), value.clone());
        }
    }
    Some(AppImage { file, outside })
}

/// To be asked early: once the AppImage is replaced, less can be found out about it.
pub(crate) fn own_app_image() -> Option<&'static AppImage> {
    static OWN: OnceLock<Option<AppImage>> = OnceLock::new();
    OWN.get_or_init(|| app_image_of(&std::env::current_exe().ok()?, &std::env::vars_os().collect())).as_ref()
}

/// The AppImage brings its own plugins for sound and videos. GStreamer starts each one it doesn't know yet, which takes more than
/// a second for all, and notes them with their place in a file. That is another place each time the AppImage starts, so they get
/// one that stays. The file is another one than for the programs of the system, which would drop these plugins from it, as this
/// app theirs. To be called when no other app uses the data folder, and before there are threads.
#[cfg(target_os = "linux")]
pub(crate) fn remember_plugins(state_dir: &Path) {
    let Some(content) = own_app_image().and(std::env::var_os("APPDIR")) else {
        return;
    };
    let cache = state_dir.join("cache");
    let libraries = cache.join("appimage-lib");
    let next = cache.join(format!("appimage-lib.{}", std::process::id()));
    let is_placed = ensure_safe_state_dir(state_dir, "data folder").is_ok()
        && fs::create_dir_all(&cache).is_ok()
        && std::os::unix::fs::symlink(Path::new(&content).join("usr/lib"), &next).is_ok()
        && fs::rename(&next, &libraries).is_ok();
    if is_placed {
        for name in ["GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_PATH_1_0"] {
            std::env::set_var(name, libraries.join("gstreamer-1.0"));
        }
    }
    std::env::set_var("GST_REGISTRY", cache.join("gstreamer.bin"));
    // The AppImage has "no" there, which starts a program for each plugin.
    std::env::set_var(GST_REGISTRY_REUSE_PLUGIN_SCANNER, "yes");
}

const GST_REGISTRY_REUSE_PLUGIN_SCANNER: &str = "GST_REGISTRY_REUSE_PLUGIN_SCANNER";

/// It sets these whatever the user has in them.
const ITS_NAMES: [&str; 8] = [
    "APPIMAGE", "APPDIR", "ARGV0", "OWD", "FUSERMOUNT_PROG", "GTK_THEME", "PYTHONDONTWRITEBYTECODE",
    GST_REGISTRY_REUSE_PLUGIN_SCANNER,
];
/// These can be another one as well: its start script may choose the display, it may have a folder beside it that takes the
/// place of the user's home, and the shell the script runs in has some of its own.
#[cfg(unix)]
const MORE_THAT_CHANGE: [&str; 7] = ["GDK_BACKEND", "HOME", "XDG_CONFIG_HOME", "_", "SHLVL", "PWD", "OLDPWD"];

fn is_in(content: &[PathBuf], part: &Path) -> bool {
    content.iter().any(|folder| part.starts_with(folder))
}

/// The environment as it was before the AppImage changed it. The process that gives out its content was forked off before that,
/// and Linux shows with which environment a process began.
#[cfg(unix)]
fn environment_given(file: &Path, now: &Environment, content: &[PathBuf]) -> Option<Environment> {
    let file = fs::canonicalize(file).ok()?;
    let own = std::process::id();
    let mut processes: Vec<u32> = fs::read_dir("/proc")
        .ok()?
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .collect();
    // The same AppImage may run more than once.
    processes.sort_by_key(|process| process.abs_diff(own));
    processes
        .into_iter()
        .filter(|process| fs::read_link(format!("/proc/{process}/exe")).is_ok_and(|program| program == file))
        .filter_map(|process| fs::read(format!("/proc/{process}/environ")).ok())
        .map(|all| environment_in(&all))
        .find(|given| can_have_led_to(given, now, content))
}

#[cfg(not(unix))]
fn environment_given(_: &Path, _: &Environment, _: &[PathBuf]) -> Option<Environment> {
    None
}

#[cfg(unix)]
fn environment_in(all: &[u8]) -> Environment {
    let text = |bytes: &[u8]| std::os::unix::ffi::OsStringExt::from_vec(bytes.to_vec());
    all.split(|byte| *byte == 0)
        .filter_map(|entry| {
            let end = entry.iter().position(|byte| *byte == b'=')?;
            Some((text(&entry[..end]), text(&entry[end + 1..])))
        })
        .collect()
}

/// Whether what nobody changes on the way is the same in both.
#[cfg(unix)]
fn can_have_led_to(given: &Environment, now: &Environment, content: &[PathBuf]) -> bool {
    let changes = |name: &OsStr| ITS_NAMES.iter().chain(&MORE_THAT_CHANGE).any(|its| name == *its);
    now.iter().all(|(name, value)| {
        given.get(name) == Some(value)
            || changes(name)
            || std::env::split_paths(value).any(|part| is_in(content, &part))
    })
}

/// The environment without what the AppImage has put into it, for when it can't be found out what it was before. What the user
/// has in it stays as it is, empty entries too.
fn without_additions(now: &Environment, content: &[PathBuf]) -> Environment {
    let mut outside = Environment::new();
    for (name, value) in now {
        if ITS_NAMES.iter().any(|its| name == *its) {
            continue;
        }
        let parts: Vec<PathBuf> = std::env::split_paths(value).collect();
        let mut rest: Vec<&PathBuf> = parts.iter().filter(|part| !is_in(content, part)).collect();
        if rest.len() == parts.len() {
            outside.insert(name.clone(), value.clone());
            continue;
        }
        // Here it puts the folder of the system before those of the user as well.
        if name == "XDG_DATA_DIRS" && rest.first().is_some_and(|first| first.as_os_str() == "/usr/share") {
            rest.remove(0);
        }
        // It leaves one empty entry where the user has none.
        let is_users = rest.len() > 1 || rest.first().is_some_and(|only| !only.as_os_str().is_empty());
        if let Some(value) = is_users.then(|| std::env::join_paths(rest).ok()).flatten() {
            outside.insert(name.clone(), value);
        }
    }
    outside
}

/// Where the user has programs. An app that is opened from the Dock or a menu often knows only the folders of the system.
fn folders_of_programs() -> Vec<PathBuf> {
    let path = match own_app_image() {
        Some(AppImage { outside, .. }) => outside.get(OsStr::new("PATH")).cloned(),
        None => std::env::var_os("PATH"),
    };
    let mut folders: Vec<PathBuf> = path.iter().flat_map(std::env::split_paths).collect();
    if cfg!(target_os = "macos") {
        folders.extend(["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"].map(PathBuf::from));
    }
    folders.extend(std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/bin")));
    folders
}

fn can_be_started(file: &Path) -> bool {
    let Ok(about) = fs::metadata(file) else {
        return false;
    };
    #[cfg(unix)]
    let is_program = std::os::unix::fs::PermissionsExt::mode(&about.permissions()) & 0o111 != 0;
    #[cfg(not(unix))]
    let is_program = true;
    is_program && about.is_file()
}

/// Where a program of the system or of the user is, by its name.
pub(crate) fn find(program: &str) -> Option<PathBuf> {
    folders_of_programs()
        .into_iter()
        .filter(|folder| folder.is_absolute())
        .map(|folder| folder.join(program))
        .find(|file| can_be_started(file))
}

/// A command for a program of the system or of the user, by its name or its place.
pub(crate) fn command(program: impl AsRef<OsStr>) -> Command {
    let program = program.as_ref();
    let found = program.to_str().filter(|name| !name.contains(['/', '\\'])).and_then(find);
    let mut command = Command::new(found.as_deref().map_or(program, Path::as_os_str));
    if let Some(AppImage { outside, .. }) = own_app_image() {
        // What the start of a window needed once is not there any more.
        command.env_clear().envs(outside.iter().filter(|(name, _)| std::env::var_os(name).is_some()));
        // This app itself runs in a folder of the AppImage.
        let mut folders = ["OWD", "HOME"].into_iter().filter_map(std::env::var_os).map(PathBuf::from);
        command.current_dir(folders.find(|folder| folder.is_dir()).unwrap_or_else(|| PathBuf::from("/")));
    }
    command
}

/// A command for the service that came with this app. What it starts in turn is not made for the AppImage either, so it only
/// gets the name of it, to start itself again.
pub(crate) fn command_of_service(program: impl AsRef<OsStr>) -> Command {
    let mut command = command(program);
    if let Some(AppImage { file, .. }) = own_app_image() {
        command.env("GOODVIBES_APPIMAGE", file);
    }
    command
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_out_what_an_app_image_has_added() {
        let environment = |all: &[(&str, &str)]| -> Environment {
            all.iter().map(|(name, value)| (OsString::from(name), OsString::from(value))).collect()
        };
        let now = environment(&[
            ("PATH", "/tmp/.mount_a/usr/bin/:/tmp/.mount_a/bin/:/opt/my tools::/usr/bin:"),
            ("XDG_DATA_DIRS", "/tmp/.mount_a/usr/share/:/tmp/.mount_a/usr/share:/usr/share:/usr/local/share:/usr/share"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib/:"),
            ("GTK_PATH", "/tmp/.mount_a/usr/lib/gtk-3.0"),
            ("PYTHONPATH", "/tmp/.mount_ab/python"),
            ("GTK_THEME", "Adwaita:light"),
            ("APPIMAGE", "/home/me/GoodVibes.AppImage"),
            ("HOME", "/home/me"),
        ]);
        let outside = environment(&[
            ("PATH", "/opt/my tools::/usr/bin:"),
            ("XDG_DATA_DIRS", "/usr/local/share:/usr/share"),
            ("PYTHONPATH", "/tmp/.mount_ab/python"),
            ("HOME", "/home/me"),
        ]);
        assert_eq!(without_additions(&now, &[PathBuf::from("/tmp/.mount_a")]), outside);
    }
}
