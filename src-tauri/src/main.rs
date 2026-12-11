#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_update;
mod dualsense;
mod layout_export;
mod layout_menu;

use dualsense::{DualSense, Sample};
use pacmahs::k1::{ConnectRequest, K1Core, K1Snapshot};
use tauri::{Manager, RunEvent, State};

#[tauri::command(async)]
fn k1_get_snapshot(core: State<'_, K1Core>) -> K1Snapshot {
    core.snapshot()
}

#[tauri::command(async)]
fn k1_connect(
    core: State<'_, K1Core>,
    updates: State<'_, app_update::Updates>,
    request: ConnectRequest,
) -> K1Snapshot {
    let gate = updates.installing.lock();
    if let Ok(installing) = gate
        && !*installing
    {
        return core.connect_from_ui(request);
    }
    core.snapshot()
}

#[tauri::command(async)]
fn k1_disconnect(core: State<'_, K1Core>) -> K1Snapshot {
    core.disconnect()
}

#[tauri::command(async)]
fn export_layout_backup(
    app: tauri::AppHandle,
    contents: String,
    recovery: bool,
) -> Result<String, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    layout_export::write_backup(&dir, &contents, recovery)
        .map(|p| p.display().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn dualsense_snapshot(input: State<'_, DualSense>) -> Option<Sample> {
    input.snapshot()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(app_update::Updates::default())
        .manage(K1Core::default())
        .manage(DualSense::default())
        .setup(|app| {
            if app.config().plugins.0.contains_key("updater") {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            layout_menu::install(app)?;
            app_update::install_menu(app)?;
            app.state::<DualSense>().start();
            Ok(())
        })
        .on_menu_event(|app, event| {
            layout_menu::dispatch(app, event.id().as_ref());
            app_update::dispatch(app, event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            k1_get_snapshot,
            k1_connect,
            k1_disconnect,
            export_layout_backup,
            layout_menu::sync_layout_menu,
            dualsense_snapshot,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::install_app_update,
            app_update::open_update_notes
        ])
        .build(tauri::generate_context!())
        .expect("failed to build PAcmaHS")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<K1Core>().disconnect();
            }
        });
}
