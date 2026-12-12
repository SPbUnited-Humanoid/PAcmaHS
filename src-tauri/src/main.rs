#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_update;
mod dualsense;
mod k1_bootstrap;
mod layout_export;
mod layout_menu;

use dualsense::{DualSense, Sample};
use pacmahs::k1::{ConnectRequest, K1Core, K1Snapshot, RobotBindings, RobotChoice};
use std::path::PathBuf;
use tauri::{Manager, RunEvent, State};

type K1Pin = (std::net::Ipv4Addr, std::time::Instant);
#[derive(Default)]
struct K1Motion(std::sync::Mutex<Option<(K1Pin, std::sync::Arc<k1_bootstrap::MotionPipe>)>>);
const LIVE_COMMANDS_ENABLED: bool = false;
fn require_live_commands() -> Result<(), String> {
    if LIVE_COMMANDS_ENABLED {
        Ok(())
    } else {
        Err("Команды реального K1 отключены. Доступно только чтение.".into())
    }
}
static K1_COMMAND: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
impl K1Motion {
    fn clear(&self) {
        self.0.lock().unwrap().take();
    }
    fn pipe(&self, pin: K1Pin) -> Option<std::sync::Arc<k1_bootstrap::MotionPipe>> {
        self.0
            .lock()
            .ok()?
            .as_ref()
            .filter(|(saved, pipe)| *saved == pin && pipe.is_open())
            .map(|(_, pipe)| pipe.clone())
    }
    fn enrich(&self, core: &K1Core, mut snapshot: K1Snapshot) -> K1Snapshot {
        snapshot.can_set_robot_mode &= LIVE_COMMANDS_ENABLED;
        snapshot.can_run_robot_actions = snapshot.can_set_robot_mode
            && snapshot
                .profile
                .as_ref()
                .and_then(|p| core.command_target(&p.id))
                .and_then(|pin| self.pipe(pin))
                .is_some();
        if snapshot.profile.is_none() {
            self.clear();
        }
        snapshot
    }
}

#[tauri::command(async)]
fn k1_get_snapshot(core: State<'_, K1Core>, motion: State<'_, K1Motion>) -> K1Snapshot {
    motion.enrich(&core, core.snapshot())
}

#[tauri::command(async)]
fn k1_connect(
    core: State<'_, K1Core>,
    motion: State<'_, K1Motion>,
    updates: State<'_, app_update::Updates>,
    request: ConnectRequest,
) -> K1Snapshot {
    let gate = updates.installing.lock();
    if let Ok(installing) = gate
        && !*installing
    {
        motion.clear();
        return core.connect_from_ui(request);
    }
    core.snapshot()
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

#[tauri::command]
async fn k1_connect_pinned(
    app: tauri::AppHandle,
    core: State<'_, K1Core>,
    motion: State<'_, K1Motion>,
    updates: State<'_, app_update::Updates>,
    robot_id: String,
    bridge_password: Option<String>,
) -> Result<K1Snapshot, String> {
    let path = k1_profile_path(&app)?;
    let _operation = K1_COMMAND
        .try_lock()
        .map_err(|_| "Дождись завершения команды K1.")?;
    motion.clear();
    let bootstrap = if let Some(password) = bridge_password {
        use zeroize::Zeroizing;
        let password = Zeroizing::new(password);
        static PREPARING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _preparing = PREPARING
            .try_lock()
            .map_err(|_| "Мосты K1 уже подготавливаются.")?;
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
        let known_hosts = app
            .path()
            .home_dir()
            .map_err(|_| "Не удалось найти known_hosts.")?
            .join(".ssh")
            .join("known_hosts");
        let pipe = k1_bootstrap::start(ip, known_hosts, password).await?;
        Some((ip, pipe))
    } else {
        None
    };
    let gate = updates
        .installing
        .lock()
        .map_err(|_| "Не удалось проверить состояние обновления.")?;
    if *gate {
        return Err("Дождись завершения обновления приложения.".into());
    }
    let bootstrap_ip = bootstrap.as_ref().map(|(ip, _)| *ip);
    let snapshot = core.connect_pinned(&robot_id, || {
        let profiles = RobotBindings::load(&path)
            .map_err(|_| "Файл k1-bindings.json не читается или содержит неверные привязки.")?;
        if bootstrap_ip.is_some() && profiles.studio_bridge_ipv4(&robot_id) != bootstrap_ip {
            return Err("Профиль K1 изменился во время подготовки.".into());
        }
        Ok((profiles, packaged_k1_reader()?))
    })?;
    if let Some((ip, pipe)) = bootstrap
        && let Some(pin) = core.selected_bridge(&robot_id)
        && pin.0 == ip
    {
        *motion.0.lock().unwrap() = Some((pin, std::sync::Arc::new(pipe)));
    }
    Ok(motion.enrich(&core, snapshot))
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
async fn k1_set_mode(
    core: State<'_, K1Core>,
    updates: State<'_, app_update::Updates>,
    robot_id: String,
    mode: pacmahs::k1_agent_mgr::RobotMode,
) -> Result<(), String> {
    require_live_commands()?;
    let _pending = K1_COMMAND
        .try_lock()
        .map_err(|_| "Предыдущая команда ещё выполняется.")?;
    let (ip, session) = core
        .command_target(&robot_id)
        .ok_or("Сначала подключись к этому K1 через штатный профиль.")?;
    let still_selected = || {
        updates
            .installing
            .lock()
            .is_ok_and(|installing| !*installing)
            && core.command_target(&robot_id) == Some((ip, session))
    };
    if !still_selected() {
        return Err("Подключение изменилось или идёт обновление.".into());
    }
    pacmahs::k1_agent_mgr::set_mode(ip, mode, still_selected).await
        .map_err(|error| format!("K1 не подтвердил команду: {error}. Проверь фактический режим; автоматически не повторяю."))
}

#[tauri::command]
async fn k1_robot_action(
    core: State<'_, K1Core>,
    motion: State<'_, K1Motion>,
    updates: State<'_, app_update::Updates>,
    robot_id: String,
    action: k1_bootstrap::MotionAction,
) -> Result<(), String> {
    require_live_commands()?;
    let _pending = K1_COMMAND
        .try_lock()
        .map_err(|_| "Предыдущая команда ещё выполняется.")?;
    let pin = core.command_target(&robot_id).ok_or("K1 не подключён.")?;
    let pipe = motion
        .pipe(pin)
        .ok_or("Переподключись через подготовку мостов по SSH.")?;
    let still_selected = || {
        updates
            .installing
            .lock()
            .is_ok_and(|installing| !*installing)
            && core.command_target(&robot_id) == Some(pin)
            && motion.pipe(pin).is_some()
    };
    if !still_selected() {
        return Err("Подключение изменилось или идёт обновление.".into());
    }
    pipe.run_action(action, still_selected)
        .await
        .map_err(str::to_string)
}

#[tauri::command]
async fn k1_turn_head(
    core: State<'_, K1Core>,
    motion: State<'_, K1Motion>,
    updates: State<'_, app_update::Updates>,
    robot_id: String,
    pitch: f64,
    yaw: f64,
) -> Result<(), String> {
    require_live_commands()?;
    use std::time::{Duration, Instant};
    static LAST: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
    let _pending = K1_COMMAND
        .try_lock()
        .map_err(|_| "Другая команда K1 ещё выполняется.")?;
    let pin = core.command_target(&robot_id).ok_or("K1 не подключён.")?;
    let pipe = motion
        .pipe(pin)
        .ok_or("Переподключись через подготовку мостов по SSH.")?;
    {
        let mut last = LAST
            .lock()
            .map_err(|_| "Не удалось проверить частоту команд.")?;
        let now = Instant::now();
        if last.is_some_and(|then| now.duration_since(then) < Duration::from_millis(95)) {
            return Err("Слишком частые команды поворота головы.".into());
        }
        *last = Some(now);
    }
    let still_selected = || {
        updates
            .installing
            .lock()
            .is_ok_and(|installing| !*installing)
            && core.command_target(&robot_id) == Some(pin)
            && motion.pipe(pin).is_some()
    };
    if !still_selected() {
        return Err("Подключение изменилось или идёт обновление.".into());
    }
    pipe.turn_head(pitch, yaw, still_selected)
        .await
        .map_err(str::to_string)
}

#[tauri::command(async)]
fn k1_disconnect(core: State<'_, K1Core>, motion: State<'_, K1Motion>) -> K1Snapshot {
    motion.clear();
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
        .manage(K1Motion::default())
        .manage(DualSense::default())
        // A reloaded/replaced renderer has lost its source identity and poll timer.
        // Do not keep a subscriber running behind a UI that starts disconnected.
        .on_page_load(|view, load| {
            if view.label() == "main"
                && matches!(load.event(), tauri::webview::PageLoadEvent::Started)
            {
                view.state::<K1Motion>().clear();
            }
            reset_reader_on_page_load(&view.state::<K1Core>(), view.label(), load.event());
        })
        .setup(|app| {
            if app.config().plugins.0.contains_key("updater") {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            layout_menu::install(app)?;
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
            k1_list_profiles,
            k1_connect_pinned,
            k1_read_agents,
            k1_set_mode,
            k1_robot_action,
            k1_turn_head,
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

#[cfg(test)]
#[test]
fn rejects_live_commands_after_field_incident() {
    assert!(require_live_commands().is_err());
}
