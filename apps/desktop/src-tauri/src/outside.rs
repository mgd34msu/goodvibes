//! Starts programs that did not come with this app. An AppImage has its programs look for libraries, settings and commands in
//! itself first, and what is started in turn takes that over, although it was not made for them.
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// The AppImage this app came in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AppImage {
    /// The file itself, wherever the user has put it.
    pub(crate) file: PathBuf,
    /// Where its content is while something in it runs, by each of its names.
    content: [PathBuf; 2],
}

fn app_image_of(program: &Path, file: Option<OsString>, named: Option<OsString>) -> Option<AppImage> {
    let file = PathBuf::from(file.filter(|file| !file.is_empty())?);
    let named = PathBuf::from(named.filter(|named| !named.is_empty())?);
    let content = fs::canonicalize(&named).ok()?;
    // A terminal can be an AppImage too, and hands its names on to whatever is started in it.
    program.starts_with(&content).then_some(AppImage { file, content: [named, content] })
}

pub(crate) fn own_app_image() -> Option<&'static AppImage> {
    static OWN: OnceLock<Option<AppImage>> = OnceLock::new();
    OWN.get_or_init(|| {
        let program = std::env::current_exe().ok()?;
        app_image_of(&program, std::env::var_os("APPIMAGE"), std::env::var_os("APPDIR"))
    })
    .as_ref()
}

/// It sets these whatever the user has in them.
const ITS_NAMES: [&str; 6] = ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "GDK_BACKEND", "GTK_THEME"];

/// What has to be another value than in this app, or to go, for a program that is not in the AppImage. What the user has in
/// the environment stays as it is, empty entries too.
fn changes_outside(
    all: impl Iterator<Item = (OsString, OsString)>,
    content: &[PathBuf],
) -> HashMap<OsString, Option<OsString>> {
    let mut changes = HashMap::new();
    for (name, value) in all {
        if ITS_NAMES.iter().any(|its| name == *its) {
            changes.insert(name, None);
            continue;
        }
        let parts: Vec<PathBuf> = std::env::split_paths(&value).collect();
        let mut rest: Vec<&PathBuf> =
            parts.iter().filter(|part| !content.iter().any(|folder| part.starts_with(folder))).collect();
        if rest.len() == parts.len() {
            continue;
        }
        // Here it puts the folder of the system before those of the user as well.
        if name == "XDG_DATA_DIRS" && rest.first().is_some_and(|first| first.as_os_str() == "/usr/share") {
            rest.remove(0);
        }
        // It leaves one empty entry where the user has none.
        let is_users = rest.len() > 1 || rest.first().is_some_and(|only| !only.as_os_str().is_empty());
        changes.insert(name, is_users.then(|| std::env::join_paths(rest).ok()).flatten());
    }
    changes
}

/// A command for a program of the system or of the user.
pub(crate) fn command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    if let Some(AppImage { content, .. }) = own_app_image() {
        for (name, value) in changes_outside(std::env::vars_os(), content) {
            match value {
                Some(value) => command.env(name, value),
                None => command.env_remove(name),
            };
        }
        // This app itself runs in a folder of the AppImage.
        let mut folders = ["OWD", "HOME"].into_iter().filter_map(std::env::var_os).map(PathBuf::from);
        command.current_dir(folders.find(|folder| folder.is_dir()).unwrap_or_else(|| PathBuf::from("/")));
    }
    command
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_out_what_an_app_image_has_added() {
        let all = [
            ("PATH", "/tmp/.mount_a/usr/bin/:/tmp/.mount_a/bin/:/opt/my tools::/usr/bin:"),
            ("XDG_DATA_DIRS", "/tmp/.mount_a/usr/share/:/tmp/.mount_a/usr/share:/usr/share:/usr/local/share:/usr/share"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib/:"),
            ("GTK_PATH", "/tmp/.mount_a/usr/lib/gtk-3.0"),
            ("PYTHONPATH", "/tmp/.mount_ab/python"),
            ("GDK_BACKEND", "x11"),
            ("APPIMAGE", "/home/me/GoodVibes.AppImage"),
            ("HOME", "/home/me"),
        ]
        .map(|(name, value)| (OsString::from(name), OsString::from(value)));
        let changes = changes_outside(all.into_iter(), &[PathBuf::from("/tmp/.mount_a")]);
        let now = |name: &str| changes.get(OsStr::new(name)).map(|value| value.as_deref().and_then(OsStr::to_str));
        assert_eq!(now("PATH"), Some(Some("/opt/my tools::/usr/bin:")));
        assert_eq!(now("XDG_DATA_DIRS"), Some(Some("/usr/local/share:/usr/share")));
        for gone in ["LD_LIBRARY_PATH", "GTK_PATH", "GDK_BACKEND", "APPIMAGE"] {
            assert_eq!(now(gone), Some(None), "{gone}");
        }
        for own in ["PYTHONPATH", "HOME"] {
            assert_eq!(now(own), None, "{own} stays as it is");
        }
    }
}
