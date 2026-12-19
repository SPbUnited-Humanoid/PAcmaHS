#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_update;
#[cfg(unix)]
mod automation_api;
mod demo_deploy;
mod demo_repo;
mod demo_run;
mod dualsense;
mod k1_audio;
mod k1_bootstrap;
mod k1_credentials;
mod k1_motion;
mod k1_sim;

static K1_CONNECTION_OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
mod layout_export;
mod layout_menu;

use dualsense::{DualSense, Sample};
use pacmahs::k1::{ConnectRequest, K1Core, K1Snapshot, RobotBindings, RobotChoice};
use std::path::PathBuf;
use tauri::{Manager, RunEvent, State};

#[tauri::command(async)]
fn k1_get_snapshot(core: State<'_, K1Core>) -> K1Snapshot {
    core.ui_snapshot()
}

#[tauri::command]
async fn k1_next_simulator_camera(
    core: State<'_, K1Core>,
    session_id: u64,
    after: Option<u64>,
) -> Result<pacmahs::k1::CameraPoll, ()> {
    Ok(core.next_simulator_camera(session_id, after).await)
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
    core.ui_snapshot()
}

fn k1_profile_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("k1-bindings.json"))
        .map_err(|_| "Не удалось определить папку профилей K1.".into())
}

fn packaged_k1_reader() -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|_| "Не найден путь к PAcmaHS.")?;
    Ok(executable.with_file_name(if cfg!(target_os = "windows") {
        "pacmahs-k1-sdk-reader.exe"
    } else {
        "pacmahs-k1-sdk-reader"
    }))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct K1Choices {
    profiles: Vec<RobotChoice>,
    reader_available: bool,
}

#[tauri::command(async)]
fn k1_list_profiles(app: tauri::AppHandle) -> Result<K1Choices, String> {
    let path = k1_profile_path(&app)?;
    let profiles = RobotBindings::load(&path)
        .map_err(|_| "Файл k1-bindings.json не читается или содержит неверные привязки.")?;
    Ok(K1Choices {
        profiles: profiles.choices(),
        reader_available: packaged_k1_reader()?.is_file() || profiles.has_studio_profiles(),
    })
}

#[tauri::command(async)]
fn k1_add_profile(
    app: tauri::AppHandle,
    label: String,
    address: String,
) -> Result<RobotChoice, String> {
    RobotBindings::add_studio_profile(&k1_profile_path(&app)?, &label, &address)
        .map_err(str::to_string)
}

#[tauri::command(async)]
fn k1_rename_profile(
    app: tauri::AppHandle,
    core: State<'_, K1Core>,
    robot_id: String,
    label: String,
) -> Result<RobotChoice, String> {
    let choice = RobotBindings::rename_profile(&k1_profile_path(&app)?, &robot_id, &label)?;
    core.rename_selected(&robot_id, choice.clone());
    Ok(choice)
}

#[tauri::command]
async fn k1_remove_profile(
    app: tauri::AppHandle,
    core: State<'_, K1Core>,
    robot_id: String,
) -> Result<(), String> {
    let _operation = K1_CONNECTION_OPERATION
        .try_lock()
        .map_err(|_| "Дождись завершения подключения K1.")?;
    let path = k1_profile_path(&app)?;
    let address = RobotBindings::load(&path)
        .ok()
        .and_then(|r| r.studio_bridge_ipv4(&robot_id));
    RobotBindings::remove_profile(&path, &robot_id)?;
    if core.snapshot().profile.is_some_and(|p| p.id == robot_id) {
        core.disconnect();
    }
    if let Some(address) = address {
        k1_credentials::remove(format!("{robot_id}@{address}")).await;
    }
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum SerialRead {
    Deferred,
    Unavailable,
    Verified { serial: String },
    Mismatch,
}

#[tauri::command]
async fn k1_read_serial(
    app: tauri::AppHandle,
    core: State<'_, K1Core>,
    robot_id: String,
) -> Result<SerialRead, String> {
    let path = k1_profile_path(&app)?;
    let Some((ip, generation)) = core.connected_studio_bridge(&robot_id) else {
        return Ok(SerialRead::Unavailable);
    };
    static READING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let Ok(_lock) = READING.try_lock() else {
        return Ok(SerialRead::Deferred);
    };
    let found = tokio::task::spawn_blocking(move || pacmahs::k1::read_studio_serial(ip))
        .await
        .ok()
        .flatten();
    let Some(serial) = found else {
        return Ok(SerialRead::Unavailable);
    };
    // Do not race profile edits or another pinned connection while persisting
    // identity. Never block a switch on the network serial probe above.
    let Ok(_operation) = K1_CONNECTION_OPERATION.try_lock() else {
        return Ok(SerialRead::Deferred);
    };
    if core.selected_bridge(&robot_id) != Some((ip, generation)) {
        return Ok(SerialRead::Deferred);
    }
    let bindings = RobotBindings::load(&path)?;
    if bindings.studio_bridge_ipv4(&robot_id) != Some(ip) {
        return Ok(SerialRead::Unavailable);
    }
    let old = bindings
        .choices()
        .into_iter()
        .find(|profile| profile.id == robot_id)
        .and_then(|profile| profile.serial_number);
    if let Some(old) = old {
        if old != serial {
            return Ok(
                if core.disconnect_studio_bridge(&robot_id, (ip, generation)) {
                    SerialRead::Mismatch
                } else {
                    SerialRead::Deferred
                },
            );
        }
    } else {
        RobotBindings::record_serial(&path, &robot_id, ip, &serial)?;
    }
    Ok(SerialRead::Verified { serial })
}

#[tauri::command]
async fn k1_connect_pinned(
    app: tauri::AppHandle,
    core: State<'_, K1Core>,
    updates: State<'_, app_update::Updates>,
    robot_id: String,
    ssh: Option<k1_credentials::SshRequest>,
) -> Result<K1Snapshot, k1_credentials::ConnectError> {
    use k1_credentials::{ConnectError, SshRequest};
    let path = k1_profile_path(&app)?;
    let _operation = K1_CONNECTION_OPERATION
        .try_lock()
        .map_err(|_| "Дождись завершения команды K1.")?;
    if let Some(ssh) = ssh {
        if !updates
            .installing
            .lock()
            .is_ok_and(|installing| !*installing)
        {
            return Err("Дождись завершения обновления приложения.".into());
        }
        let ip = RobotBindings::load(&path)
            .ok()
            .and_then(|profiles| profiles.studio_bridge_ipv4(&robot_id))
            .ok_or("Запуск мостов доступен только для локального профиля K1.")?;
        let key = format!("{robot_id}@{ip}");
        let (credentials, save) = match ssh {
            SshRequest::Saved => (k1_credentials::load(key.clone()).await?, false),
            SshRequest::Password { username, password } => {
                (k1_credentials::Credentials::new(username, password)?, true)
            }
        };
        let known_hosts = app
            .path()
            .home_dir()
            .map_err(|_| "Не удалось найти known_hosts.")?
            .join(".ssh")
            .join("known_hosts");
        k1_bootstrap::start(
            ip,
            known_hosts,
            &credentials.username,
            credentials.secret_copy(),
        )
        .await
        .map_err(|error| {
            if error == k1_bootstrap::BAD_PASSWORD {
                ConnectError::credentials(credentials.username.clone(), error)
            } else {
                error.into()
            }
        })?;
        let snapshot = {
            let gate = updates
                .installing
                .lock()
                .map_err(|_| "Не удалось проверить состояние обновления.")?;
            if *gate {
                return Err("Дождись завершения обновления приложения.".into());
            }
            core.connect_pinned(&robot_id, || {
                let profiles =
                    RobotBindings::load(&path).map_err(|_| "Не удалось перечитать профиль K1.")?;
                if profiles.studio_bridge_ipv4(&robot_id) != Some(ip) {
                    return Err("Профиль K1 изменился во время подготовки.".into());
                }
                Ok((profiles, packaged_k1_reader()?))
            })?
        };
        let pin = core
            .selected_bridge(&robot_id)
            .ok_or("Не удалось начать чтение телеметрии K1.")?;
        let mut next = snapshot;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(6);
        loop {
            if core.selected_bridge(&robot_id) != Some(pin) {
                return Err("Подключение K1 прервалось до получения телеметрии.".into());
            }
            if next.connection.status == pacmahs::k1::ConnectionStatus::Connected
                && next.stock_preview_at_ms.is_none()
            {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                core.disconnect();
                return Err(
                    "Мост не прислал свежую телеметрию K1. Проверь соединение и попробуй снова."
                        .into(),
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            next = core.snapshot();
        }
        let saved = !save || k1_credentials::save(key, credentials).await;
        next = core.snapshot();
        if core.selected_bridge(&robot_id) != Some(pin)
            || next.connection.status != pacmahs::k1::ConnectionStatus::Connected
            || next.stock_preview_at_ms.is_some()
        {
            return Err("Подключение K1 прервалось.".into());
        }
        if !saved {
            next.credential_warning =
                Some("K1 подключён, но системное хранилище не сохранило пароль.");
        }
        Ok(next)
    } else {
        let gate = updates
            .installing
            .lock()
            .map_err(|_| "Не удалось проверить состояние обновления.")?;
        if *gate {
            return Err("Дождись завершения обновления приложения.".into());
        }
        let next = core.connect_pinned(&robot_id, || {
            let profiles = RobotBindings::load(&path)
                .map_err(|_| "Файл k1-bindings.json не читается или содержит неверные привязки.")?;
            Ok((profiles, packaged_k1_reader()?))
        })?;
        Ok(next)
    }
}

#[tauri::command]
async fn k1_read_agents(
    app: tauri::AppHandle,
    robot_id: String,
) -> Result<pacmahs::k1_agent_mgr::AgentInventory, String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static READING: AtomicBool = AtomicBool::new(false);
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            READING.store(false, Ordering::Release);
        }
    }

    let path = k1_profile_path(&app)?;
    let address = || {
        RobotBindings::load(&path)
            .ok()
            .and_then(|bindings| bindings.studio_bridge_ipv4(&robot_id))
            .ok_or_else(|| "Для чтения агентов нужен локальный профиль K1.".to_string())
    };
    let ip = address()?;
    if READING.swap(true, Ordering::Acquire) {
        return Err("Список агентов уже считывается.".into());
    }
    let _guard = Guard;
    let inventory = pacmahs::k1_agent_mgr::read_agents(ip)
        .await
        .map_err(|error| error.to_string())?;
    if address()? != ip {
        return Err("Профиль K1 изменился во время чтения.".into());
    }
    Ok(inventory)
}

#[tauri::command]
async fn k1_audio(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    core: State<'_, K1Core>,
    robot_id: String,
    action: k1_audio::Action,
    ssh: Option<k1_credentials::SshRequest>,
    operation_id: Option<String>,
) -> Result<k1_audio::AudioState, k1_audio::AudioError> {
    use k1_audio::AudioError;
    use k1_credentials::{Credentials, SshRequest};
    use tauri::Emitter;
    static AUDIO_OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let disconnected = || AudioError::connection("Подключи физического Booster K1.");
    if window.label() != "main" {
        return Err(disconnected());
    }
    let _operation = AUDIO_OPERATION
        .try_lock()
        .map_err(|_| AudioError::request("Дождись завершения команды звука."))?;
    let pin = core
        .connected_studio_bridge(&robot_id)
        .ok_or_else(disconnected)?;
    let (ip, _) = pin;
    let key = format!("{robot_id}@{ip}");
    let (credentials, save) = match ssh.unwrap_or(SshRequest::Saved) {
        SshRequest::Saved => (k1_credentials::load(key.clone()).await?, false),
        SshRequest::Password { username, password } => {
            (Credentials::new(username, password)?, true)
        }
    };
    let known_hosts = app
        .path()
        .home_dir()
        .map_err(|_| AudioError::connection("Не удалось найти known_hosts."))?
        .join(".ssh")
        .join("known_hosts");
    if core.connected_studio_bridge(&robot_id) != Some(pin) {
        return Err(disconnected());
    }
    // A lengthy upload or install is tied to this physical connection only.
    // Disconnecting aborts the channel; we never retry a write automatically.
    if operation_id.as_ref().is_some_and(|id| {
        id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    }) {
        return Err(AudioError::request("Некорректный идентификатор передачи."));
    }
    let progress = |event: k1_audio::TransferProgress| {
        if let Some(operation_id) = &operation_id {
            let _ = window.emit(
                "k1-audio-progress",
                serde_json::json!({
                    "robotId": robot_id, "operationId": operation_id,
                    "stage": event.stage, "received": event.received, "total": event.total,
                }),
            );
        }
    };
    let result = tokio::select! {
        result = k1_audio::run(ip, known_hosts, &credentials, action, progress) => result,
        _ = async {
            while core.selected_bridge(&robot_id) == Some(pin) {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        } => return Err(disconnected()),
    };
    if core.connected_studio_bridge(&robot_id) != Some(pin) {
        return Err(disconnected());
    }
    if save
        && (result.is_ok()
            || matches!(
                &result,
                Err(AudioError::NotInstalled { .. } | AudioError::VersionMismatch { .. })
            ))
    {
        let _ = k1_credentials::save(key, credentials).await;
    }
    result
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

fn reset_reader_on_page_load(core: &K1Core, label: &str, phase: tauri::webview::PageLoadEvent) {
    if label == "main" && matches!(phase, tauri::webview::PageLoadEvent::Started) {
        core.disconnect();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(app_update::Updates::default())
        .manage(K1Core::default())
        .manage(k1_motion::Motion::default())
        .manage(k1_sim::Simulator::default())
        .manage(DualSense::default())
        // A reloaded/replaced renderer has lost its source identity and poll timer.
        // Do not keep a subscriber running behind a UI that starts disconnected.
        .on_page_load(|view, load| {
            reset_reader_on_page_load(&view.state::<K1Core>(), view.label(), load.event());
            if view.label() == "main" && matches!(load.event(), tauri::webview::PageLoadEvent::Started) {
                view.state::<k1_sim::Simulator>().stop();
                k1_sim::scene::close_views(view.app_handle());
            }
        })
        .setup(|app| {
            if app.config().plugins.0.contains_key("updater") {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            layout_menu::install(app)?;
            app.state::<DualSense>().start();
            #[cfg(unix)]
            automation_api::setup(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| {
            layout_menu::dispatch(app, event.id().as_ref());
            app_update::dispatch(app, event.id().as_ref());
        })
        .invoke_handler(k1_sim::scene::scoped(tauri::generate_handler![
            k1_sim::scene::k1_open_simulator_3d,
            k1_sim::scene::k1_simulator_3d_session,
            k1_sim::k1_sim_start,
            k1_sim::k1_sim_status,
            k1_sim::k1_sim_stop,
            k1_sim::k1_sim_request,
            demo_repo::demo_repo_catalog,
            demo_repo::demo_repo_history,
            demo_repo::demo_repo_prepare,
            demo_repo::demo_repo_open_vscode,
            demo_run::demo_run_status,
            demo_run::demo_run_start,
            demo_run::demo_run_stop,
            k1_get_snapshot,
            k1_next_simulator_camera,
            k1_connect,
            k1_disconnect,
            k1_list_profiles,
            k1_connect_pinned,
            k1_add_profile,
            k1_rename_profile,
            k1_remove_profile,
            k1_read_serial,
            k1_read_agents,
            k1_audio,
            k1_motion::k1_motion_open,
            k1_motion::k1_motion_exchange,
            k1_motion::k1_motion_close,
            export_layout_backup,
            layout_menu::sync_layout_menu,
            dualsense_snapshot,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::cancel_app_update_download,
            app_update::install_app_update,
            app_update::open_update_notes
        ]))
        .build(tauri::generate_context!())
        .expect("failed to build PAcmaHS")
        .run(|app, event| {
            let main_closed = matches!(&event, RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == "main");
            if main_closed {
                k1_sim::scene::close_views(app);
            }
            if main_closed || matches!(event, RunEvent::Exit) {
                #[cfg(unix)]
                automation_api::shutdown(app);
                app.state::<k1_sim::Simulator>().shutdown();
                app.state::<K1Core>().disconnect();
            }
        });
}

#[cfg(test)]
mod session_lifecycle_tests {
    use super::*;
    use pacmahs::k1::ConnectionStatus;
    use tauri::webview::PageLoadEvent;

    #[test]
    fn only_a_new_main_renderer_drops_the_old_session() {
        let core = K1Core::default();
        core.connect_from_ui(ConnectRequest::Demo {});
        reset_reader_on_page_load(&core, "other", PageLoadEvent::Started);
        reset_reader_on_page_load(&core, "main", PageLoadEvent::Finished);
        assert_eq!(core.snapshot().connection.status, ConnectionStatus::Demo);
        reset_reader_on_page_load(&core, "main", PageLoadEvent::Started);
        assert_eq!(
            core.snapshot().connection.status,
            ConnectionStatus::Disconnected
        );
    }
}
