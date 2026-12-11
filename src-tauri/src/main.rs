#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod gamepad;
mod layout_export;
mod layout_menu;

use gamepad::{GamepadInput, GamepadSample};
use pacmahs::k1::{ConnectRequest, K1Core, K1Snapshot};
use tauri::{Manager, RunEvent, State};

#[tauri::command(async)]
fn gamepad_sample(input: State<'_, GamepadInput>) -> GamepadSample {
    input.sample()
}

#[tauri::command(async)]
fn k1_get_snapshot(core: State<'_, K1Core>) -> K1Snapshot {
    core.snapshot()
}

#[tauri::command(async)]
fn k1_connect(core: State<'_, K1Core>, request: ConnectRequest) -> K1Snapshot {
    core.connect_from_ui(request)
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

fn main() {
    tauri::Builder::default()
        .manage(GamepadInput::start())
        .manage(K1Core::default())
        .setup(|app| Ok(layout_menu::install(app)?))
        .on_menu_event(|app, event| layout_menu::dispatch(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            gamepad_sample,
            k1_get_snapshot,
            k1_connect,
            k1_disconnect,
            export_layout_backup,
            layout_menu::sync_layout_menu
        ])
        .build(tauri::generate_context!())
        .expect("failed to build PAcmaHS")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<K1Core>().disconnect();
            }
        });
}
