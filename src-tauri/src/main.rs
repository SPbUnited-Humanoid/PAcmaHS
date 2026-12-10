#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use pacmahs::k1::{ConnectRequest, K1Core, K1Snapshot};
use tauri::{Manager, RunEvent, State};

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

fn main() {
    tauri::Builder::default()
        .manage(K1Core::default())
        .invoke_handler(tauri::generate_handler![
            k1_get_snapshot,
            k1_connect,
            k1_disconnect
        ])
        .build(tauri::generate_context!())
        .expect("failed to build PAcmaHS")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<K1Core>().disconnect();
            }
        });
}
