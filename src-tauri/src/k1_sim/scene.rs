//! A second native view of one managed worker, never a new simulator.
//! The opaque ID is carried in the native window label, not trusted URL data.
use super::{Phase, Simulator, Status};
use tauri::{
    AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, ipc::Invoke,
    webview::NewWindowResponse,
};
use uuid::Uuid;

const PREFIX: &str = "simulator-3d-";
const PAGE: &str = "simulator-3d.html";
pub(super) const ENDED: &str = "Сессия 3D-окна завершена.";
const UNAVAILABLE: &str = "Не удалось открыть 3D-окно симулятора.";

fn bound_id(label: &str) -> Option<&str> {
    let id = label.strip_prefix(PREFIX)?;
    (Uuid::parse_str(id).ok()?.to_string() == id).then_some(id)
}

fn allowed(label: &str, command: &str) -> bool {
    if label == "main" {
        return command != "k1_simulator_3d_session";
    }
    bound_id(label).is_some() && matches!(command, "k1_simulator_3d_session" | "k1_sim_request")
}

// Custom application commands are not restricted by Tauri's plugin ACL.
// Fail closed for current and future commands, including hardware and updates.
pub fn scoped(
    handler: impl Fn(Invoke) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        if allowed(
            invoke.message.webview_ref().label(),
            invoke.message.command(),
        ) {
            handler(invoke)
        } else {
            invoke.resolver.reject("Команда недоступна в этом окне.");
            true
        }
    }
}

pub(super) fn check_request(
    label: &str,
    session_id: Option<&str>,
    status: &Status,
) -> Result<(), &'static str> {
    if status.read_only {
        return Err("Поле и 3D доступны в облегчённой модели.");
    }
    // Older main-window field calls do not carry a generation. Every 3D
    // request must present the generation embedded in the native webview.
    if label == "main" && session_id.is_none() {
        return Ok(());
    }
    if status.phase == Phase::Running
        && session_id.is_some()
        && session_id == status.session_id.as_deref()
        && (label == "main" || bound_id(label) == session_id)
    {
        Ok(())
    } else {
        Err(ENDED)
    }
}

#[tauri::command]
pub fn k1_simulator_3d_session(
    window: WebviewWindow,
    sim: State<'_, Simulator>,
) -> Result<String, String> {
    let id = bound_id(window.label()).ok_or(ENDED)?;
    check_request(window.label(), Some(id), &sim.status())?;
    Ok(id.into())
}

pub fn close_views(app: &AppHandle) {
    for (name, view) in app.webview_windows() {
        if bound_id(&name).is_some() {
            let _ = view.destroy();
        }
    }
}

pub(crate) fn close_match(app: &AppHandle, id: &str) {
    if let Some(view) = app.get_webview_window(&format!("{PREFIX}{id}")) {
        let _ = view.destroy();
    }
}

fn initial_size(work_area: Option<(f64, f64)>) -> (f64, f64) {
    let (width, height) = work_area.unwrap_or((1280., 860.));
    (
        (width - 48.).clamp(800., 1180.),
        (height - 80.).clamp(520., 760.),
    )
}

fn scene_page(parent: &tauri::Url, target: &tauri::Url) -> bool {
    target.scheme() == parent.scheme()
        && target.host_str() == parent.host_str()
        && target.port() == parent.port()
        && target.username().is_empty()
        && target.password().is_none()
        && target.path() == "/simulator-3d.html"
        && target.query().is_none()
        && target.fragment().is_none()
}

#[tauri::command]
pub async fn k1_open_simulator_3d(
    window: WebviewWindow,
    sim: State<'_, Simulator>,
    session_id: String,
) -> Result<(), String> {
    // A cold WebView may take longer to construct than a double click. This
    // gate is intentionally independent of the worker lock and physics IPC.
    static OPEN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _opening = OPEN.lock().await;
    if window.label() != "main" {
        return Err(ENDED.into());
    }
    check_request(window.label(), Some(&session_id), &sim.status())?;
    let app = window.app_handle();
    let label = format!("{PREFIX}{session_id}");
    if let Some(view) = app.get_webview_window(&label) {
        view.unminimize()
            .and_then(|_| view.show())
            .and_then(|_| view.set_focus())
            .map_err(|_| UNAVAILABLE)?;
    } else {
        // A crashed worker may have left an ended view. Never rebind it.
        close_views(app);
        let work_area = window.current_monitor().ok().flatten().map(|m| {
            let size = m.work_area().size.to_logical::<f64>(m.scale_factor());
            (size.width, size.height)
        });
        let (width, height) = initial_size(work_area);
        let parent = window.url().map_err(|_| UNAVAILABLE)?;
        let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(PAGE.into()))
            .title("PAcmaHS · Матч 3D")
            .min_inner_size(800., 520.)
            .inner_size(width, height)
            .center()
            .on_navigation(move |url| scene_page(&parent, url))
            .on_new_window(|_, _| NewWindowResponse::Deny);
        // macOS has one application menu. Do not attach the shared robot
        // menu (or its accelerators) to another GTK or Windows window.
        #[cfg(not(target_os = "macos"))]
        let builder = builder.menu(tauri::menu::Menu::new(app).map_err(|_| UNAVAILABLE)?);
        let _view = builder.build().map_err(|_| UNAVAILABLE)?;
        #[cfg(not(target_os = "macos"))]
        let _ = _view.hide_menu();
    }
    // Stop/restart may have completed during WebView creation.
    if let Err(message) = check_request(window.label(), Some(&session_id), &sim.status()) {
        close_match(app, &session_id);
        return Err(message.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_bound_live_view_has_access_to_the_private_match() {
        let id = Uuid::new_v4().to_string();
        let other = Uuid::new_v4().to_string();
        let label = format!("{PREFIX}{id}");
        let mut status = Status::new(Phase::Running, None);
        status.session_id = Some(id.clone());
        assert_eq!(bound_id(&label), Some(id.as_str()));
        assert!(check_request(&label, Some(&id), &status).is_ok());
        assert!(check_request("main", Some(&id), &status).is_ok());
        assert!(check_request("main", None, &status).is_ok());
        assert_eq!(check_request(&label, None, &status), Err(ENDED));
        assert_eq!(check_request(&label, Some(&other), &status), Err(ENDED));
        assert_eq!(check_request("other", Some(&id), &status), Err(ENDED));
        status.session_id = Some(other.to_string());
        assert_eq!(check_request(&label, Some(&id), &status), Err(ENDED));
        assert_eq!(check_request(&label, Some(&other), &status), Err(ENDED));
        status.phase = Phase::Stopping;
        assert_eq!(check_request("main", Some(&other), &status), Err(ENDED));
    }

    #[test]
    fn secondary_ipc_never_exposes_hardware_launch_or_other_privileged_commands() {
        let label = format!("{PREFIX}{}", Uuid::new_v4());
        for command in ["k1_simulator_3d_session", "k1_sim_request"] {
            assert!(allowed(&label, command));
            assert!(!allowed("simulator-3d-", command));
            assert!(!allowed("other", command));
        }
        for command in [
            "k1_open_simulator_3d",
            "k1_sim_start",
            "k1_sim_stop",
            "k1_connect",
            "k1_connect_pinned",
            "k1_audio",
            "k1_get_snapshot",
            "dualsense_snapshot",
            "sync_layout_menu",
            "install_app_update",
            "future_command",
        ] {
            assert!(!allowed(&label, command));
            assert!(allowed("main", command));
        }
        assert!(!allowed("main", "k1_simulator_3d_session"));
    }

    #[test]
    fn initial_window_respects_available_desktop_space() {
        assert_eq!(initial_size(None), (1180., 760.));
        assert_eq!(initial_size(Some((1366., 730.))), (1180., 650.));
        assert_eq!(initial_size(Some((850., 600.))), (802., 520.));
    }

    #[test]
    fn only_the_secondary_app_page_can_load_in_the_match_window() {
        for origin in [
            "http://127.0.0.1:1420/",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            let parent = tauri::Url::parse(origin).unwrap();
            assert!(scene_page(&parent, &parent.join(PAGE).unwrap()));
            for other in [
                "/",
                "index.html",
                "index.html?view=simulator-3d",
                "simulator-3d.html?view=main",
                "simulator-3d.html#main",
                "http://127.0.0.1:8765/simulator-3d.html",
                "https://example.com/simulator-3d.html",
            ] {
                assert!(!scene_page(&parent, &parent.join(other).unwrap()));
            }
        }
    }
}
