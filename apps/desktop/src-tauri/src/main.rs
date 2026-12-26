#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    goodvibes_desktop_lib::answer_without_window();
    goodvibes_desktop_lib::run();
}
