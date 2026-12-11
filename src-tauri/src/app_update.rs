use std::sync::Mutex;
use std::time::{Duration, Instant};

use pacmahs::k1::{ConnectionStatus, K1Core};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, async_runtime};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Update, UpdaterExt};

const RELEASES: &str = "https://github.com/SPbUnited-Humanoid/PAcmaHS/releases";
const CHECK_MENU: &str = "check-app-update";
const UPDATES_NOT_CONFIGURED: &str = "Эта сборка не настроена для автоматических обновлений.";

#[derive(Default)]
pub struct Updates {
    candidate: async_runtime::Mutex<Candidate>,
    // A native connection request and the decision to begin installing are serialized.
    pub installing: Mutex<bool>,
}

#[derive(Default)]
struct Candidate {
    update: Option<Update>,
    bytes: Option<Vec<u8>>,
    notified: Option<String>,
}

#[derive(Serialize)]
pub struct Version {
    current: String,
    version: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    received: u64,
    total: Option<u64>,
    bytes_per_second: Option<u64>,
}

pub fn install_menu(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, Submenu};
    let menu = app.menu().expect("application menu installed");
    let help = Submenu::new(app, "Обновления", true)?;
    help.append(&MenuItem::with_id(
        app,
        CHECK_MENU,
        "Проверить обновления…",
        true,
        None::<&str>,
    )?)?;
    menu.append(&help)?;
    Ok(())
}

pub fn dispatch(app: &AppHandle, id: &str) {
    if id == CHECK_MENU {
        let _ = app.emit_to("main", "app-update-check", ());
    }
}

fn permitted_location() -> bool {
    if cfg!(target_os = "macos") {
        return !std::env::current_exe()
            .map(|path| path.starts_with("/Volumes"))
            .unwrap_or(true);
    }
    true
}

fn valid_release(update: &Update) -> bool {
    let path = format!(
        "/SPbUnited-Humanoid/PAcmaHS/releases/download/v{}/",
        update.version
    );
    !update.version.contains('-')
        && update.download_url.scheme() == "https"
        && update.download_url.host_str() == Some("github.com")
        && update.download_url.path().starts_with(&path)
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    state: State<'_, Updates>,
) -> Result<Option<Version>, String> {
    if tauri::is_dev() || app.config().plugins.0.get("updater").is_none() {
        return Err(UPDATES_NOT_CONFIGURED.into());
    }
    let mut candidate = state.candidate.lock().await;
    if candidate.bytes.is_none() {
        let builder = app.updater_builder().timeout(Duration::from_secs(15));
        let result = builder
            .build()
            .map_err(|_| UPDATES_NOT_CONFIGURED.to_owned())?
            .check()
            .await
            .map_err(|_| "Не удалось проверить обновления. Попробуй ещё раз.".to_owned())?;
        if result.as_ref().is_some_and(|update| !valid_release(update)) {
            return Err("Обновление не прошло проверку источника.".into());
        }
        candidate.update = result;
    }
    let Some(update) = candidate.update.as_ref() else {
        return Ok(None);
    };
    let next = Version {
        current: update.current_version.clone(),
        version: update.version.clone(),
    };
    if candidate.notified.as_ref() != Some(&next.version) {
        candidate.notified = Some(next.version.clone());
        let _ = app
            .notification()
            .builder()
            .title("Доступно обновление PAcmaHS")
            .body(format!("{} → {}", next.current, next.version))
            .show();
    }
    Ok(Some(next))
}

#[tauri::command]
pub async fn open_update_notes(state: State<'_, Updates>) -> Result<(), String> {
    let candidate = state.candidate.lock().await;
    let update = candidate
        .update
        .as_ref()
        .ok_or("Сначала проверь обновления.")?;
    tauri_plugin_opener::open_url(format!("{RELEASES}/tag/v{}", update.version), None::<&str>)
        .map_err(|_| "Не удалось открыть список изменений.".into())
}

#[tauri::command]
pub async fn download_app_update(app: AppHandle, state: State<'_, Updates>) -> Result<(), String> {
    let mut candidate = state.candidate.lock().await;
    if candidate.bytes.is_some() {
        return Ok(());
    }
    let update = candidate
        .update
        .as_ref()
        .ok_or("Сначала проверь обновления.")?;
    let mut received = 0u64;
    let mut sample_started = Instant::now();
    let mut sample_received = 0u64;
    let mut last_rate = None;
    let mut first_chunk = true;
    let bytes = update
        .download(
            |size, total| {
                received = received.saturating_add(size as u64);
                let elapsed = sample_started.elapsed();
                let measured = elapsed >= Duration::from_millis(250);
                let done = total.is_some_and(|total| received >= total);
                if measured {
                    last_rate = Some(
                        ((received - sample_received) as f64 / elapsed.as_secs_f64()).round()
                            as u64,
                    );
                    sample_started = Instant::now();
                    sample_received = received;
                }
                if first_chunk || measured || done {
                    first_chunk = false;
                    let _ = app.emit_to(
                        "main",
                        "app-update-progress",
                        Progress {
                            received,
                            total,
                            bytes_per_second: last_rate,
                        },
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|_| "Не удалось скачать или проверить подпись обновления.".to_owned())?;
    candidate.bytes = Some(bytes);
    Ok(())
}

#[tauri::command]
pub async fn install_app_update(app: AppHandle, state: State<'_, Updates>) -> Result<(), String> {
    if !permitted_location() {
        return Err("Сначала перенеси PAcmaHS из образа DMG в «Программы».".into());
    }
    let candidate = state.candidate.lock().await;
    let Some((update, bytes)) = candidate.update.as_ref().zip(candidate.bytes.as_ref()) else {
        return Err("Сначала скачай обновление.".into());
    };
    {
        let mut installing = state
            .installing
            .lock()
            .map_err(|_| "Не удалось начать установку.")?;
        if *installing {
            return Err("Установка уже запущена.".into());
        }
        let status = app.state::<K1Core>().snapshot().connection.status;
        if matches!(
            status,
            ConnectionStatus::Connected | ConnectionStatus::Connecting
        ) {
            return Err("Отключись от робота перед установкой.".into());
        }
        *installing = true;
    }
    if update.install(bytes).is_err() {
        if let Ok(mut installing) = state.installing.lock() {
            *installing = false;
        }
        return Err(
            "Не удалось установить обновление. Проверь права на установку и повтори.".into(),
        );
    }
    // The Windows updater exits and its installer handles relaunch.
    #[cfg(not(target_os = "windows"))]
    app.restart();
    #[cfg(target_os = "windows")]
    Ok(())
}
