use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use pacmahs::k1::{ConnectionStatus, K1Core};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, async_runtime};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::{oneshot, watch};

const RELEASES: &str = "https://github.com/SPbUnited-Humanoid/PAcmaHS/releases";
pub const CHECK_MENU: &str = "check-app-update";
const DOWNLOAD_IDLE: Duration = Duration::from_secs(20);
const DOWNLOAD_STALLED: &str = "Загрузка не отвечает. Попробуй ещё раз.";
const DOWNLOAD_FAILED: &str = "Не удалось скачать или проверить подпись обновления.";
const UPDATES_NOT_CONFIGURED: &str = "Эта сборка не настроена для автоматических обновлений.";

#[derive(Default)]
pub struct Updates {
    candidate: async_runtime::Mutex<Candidate>,
    checking: async_runtime::Mutex<()>,
    // A native connection request and the decision to begin installing are serialized.
    pub installing: Mutex<bool>,
}

#[derive(Default)]
struct Candidate {
    update: Option<Update>,
    bytes: Option<Vec<u8>>,
    notified: Option<String>,
    download: Option<Download>,
}

struct Download {
    id: String,
    cancel: Option<oneshot::Sender<()>>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadOutcome {
    Downloaded,
    Cancelled,
}

#[derive(Serialize)]
pub struct Version {
    current: String,
    version: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    download_id: String,
    received: u64,
    total: Option<u64>,
    bytes_per_second: Option<u64>,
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
    let _check = state.checking.lock().await;
    let refresh = {
        let candidate = state.candidate.lock().await;
        candidate.bytes.is_none() && candidate.download.is_none()
    };
    if refresh {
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
        let mut candidate = state.candidate.lock().await;
        if candidate.bytes.is_none() && candidate.download.is_none() {
            candidate.update = result;
        }
    }
    let mut candidate = state.candidate.lock().await;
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
    let version = state
        .candidate
        .lock()
        .await
        .update
        .as_ref()
        .ok_or("Сначала проверь обновления.")?
        .version
        .clone();
    tauri_plugin_opener::open_url(format!("{RELEASES}/tag/v{version}"), None::<&str>)
        .map_err(|_| "Не удалось открыть список изменений.".into())
}

async fn wait_for_download<F, T, E>(
    transfer: F,
    mut activity: watch::Receiver<()>,
    cancelled: oneshot::Receiver<()>,
    idle: Duration,
) -> Result<Option<T>, &'static str>
where
    F: Future<Output = Result<T, E>>,
{
    let stall = async move {
        while let Ok(Ok(())) = tokio::time::timeout(idle, activity.changed()).await {}
    };
    tokio::select! {
        biased;
        _ = cancelled => Ok(None),
        result = transfer => result.map(Some).map_err(|_| DOWNLOAD_FAILED),
        _ = stall => Err(DOWNLOAD_STALLED),
    }
}

#[tauri::command]
pub async fn cancel_app_update_download(
    state: State<'_, Updates>,
    download_id: String,
) -> Result<bool, String> {
    let mut candidate = state.candidate.lock().await;
    let Some(download) = candidate.download.as_mut().filter(|d| d.id == download_id) else {
        return Ok(false);
    };
    // Mark cancellation before waking the downloader. It may have finished the
    // signature check but not yet committed the bytes to the candidate.
    if let Some(cancel) = download.cancel.take() {
        let _ = cancel.send(());
    }
    Ok(true)
}

#[tauri::command]
pub async fn download_app_update(
    app: AppHandle,
    state: State<'_, Updates>,
    download_id: String,
    version: String,
) -> Result<DownloadOutcome, String> {
    if download_id.is_empty() || download_id.len() > 64 {
        return Err("Неверный номер попытки загрузки.".into());
    }
    let (update, cancelled) = {
        let mut candidate = state.candidate.lock().await;
        let update = candidate
            .update
            .as_ref()
            .filter(|update| update.version == version)
            .ok_or("Сначала проверь обновления.")?;
        if candidate.bytes.is_some() {
            return Ok(DownloadOutcome::Downloaded);
        }
        if candidate.download.is_some() {
            return Err("Загрузка уже запущена.".into());
        }
        let update = update.clone();
        let (cancel, cancelled) = oneshot::channel();
        candidate.download = Some(Download {
            id: download_id.clone(),
            cancel: Some(cancel),
        });
        (update, cancelled)
    };
    let (received_chunk, activity) = watch::channel(());
    let mut received = 0u64;
    let mut sample_started = Instant::now();
    let mut sample_received = 0u64;
    let mut last_rate = None;
    let mut first_chunk = true;
    let transfer = update.download(
        |size, total| {
            received_chunk.send_replace(());
            received = received.saturating_add(size as u64);
            let elapsed = sample_started.elapsed();
            let measured = elapsed >= Duration::from_millis(250);
            let done = total.is_some_and(|total| received >= total);
            if measured {
                last_rate = Some(
                    ((received - sample_received) as f64 / elapsed.as_secs_f64()).round() as u64,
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
                        download_id: download_id.clone(),
                        received,
                        total,
                        bytes_per_second: last_rate,
                    },
                );
            }
        },
        || {},
    );
    // The plugin verifies the signature before returning bytes. Dropping this
    // future aborts the HTTP request and no partial candidate is staged.
    let result = wait_for_download(transfer, activity, cancelled, DOWNLOAD_IDLE).await;
    let mut candidate = state.candidate.lock().await;
    let Some(download) = candidate.download.take() else {
        return Ok(DownloadOutcome::Cancelled);
    };
    if download.id != download_id {
        candidate.download = Some(download);
        return Ok(DownloadOutcome::Cancelled);
    }
    if download.cancel.is_none() {
        return Ok(DownloadOutcome::Cancelled);
    }
    if let Some(bytes) = result? {
        candidate.bytes = Some(bytes);
        Ok(DownloadOutcome::Downloaded)
    } else {
        Ok(DownloadOutcome::Cancelled)
    }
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
        if app.state::<crate::k1_sim::Simulator>().active() {
            return Err("Останови симулятор перед установкой.".into());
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::pending;
    use tokio::net::{TcpListener, TcpStream};

    #[tokio::test]
    async fn a_partial_stream_that_stalls_is_aborted_without_staging_bytes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            socket.writable().await.unwrap();
            assert_eq!(socket.try_write(b"prefix").unwrap(), 6);
            // Keep the connection open. After the transfer is dropped by the
            // watchdog the peer must see EOF, not keep an idle connection.
            loop {
                socket.readable().await.unwrap();
                match socket.try_read(&mut [0u8]) {
                    Ok(n) => {
                        assert_eq!(n, 0);
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => continue,
                    Err(error) => panic!("read failed: {error}"),
                }
            }
        });
        let (activity, events) = watch::channel(());
        let (_cancel, cancelled) = oneshot::channel();
        let transfer = async move {
            let socket = TcpStream::connect(address).await?;
            let mut size = 0;
            let mut bytes = [0u8; 64];
            loop {
                socket.readable().await?;
                match socket.try_read(&mut bytes) {
                    Ok(0) => return Ok::<_, std::io::Error>(size),
                    Ok(n) => {
                        size += n;
                        activity.send_replace(());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => continue,
                    Err(error) => return Err(error),
                }
            }
        };
        let result =
            wait_for_download(transfer, events, cancelled, Duration::from_millis(150)).await;
        assert_eq!(result, Err(DOWNLOAD_STALLED));
        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn cancellation_wins_even_when_the_payload_is_ready_and_retry_can_finish() {
        let (_activity, events) = watch::channel(());
        let (cancel, cancelled) = oneshot::channel();
        cancel.send(()).unwrap();
        let ready = std::future::ready(Ok::<_, ()>(vec![1]));
        assert_eq!(
            wait_for_download(ready, events, cancelled, DOWNLOAD_IDLE).await,
            Ok(None)
        );

        let (_activity, events) = watch::channel(());
        let (_cancel, cancelled) = oneshot::channel();
        let ready = std::future::ready(Ok::<_, ()>(vec![2]));
        assert_eq!(
            wait_for_download(ready, events, cancelled, DOWNLOAD_IDLE).await,
            Ok(Some(vec![2]))
        );
    }

    #[tokio::test]
    async fn a_nonresolving_request_can_be_cancelled_before_the_idle_deadline() {
        let (_activity, events) = watch::channel(());
        let (cancel, cancelled) = oneshot::channel();
        let stop = async {
            tokio::task::yield_now().await;
            cancel.send(()).unwrap();
        };
        let transfer = wait_for_download(
            pending::<Result<Vec<u8>, ()>>(),
            events,
            cancelled,
            DOWNLOAD_IDLE,
        );
        let (result, ()) = tokio::join!(transfer, stop);
        assert_eq!(result, Ok(None));
    }
}
