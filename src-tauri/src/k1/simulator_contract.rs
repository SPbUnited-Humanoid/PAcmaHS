//! Exercise the same source selection and Studio reader as the native app.
//! No saved robot profile, SDK participant, SSH, or device commands.
use super::*;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::thread;

struct Stand {
    process: Child,
    container: String,
}

impl Stand {
    fn start(args: &[&str]) -> Self {
        let mut command = Command::new("node");
        command.arg("../sim/k1/run.mjs").args(args);
        let mut process = command.stdout(Stdio::piped()).spawn().unwrap();
        let mut line = String::new();
        BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let container = line
            .trim()
            .strip_prefix("K1-SIM ")
            .expect("simulator failed to start");
        assert!(container.starts_with("pacmahs-sim-"));
        Self {
            process,
            container: container.into(),
        }
    }

    fn docker(&self, action: &str) {
        assert!(
            Command::new("docker")
                .args([action, &self.container])
                .status()
                .unwrap()
                .success()
        );
    }
}

impl Drop for Stand {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["stop", "-t", "1", &self.container])
            .status();
        let result = self.process.wait();
        if !thread::panicking() {
            assert!(result.unwrap().success(), "simulator bridge failed");
        }
    }
}

fn subscribe(core: &K1Core) {
    let opening = core.connect_from_ui(ConnectRequest::Simulator {});
    assert!(matches!(opening.connection.source, Some(Source::Simulator)));
    assert!(opening.profile.is_none() && opening.connection.sdk_target.is_none());
}

fn wait_for(core: &K1Core, predicate: impl Fn(&K1Snapshot) -> bool) -> K1Snapshot {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let snapshot = core.snapshot();
        if predicate(&snapshot) {
            return snapshot;
        }
        assert!(
            Instant::now() < deadline,
            "timed out: {:?}",
            snapshot.connection
        );
        thread::sleep(Duration::from_millis(25));
    }
}

#[test]
#[ignore = "make sim-test builds NUSim and requires Docker"]
fn live_nusim_stream() {
    let core = K1Core::default();
    let stand = Stand::start(&["--camera"]);
    subscribe(&core);
    let live = wait_for(&core, |s| {
        matches!(s.camera, Readout::Available { .. })
            && matches!(s.imu, Readout::Available { .. })
            && matches!(s.odometry, Readout::Available { .. })
    });
    let Readout::Available { sample: joints } = live.joints else {
        panic!("no joints")
    };
    assert_eq!(joints.value.len(), 22);
    assert_eq!(joints.value[21].name, "right_ankle_roll");
    assert!(joints.value[3].position_rad < -1.0 && joints.value[7].position_rad > 1.0);
    assert!(joints.value.iter().all(|j| j.velocity_rad_s.is_some()
        && j.estimated_torque_nm.is_none()
        && j.motor_temperature_raw.is_none()
        && j.motor_mode_raw.is_none()));
    let Readout::Available { sample: frame } = live.camera else {
        unreachable!()
    };
    assert!(frame.value.jpeg_base64.starts_with("/9j/") && frame.value.jpeg_base64.len() > 1024);
    assert!(matches!(live.temperatures, Readout::Unavailable { .. }));
    assert!(matches!(live.battery, Readout::Unavailable { .. }));
    wait_for(&core, |s| {
        matches!(&s.camera, Readout::Available { sample } if sample.received_at_ms > frame.received_at_ms)
            && matches!(&s.joints, Readout::Available { sample } if sample.received_at_ms > joints.received_at_ms)
    });

    stand.docker("pause");
    let stale = wait_for(&core, |s| {
        s.connection.status == ConnectionStatus::Disconnected
    });
    assert_eq!(stale.connection.reason, Some(Reason::LowStateStale));
    assert!(matches!(stale.joints, Readout::Unavailable { .. }));
    assert!(matches!(stale.camera, Readout::Unavailable { .. }));
    stand.docker("unpause");
    subscribe(&core);
    wait_for(&core, |s| matches!(s.camera, Readout::Available { .. }));

    let demo = core.connect_from_ui(ConnectRequest::Demo {});
    assert!(matches!(demo.joints, Readout::Demo { .. }));
    assert!(matches!(demo.camera, Readout::Unavailable { .. }));
    subscribe(&core);
    let live = wait_for(&core, |s| matches!(s.camera, Readout::Available { .. }));
    assert!(matches!(live.battery, Readout::Unavailable { .. }));
    drop(stand);
    let stopped = wait_for(&core, |s| {
        s.connection.status == ConnectionStatus::Disconnected
    });
    assert_eq!(stopped.connection.reason, Some(Reason::SdkReaderExited));
    assert!(matches!(stopped.camera, Readout::Unavailable { .. }));
    assert!(matches!(stopped.imu, Readout::Unavailable { .. }));

    let _stand = Stand::start(&[]);
    subscribe(&core);
    let fresh = wait_for(&core, |s| matches!(s.odometry, Readout::Available { .. }));
    assert!(matches!(fresh.joints, Readout::Available { .. }));
    assert!(matches!(fresh.camera, Readout::Unavailable { .. }));
    let off = core.disconnect();
    assert!(off.connection.source.is_none());
    assert!(matches!(off.joints, Readout::Unavailable { .. }));
    assert!(matches!(off.odometry, Readout::Unavailable { .. }));
    subscribe(&core);
    wait_for(&core, |s| matches!(s.joints, Readout::Available { .. }));
    // A failed hardware selection must discard the simulator too, without
    // starting a hardware reader or resolving any real device.
    let unavailable = core
        .connect_pinned("absent", || Ok((RobotBindings::default(), PathBuf::new())))
        .unwrap();
    assert!(matches!(
        unavailable.connection.source,
        Some(Source::StockSdk)
    ));
    assert!(matches!(unavailable.joints, Readout::Unavailable { .. }));
    assert!(matches!(
        core.snapshot().odometry,
        Readout::Unavailable { .. }
    ));
}

#[test]
#[ignore = "make sim-panels reads these snapshots through a private pipe"]
fn panel_samples() {
    let _stand = Stand::start(&["--camera", "--scenario"]);
    let core = K1Core::default();
    subscribe(&core);
    let ready = wait_for(&core, |s| {
        matches!(s.imu, Readout::Available { .. })
            && matches!(s.odometry, Readout::Available { .. })
    });
    let session_id = ready.simulator_camera_session.expect("camera session");
    let mut after = None;
    for _ in 0..20 {
        let deadline = Instant::now() + Duration::from_secs(8);
        let frame = loop {
            let video =
                tauri::async_runtime::block_on(core.next_simulator_camera(session_id, after));
            assert!(video.active, "simulator camera session closed unexpectedly");
            if let Some(frame) = video.frame {
                break frame;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for simulator camera"
            );
        };
        assert!(frame.sequence > after.unwrap_or(0));
        after = Some(frame.sequence);
        let snapshot = core.ui_snapshot();
        assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
        assert!(matches!(
            snapshot.connection.source,
            Some(Source::Simulator)
        ));
        assert!(snapshot.profile.is_none());
        assert_eq!(snapshot.simulator_camera_session, Some(session_id));
        assert_eq!(snapshot.simulator_player, frame.player);
        assert!(matches!(snapshot.camera, Readout::Unavailable { .. }));
        println!("K1-PANEL {}", serde_json::to_string(&snapshot).unwrap());
        println!("K1-VIDEO {}", serde_json::to_string(&frame).unwrap());
    }
    let off = core.disconnect();
    println!("K1-PANEL {}", serde_json::to_string(&off).unwrap());
}

#[test]
fn simulator_accepts_only_the_fixed_local_source_without_credentials() {
    use serde_json::json;
    let parse = |v| serde_json::from_value::<ConnectRequest>(v);
    assert!(parse(json!({"source":"simulator"})).is_ok());
    for (field, value) in [
        ("hostIpv4", json!("192.0.2.1")),
        ("domainId", json!(1)),
        ("port", json!(51111)),
        ("robotId", json!("blue")),
        ("ssh", json!({})),
        ("password", json!("unused")),
    ] {
        assert!(
            parse(json!({"source":"simulator", (field):value})).is_err(),
            "unexpected simulator argument: {field}"
        );
    }
}
