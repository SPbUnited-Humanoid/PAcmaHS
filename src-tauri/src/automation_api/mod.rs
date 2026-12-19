pub(crate) mod protocol;
mod unix;

use crate::{app_update, k1_sim};
use pacmahs::k1::{K1Core, K1Snapshot, Readout};
use protocol::{Error, Operation, VERSION};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;
use tauri::{AppHandle, Manager};

const DIRECTORY_ENV: &str = "PACMAHS_AUTOMATION_DIR";

pub(crate) fn setup(app: &AppHandle) {
    let Some(directory) = std::env::var_os(DIRECTORY_ENV) else {
        return;
    };
    let handle = app.clone();
    match unix::Service::start(Path::new(&directory), move |operation| {
        execute(&handle, operation)
    }) {
        Ok(service) => {
            app.manage(service);
        }
        Err(error) => eprintln!("PAcmaHS local automation not started ({:?}).", error.kind()),
    }
}

pub(crate) fn shutdown(app: &AppHandle) {
    if let Some(service) = app.try_state::<unix::Service>() {
        service.stop();
    }
}

fn execute(app: &AppHandle, operation: Operation) -> Result<Value, Error> {
    let simulator = app.state::<k1_sim::Simulator>();
    match operation {
        Operation::Info {} => Ok(json!({
            "version": VERSION,
            "appVersion": app.package_info().version.to_string(),
            "operations": ["app.info", "app.snapshot", "app.focus",
                           "sim.start", "sim.stop", "sim.match", "sim.open3d", "sim.action"],
            "physicalRobotCommands": false,
        })),
        Operation::Snapshot {} => Ok(json!({
            "connection": processed_connection(app.state::<K1Core>().ui_snapshot()),
            "simulator": simulator.automation_status(),
        })),
        Operation::Focus {} => {
            let window = app.get_webview_window("main").ok_or(Error::UNAVAILABLE)?;
            window
                .unminimize()
                .and_then(|_| window.show())
                .and_then(|_| window.set_focus())
                .map_err(|_| Error::UNAVAILABLE)?;
            Ok(json!({"focused": true}))
        }
        Operation::Start { format } => {
            let updates = app.state::<app_update::Updates>();
            let in_progress = updates.installing.lock().map_err(|_| Error::UNAVAILABLE)?;
            if *in_progress {
                return Err(Error::BUSY);
            }
            Ok(simulator.automation_start(format))
        }
        Operation::Stop { session_id } => {
            let status = simulator.automation_stop(&session_id)?;
            k1_sim::scene::close_match(app, &session_id);
            Ok(status)
        }
        Operation::Match { session_id } => {
            tauri::async_runtime::block_on(simulator.automation_request(&session_id, None))
        }
        Operation::Open3d { session_id } => {
            let window = app.get_webview_window("main").ok_or(Error::UNAVAILABLE)?;
            tauri::async_runtime::block_on(k1_sim::scene::k1_open_simulator_3d(
                window, simulator, session_id,
            ))
            .map_err(|_| Error::UNAVAILABLE)?;
            Ok(json!({"opened": true}))
        }
        Operation::SimAction {
            session_id,
            match_epoch,
            action,
        } => tauri::async_runtime::block_on(
            simulator.automation_request(&session_id, Some((match_epoch, action))),
        ),
    }
}

fn project<T, U: Serialize>(sample: Readout<T>, projection: impl FnOnce(T) -> U) -> Value {
    match sample {
        Readout::Unavailable { reason } => json!({"status": "unavailable", "reason": reason}),
        Readout::Available { sample } => json!({
            "status": "available", "receivedAtMs": sample.received_at_ms,
            "value": projection(sample.value),
        }),
        Readout::Demo { sample } => json!({
            "status": "demo", "receivedAtMs": sample.received_at_ms,
            "value": projection(sample.value),
        }),
    }
}

fn processed_connection(snapshot: K1Snapshot) -> Value {
    let connection = snapshot.connection;
    json!({
        "status": connection.status,
        "source": connection.source,
        "reason": connection.reason,
        "simulatorPlayer": snapshot.simulator_player,
        "telemetry": {
            "joints": project(snapshot.joints, |items| items.into_iter().map(|j| json!({
                "index": j.index, "name": j.name, "positionRad": j.position_rad,
                "velocityRadS": j.velocity_rad_s,
            })).collect::<Vec<_>>()),
            "head": project(snapshot.head.feedback, |value| value),
            "battery": project(snapshot.battery, |value| value),
            "temperatures": project(snapshot.temperatures, |value| value),
            "imu": project(snapshot.imu, |value| value),
            "odometry": project(snapshot.odometry, |value| value),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use pacmahs::k1::{ConnectRequest, SdkTarget};
    use std::net::Ipv4Addr;

    #[test]
    fn processed_feedback_keeps_sample_status_without_targets_or_raw_values() {
        let core = K1Core::default();
        let initial = processed_connection(core.ui_snapshot());
        assert_eq!(initial["status"], "disconnected");
        assert_eq!(initial["telemetry"]["joints"]["status"], "unavailable");
        let mut demo = core.connect_from_ui(ConnectRequest::Demo {});
        demo.connection.sdk_target = Some(SdkTarget {
            host_ipv4: Ipv4Addr::LOCALHOST,
            domain_id: 7,
        });
        let value = processed_connection(demo);
        assert_eq!(value["status"], "demo");
        assert_eq!(value["telemetry"]["joints"]["status"], "demo");
        for excluded in [
            "127.0.0.1",
            "sdkTarget",
            "jpegBase64",
            "credentialWarning",
            "estimatedTorqueNm",
            "motorModeRaw",
        ] {
            assert!(!value.to_string().contains(excluded));
        }
    }
}
