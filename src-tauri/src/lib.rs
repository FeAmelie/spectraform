pub mod build_info;
pub mod commands;
pub mod diagnostics {
    pub mod log_writer;
}
pub mod export;
pub mod security;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if build_info::run_headless_smoke_if_requested() {
        return;
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::local_asset_chunk::LocalAssetChunkConfig::default())
        .manage(commands::local_selection::LocalSelectionRegistry::default())
        .setup(|app| {
            app.manage(commands::local_selection::TrustedDialogState::native(
                app.handle().clone(),
            ));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::foundation::foundation_status,
            commands::foundation::set_fullscreen,
            commands::local_asset_chunk::read_local_asset_chunk_command,
            commands::local_selection::register_local_selection,
            commands::project::load_project_snapshot
        ])
        .run(tauri::generate_context!())
        .expect("Spectraform desktop runtime failed");
}
