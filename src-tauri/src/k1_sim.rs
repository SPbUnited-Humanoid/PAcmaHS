//! One local, app-owned K1 simulator. Telemetry still uses the read-only
//! simulator profile; world edits travel only over this child's private stdin.
#[cfg(unix)]
mod automation;
mod build_progress;
mod runtime;
pub mod scene;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    sync::{
        Arc, Mutex, MutexGuard, RwLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::oneshot;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    #[default]
    Stopped,
    Starting,
    Running,
    Stopping,
    Error,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    phase: Phase,
    session_id: Option<String>,
    message: Option<String>,
    needs_build: bool,
    #[serde(skip)]
    read_only: bool,
    build_progress: Option<build_progress::Progress>,
}

impl Status {
    fn new(phase: Phase, message: impl Into<Option<String>>) -> Self {
        Self {
            phase,
            session_id: None,
            message: message.into(),
            needs_build: false,
            read_only: false,
            build_progress: None,
        }
    }

    fn error(error: impl Into<String>) -> Self {
        Self::new(Phase::Error, Some(error.into()))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ControllerModel {
    #[default]
    Light,
    Snapshot,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum MatchFormat {
    #[default]
    Solo,
    Duel,
    Teams,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum WorkingGroup {
    #[default]
    One,
    Team,
    All,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MatchConfig {
    format: MatchFormat,
    working: WorkingGroup,
}

impl MatchConfig {
    fn valid(self) -> bool {
        matches!(
            (self.format, self.working),
            (_, WorkingGroup::One)
                | (MatchFormat::Duel, WorkingGroup::All)
                | (MatchFormat::Teams, WorkingGroup::Team | WorkingGroup::All)
        )
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Team {
    Blue,
    Red,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RobotMode {
    Static,
    Active,
}

// These simulator-only modes are not the roster's active/static selector
// and are not passed to any hardware command interface.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum BodyMode {
    Damp,
    Prep,
    Walk,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    #[serde(skip_deserializing)]
    DemoStatus {
        target: crate::demo_run::Target,
    },
    #[serde(skip_deserializing)]
    DemoStart {
        target: crate::demo_run::Target,
        sha: String,
        source: std::path::PathBuf,
    },
    #[serde(skip_deserializing)]
    DemoStop {
        target: crate::demo_run::Target,
        run_id: String,
    },
    Snapshot {},
    SetTiming {
        #[serde(rename = "cameraFps")]
        camera_fps: u8,
        #[serde(rename = "speedPercent")]
        speed_percent: u16,
    },
    Scene3dSnapshot {},
    SetPaused {
        paused: bool,
    },
    SetSpeed {
        speed: f64,
    },
    Step {},
    ResetMatch {},
    RotateRobot {
        id: String,
        yaw: f64,
    },
    ApplyForce {
        id: String,
        fx: f64,
        fy: f64,
        fz: f64,
    },
    AddRobot {
        team: Team,
        mode: RobotMode,
    },
    RemoveRobot {
        id: String,
    },
    SetRobotMode {
        id: String,
        mode: RobotMode,
    },
    SetBodyMode {
        id: String,
        mode: BodyMode,
        #[serde(rename = "expectedBodyModeRevision")]
        expected_body_mode_revision: u64,
    },
    MoveRobot {
        id: String,
        x: f64,
        y: f64,
    },
    MoveBall {
        x: f64,
        y: f64,
    },
    ApplyPreset {
        id: String,
    },
    ResetRobot {
        id: String,
    },
}

impl Request {
    fn valid(&self) -> bool {
        let robot = |id: &str| {
            matches!(
                id,
                "blue-1" | "blue-2" | "blue-3" | "red-1" | "red-2" | "red-3"
            )
        };
        match self {
            Self::DemoStatus { .. } | Self::DemoStart { .. } | Self::DemoStop { .. } => false,
            Self::SetTiming {
                camera_fps,
                speed_percent,
            } => {
                matches!(camera_fps, 5 | 10 | 15 | 20 | 25 | 30)
                    && matches!(speed_percent, 25 | 50 | 100 | 150 | 200)
            }
            Self::Snapshot {}
            | Self::Scene3dSnapshot {}
            | Self::SetPaused { .. }
            | Self::Step {}
            | Self::ResetMatch {}
            | Self::AddRobot { .. } => true,
            Self::SetSpeed { speed } => [0.25, 0.5, 1., 1.5, 2.].contains(speed),
            Self::RotateRobot { id, yaw } => robot(id) && yaw.abs() <= std::f64::consts::PI,
            Self::ApplyForce { id, fx, fy, fz } => {
                let max = if id == "ball" {
                    10.
                } else if robot(id) {
                    100.
                } else {
                    return false;
                };
                fx.hypot(*fy).hypot(*fz) <= max
            }
            Self::MoveRobot { id, x, y } => robot(id) && x.abs() <= 6.7 && y.abs() <= 4.2,
            Self::MoveBall { x, y } => x.abs() <= 6.85 && y.abs() <= 4.4,
            Self::ApplyPreset { id } => {
                matches!(
                    id.as_str(),
                    "attack" | "defense" | "kickoff" | "blue-attack"
                )
            }
            Self::SetBodyMode {
                id,
                expected_body_mode_revision,
                ..
            } => robot(id) && *expected_body_mode_revision <= (1 << 53) - 1,
            Self::RemoveRobot { id } | Self::SetRobotMode { id, .. } | Self::ResetRobot { id } => {
                robot(id)
            }
        }
    }
}

/// The two views share the same wire format. A 3D edit always carries the
/// observed match epoch and, for robot edits, an incarnation for that ID.
/// Only the simulator can check these atomically with the actual mutation.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRequest {
    #[serde(flatten)]
    action: Request,
    #[serde(skip_serializing_if = "Option::is_none")]
    match_epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_generation: Option<u64>,
}

impl FieldRequest {
    fn valid(&self, label: &str) -> bool {
        const JS_MAX_INTEGER: u64 = (1 << 53) - 1;
        if !self.action.valid() {
            return false;
        }
        let unguarded = self.match_epoch.is_none() && self.expected_generation.is_none();
        if self.requires_owned_session() && (label != "main" || unguarded) {
            return false;
        }
        let robot_edit = match &self.action {
            Request::DemoStatus { .. } | Request::DemoStart { .. } | Request::DemoStop { .. } => {
                return false;
            }
            Request::Snapshot {} | Request::Scene3dSnapshot {} => return unguarded,
            Request::SetPaused { .. }
            | Request::SetSpeed { .. }
            | Request::SetTiming { .. }
            | Request::Step {}
            | Request::ResetMatch {}
            | Request::AddRobot { .. }
            | Request::MoveBall { .. }
            | Request::ApplyPreset { .. } => false,
            Request::ApplyForce { id, .. } => id != "ball",
            Request::RotateRobot { .. }
            | Request::MoveRobot { .. }
            | Request::ResetRobot { .. }
            | Request::SetRobotMode { .. }
            | Request::SetBodyMode { .. }
            | Request::RemoveRobot { .. } => true,
        };
        // The original 2D field sends unversioned commands.
        if label == "main" && unguarded {
            return true;
        }
        matches!(self.match_epoch, Some(0..=JS_MAX_INTEGER))
            && match self.expected_generation {
                Some(1..=JS_MAX_INTEGER) => robot_edit,
                None => !robot_edit,
                _ => false,
            }
    }

    fn requires_owned_session(&self) -> bool {
        matches!(self.action, Request::SetBodyMode { .. })
    }

    #[cfg(test)]
    fn unguarded(action: Request) -> Self {
        Self {
            action,
            match_epoch: None,
            expected_generation: None,
        }
    }
}

const OFFLINE: &str = "Симулятор не запущен.";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);

struct Call {
    request: FieldRequest,
    expires: Instant,
    reply: oneshot::Sender<Result<Value, String>>,
}

struct Worker {
    calls: SyncSender<Call>,
    cancel: Arc<AtomicBool>,
    handle: thread::JoinHandle<()>,
}

#[derive(Default)]
pub struct Simulator {
    // Both views may enqueue without blocking each other. Only launching
    // or stopping a worker needs exclusive access; never await under a guard.
    worker: RwLock<Option<Worker>>,
    state: Arc<Mutex<Status>>,
    // The launcher can die before Docker answers. A JoinHandle is not proof
    // that the container is gone and is not the lifetime of this ownership.
    cleanup: Arc<runtime::Cleanup>,
    closed: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Simulator {
    fn status(&self) -> Status {
        lock(&self.state).clone()
    }

    pub fn active(&self) -> bool {
        matches!(
            self.status().phase,
            Phase::Starting | Phase::Running | Phase::Stopping
        ) || self.cleanup.pending()
    }

    fn start(&self, prepare: bool, config: MatchConfig) -> Status {
        if !config.valid() {
            return Status::error("Такой состав не подходит для выбранного формата матча.");
        }
        self.launch(move |session| runtime::run(session, prepare, config, false))
    }

    fn launch(
        &self,
        run: impl FnOnce(runtime::Session) -> Result<(), Status> + Send + 'static,
    ) -> Status {
        let mut slot = self.worker.write().unwrap_or_else(|e| e.into_inner());
        if self.closed.load(Ordering::Acquire) || self.active() {
            return self.status();
        }
        // Terminal state is published only after the previous session cleaned up.
        if let Some(old) = slot.take() {
            let _ = old.handle.join();
        }
        let starting = Status::new(Phase::Starting, None);
        *lock(&self.state) = starting.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let (calls, receiver) = mpsc::sync_channel(4);
        let state = self.state.clone();
        let session = runtime::Session {
            id: uuid::Uuid::new_v4(),
            state: state.clone(),
            cancel: cancel.clone(),
            calls: receiver,
            cleanup: self.cleanup.clone(),
            read_only: false,
        };
        match thread::Builder::new()
            .name("k1-simulator".into())
            .spawn(move || {
                let result = run(session);
                *lock(&state) = result.err().unwrap_or_default();
            }) {
            Ok(handle) => {
                *slot = Some(Worker {
                    calls,
                    cancel,
                    handle,
                });
                starting
            }
            Err(_) => {
                *lock(&self.state) = Status::error("Не удалось создать поток симулятора.");
                self.status()
            }
        }
    }

    pub fn stop(&self) -> Status {
        let mut slot = self.worker.write().unwrap_or_else(|e| e.into_inner());
        self.stop_worker(&mut slot)
    }

    fn stop_worker(&self, slot: &mut Option<Worker>) -> Status {
        if let Some(task) = slot.take() {
            task.cancel.store(true, Ordering::Release);
            let active = {
                let mut state = lock(&self.state);
                if matches!(state.phase, Phase::Starting | Phase::Running) {
                    *state = Status::new(Phase::Stopping, None);
                    true
                } else {
                    false
                }
            };
            if task.handle.join().is_err() {
                *lock(&self.state) = Status::error("Симулятор аварийно завершился.");
                return self.status();
            }
            if active {
                // A failed attempt remains pending. Retry only on the next stop.
                return self.status();
            }
        }
        // An earlier stop already joined the worker, or the launcher exited on
        // its own. In both cases the independent cleanup ticket may still exist.
        if self.cleanup.pending() {
            *lock(&self.state) = Status::new(Phase::Stopping, None);
            if let Err(error) = self.cleanup.verify() {
                *lock(&self.state) = error;
                return self.status();
            }
        }
        *lock(&self.state) = Status::default();
        self.status()
    }

    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        self.stop();
    }

    #[cfg(test)]
    async fn request(&self, request: Request) -> Result<Value, String> {
        self.request_from("main", None, FieldRequest::unguarded(request))
            .await
    }

    fn enqueue(
        &self,
        label: &str,
        session_id: Option<&str>,
        request: FieldRequest,
    ) -> Result<oneshot::Receiver<Result<Value, String>>, String> {
        if !request.valid(label) {
            return Err("Недопустимая команда поля.".into());
        }
        self.enqueue_bound(label, session_id, request)
    }

    fn enqueue_bound(
        &self,
        label: &str,
        session_id: Option<&str>,
        request: FieldRequest,
    ) -> Result<oneshot::Receiver<Result<Value, String>>, String> {
        if request.requires_owned_session() && session_id.is_none() {
            return Err("Для смены виртуального режима нужна сессия своего симулятора.".into());
        }
        let (reply, result) = oneshot::channel();
        // Check the binding under the same lock used to choose the sender:
        // a stop/restart cannot route a stale edit to a replacement worker.
        let slot = self
            .worker
            .try_read()
            .map_err(|_| "Симулятор занят, повтори команду.")?;
        let status = self.status();
        scene::check_request(label, session_id, &status)?;
        if status.phase != Phase::Running {
            return Err(OFFLINE.into());
        }
        slot.as_ref()
            .ok_or(OFFLINE)?
            .calls
            .try_send(Call {
                request,
                expires: Instant::now() + REQUEST_TIMEOUT,
                reply,
            })
            .map_err(|_| "Симулятор занят, повтори команду.")?;
        Ok(result)
    }

    pub(crate) async fn demo_request(
        &self,
        session_id: &str,
        action: Request,
    ) -> Result<Value, String> {
        let result = self.enqueue_bound(
            "main",
            Some(session_id),
            FieldRequest {
                action,
                match_epoch: None,
                expected_generation: None,
            },
        )?;
        let response = tokio::time::timeout(REQUEST_TIMEOUT, result).await;
        scene::check_request("main", Some(session_id), &self.status())?;
        response
            .map_err(|_| "Симулятор не ответил вовремя.")?
            .map_err(|_| OFFLINE)?
    }

    async fn request_from(
        &self,
        label: &str,
        session_id: Option<&str>,
        request: FieldRequest,
    ) -> Result<Value, String> {
        let result = self.enqueue(label, session_id, request)?;
        let response = tokio::time::timeout(REQUEST_TIMEOUT, result).await;
        scene::check_request(label, session_id, &self.status())?;
        response
            .map_err(|_| "Симулятор не ответил вовремя.")?
            .map_err(|_| OFFLINE)?
    }
}

impl Drop for Simulator {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[tauri::command(async)]
pub fn k1_sim_start(
    sim: State<'_, Simulator>,
    updates: State<'_, crate::app_update::Updates>,
    prepare: Option<bool>,
    match_config: Option<MatchConfig>,
    controller_model: Option<ControllerModel>,
) -> Status {
    let gate = updates.installing.lock();
    if let Ok(installing) = gate
        && !*installing
    {
        let prepare = prepare.unwrap_or(false);
        let config = match_config.unwrap_or_default();
        if controller_model == Some(ControllerModel::Snapshot) {
            if config != MatchConfig::default() {
                return Status::error("Модель с кодом K1 пока поддерживает только одного робота.");
            }
            return sim.launch(move |session| runtime::run(session, prepare, config, true));
        }
        return sim.start(prepare, config);
    }
    Status::error("Дождись завершения обновления приложения.")
}

#[tauri::command]
pub fn k1_sim_status(sim: State<'_, Simulator>) -> Status {
    sim.status()
}

#[tauri::command]
pub async fn k1_sim_stop(app: tauri::AppHandle) -> Result<Status, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let sim = app.state::<Simulator>();
        let id = sim.status().session_id;
        let status = sim.stop();
        if let Some(id) = id {
            scene::close_match(&app, &id);
        }
        status
    })
    .await
    .map_err(|_| "Не удалось дождаться остановки симулятора.".into())
}

#[tauri::command]
pub async fn k1_sim_request(
    window: tauri::WebviewWindow,
    sim: State<'_, Simulator>,
    session_id: Option<String>,
    request: FieldRequest,
) -> Result<Value, String> {
    sim.request_from(window.label(), session_id.as_deref(), request)
        .await
}
