fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "discover_daemon",
            "get_desktop_info",
            "open_external_url",
            "send_notification",
            "load_window_state",
            "save_window_state",
            "open_new_window",
            "open_deep_link",
            "take_pending_deep_link",
            "start_local_daemon",
            "get_daemon_boot_diagnostics",
            "restart_local_daemon",
            "list_desktop_hosts",
            "save_desktop_host",
            "switch_desktop_host",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
