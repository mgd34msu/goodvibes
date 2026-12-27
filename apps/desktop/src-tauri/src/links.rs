//! Has the system open addresses that begin with goodvibes:// in this app. A package that is installed says so itself; an
//! AppImage is only a file, so the app writes the entry for it. The entry names a link to the file, which is set anew when
//! the file lies somewhere else: where there is no desktop environment, xdg-open can't start a file with a blank in its name.
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::hosts::ensure_safe_state_dir;
use crate::outside;

const ENTRY: &str = "goodvibes-links.desktop";
const KIND: &str = "x-scheme-handler/goodvibes";

/// What stands in quotes, and then every value of an entry, each has a backslash of its own.
fn in_value(text: &str) -> String {
    text.replace('\\', r"\\")
}

/// The path of a program for the line that starts it.
fn as_word(path: &str) -> String {
    let path = path.replace('%', "%%");
    if !path.contains(|sign: char| " \"'\\><~|&;$*?#()`".contains(sign)) {
        return path;
    }
    let mut quoted = String::from("\"");
    for sign in path.chars() {
        if matches!(sign, '"' | '`' | '$' | '\\') {
            quoted.push('\\');
        }
        quoted.push(sign);
    }
    in_value(&(quoted + "\""))
}

fn entry_for(program: &Path) -> Option<String> {
    let program = program.to_str().filter(|path| !path.contains(char::is_control))?;
    Some(format!(
        "[Desktop Entry]\nType=Application\nName=GoodVibes\nExec={} %u\nTryExec={}\nNoDisplay=true\nMimeType={KIND};\n",
        as_word(program),
        in_value(program),
    ))
}

fn folder_of_entries() -> Option<PathBuf> {
    let named = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|folder| folder.is_absolute());
    let data = named("XDG_DATA_HOME").or_else(|| Some(named("HOME")?.join(".local/share")))?;
    Some(data.join("applications"))
}

/// A link in the data folder that leads to the file.
fn link_to(file: &Path, state_dir: &Path) -> Option<PathBuf> {
    let link = state_dir.join("cache").join("goodvibes-links");
    if fs::read_link(&link).is_ok_and(|now| now == file) {
        return Some(link);
    }
    let next = link.with_extension(std::process::id().to_string());
    ensure_safe_state_dir(state_dir, "data folder").ok()?;
    fs::create_dir_all(link.parent()?).ok()?;
    std::os::unix::fs::symlink(file, &next).ok()?;
    fs::rename(&next, &link).ok()?;
    Some(link)
}

/// Without an AppImage it does nothing.
pub(crate) fn take_links(state_dir: &Path) {
    let Some((entry, folder)) = outside::own_app_image()
        .and_then(|image| entry_for(&link_to(&image.file, state_dir)?))
        .zip(folder_of_entries())
    else {
        return;
    };
    let place = folder.join(ENTRY);
    if fs::read_to_string(&place).is_ok_and(|now| now == entry) {
        return;
    }
    if fs::create_dir_all(&folder).and_then(|()| fs::write(&place, entry)).is_err() {
        return;
    }
    let is_done = |program: &str, arguments: &[&OsStr]| {
        outside::command(program)
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    };
    if !is_done("update-desktop-database", &[folder.as_os_str()]) {
        is_done("xdg-mime", &["default".as_ref(), ENTRY.as_ref(), KIND.as_ref()]);
    }
}
