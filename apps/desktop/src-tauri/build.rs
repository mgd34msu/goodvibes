fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "discover_daemon",
            "get_desktop_info",
            "open_external_url",
            "send_notification",
            "open_new_window",
            "open_deep_link",
            "take_pending_deep_link",
            "start_local_daemon",
            "get_daemon_boot_diagnostics",
            "restart_local_daemon",
            "start_without_secrets",
            "list_desktop_hosts",
            "save_desktop_host",
            "remove_desktop_host",
            "show_desktop_host",
            "open_preview_window",
            "close_preview_window",
            "capture_desktop_screenshot",
            "transcribe_desktop_speech",
            "end_desktop_speech",
            "kept_dictations",
            "write_down_dictation",
            "stop_writing_dictation",
            "discard_dictation",
            "save_file_piece",
            "reveal_in_file_manager",
            "open_workspace_file",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
