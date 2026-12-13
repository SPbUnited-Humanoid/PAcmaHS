use super::super::{Request, Simulator};
use super::*;

fn wait_for(sim: &Simulator, expected: Phase) {
    let deadline = Instant::now() + Duration::from_secs(50);
    loop {
        let status = sim.status();
        if status.phase == expected {
            return;
        }
        assert!(
            status.phase != Phase::Error && Instant::now() < deadline,
            "expected {expected:?}; got {status:?}"
        );
        thread::sleep(TICK);
    }
}

#[test]
fn accepts_only_local_field_edits() {
    for request in [
        json!({"type":"snapshot","address":"127.0.0.1"}),
        json!({"type":"moveRobot","id":1,"x":1,"y":1}),
        json!({"type":"moveRobot","id":"2","x":6.71,"y":1}),
        json!({"type":"moveBall","x":0,"y":4.401}),
        json!({"type":"resetRobot","id":"01"}),
        json!({"type":"applyPreset","id":"unknown"}),
        json!({"type":"setRobotCount","count":0}),
        json!({"type":"setRobotCount","count":6}),
        json!({"type":"setRobotCount","count":1.5}),
        json!({"type":"move","host":"unknown"}),
    ] {
        assert!(!serde_json::from_value::<Request>(request).is_ok_and(|r| r.valid()));
    }
    assert!(Request::MoveBall { x: 6.85, y: -4.4 }.valid());
    assert!(!Request::MoveBall { x: f64::NAN, y: 0. }.valid());
    assert!(
        Request::MoveRobot {
            id: "5".into(),
            x: -6.7,
            y: 4.2
        }
        .valid()
    );
}

#[test]
fn rejects_stale_malformed_or_oversized_replies() {
    assert!(decode("K1-SIM other", 1).is_none());
    assert!(decode(r#"{"kind":"pacmahs-sim-response","id":1,"snapshot":{}}"#, 2).is_none());
    assert!(decode(r#"{"kind":"other","id":2,"snapshot":{}}"#, 2).is_none());
    assert!(
        decode(
            r#"{"kind":"pacmahs-sim-response","id":2,"snapshot":{},"error":"illegal"}"#,
            2
        )
        .is_none()
    );
    let oversized = std::io::Cursor::new(format!("{}\n", "a".repeat(MAX_LINE as usize)));
    assert!(lines(oversized).recv().is_err());
}

fn fake_program(source: &str) -> Command {
    let mut command = Command::new("node");
    command.args(["-e", source]);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
}

#[tokio::test]
async fn session_requires_own_ready_signal_and_private_channel() {
    let sim = Simulator::default();
    assert!(sim.request(Request::Snapshot {}).await.is_err());
    sim.launch(|s| serve(&s, fake_program("console.log('K1-SIM foreign')"), "mine"));
    wait_for(&sim, Phase::Error);
    let temp = tempfile::tempdir().unwrap();
    let marker = temp.path().join("eof");
    let mut cmd = fake_program(
        r#"
        const lines = require('node:readline').createInterface({ input: process.stdin });
        console.log('K1-SIM mine');
        lines.on('line', line => {
          const {id,request} = JSON.parse(line);
          const reply = request.type === 'snapshot' ? {snapshot:{ok:true}} : {error:'occupied'};
          console.log(JSON.stringify({ kind:'pacmahs-sim-response',id,...reply }));
        });
        lines.on('close',()=>require('node:fs').writeFileSync(process.env.EOF_MARKER,'ok'));
    "#,
    );
    cmd.env("EOF_MARKER", &marker);
    sim.launch(move |s| serve(&s, cmd, "mine"));
    wait_for(&sim, Phase::Running);
    assert_eq!(
        sim.launch(|_| panic!("duplicate simulator")).phase,
        Phase::Running
    );
    assert_eq!(
        sim.request(Request::MoveBall { x: 1., y: 2. })
            .await
            .unwrap_err(),
        "occupied"
    );
    assert_eq!(
        sim.request(Request::Snapshot {}).await.unwrap(),
        json!({"ok":true})
    );
    assert_eq!(sim.stop().phase, Phase::Stopped);
    assert_eq!(fs::read_to_string(marker).unwrap(), "ok");
    assert_eq!(sim.stop().phase, Phase::Stopped);
    assert!(sim.request(Request::Snapshot {}).await.is_err());
    sim.shutdown();
    assert_eq!(
        sim.launch(|_| panic!("restart during quit")).phase,
        Phase::Stopped
    );
}

#[test]
fn cancellation_during_startup_delivers_eof_and_reaps() {
    let sim = Simulator::default();
    let (ready, wait) = mpsc::channel();
    sim.launch(move |s| {
        let command =
            fake_program("process.stdin.resume(); process.stdin.on('end',()=>process.exit(0));");
        ready.send(()).unwrap();
        let _ = serve(&s, command, "never");
        Ok(())
    });
    wait.recv().unwrap();
    let before = Instant::now();
    sim.shutdown();
    assert!(before.elapsed() < Duration::from_secs(5));
    assert_eq!(sim.status().phase, Phase::Stopped);
}

#[test]
fn app_embeds_its_runtime_and_uses_local_docker() {
    let temp = unpack().unwrap();
    for file in [
        "sim/k1/run.mjs",
        "sim/k1/Dockerfile",
        "sim/k1/main.cpp",
        "node_modules/ws/wrapper.mjs",
        "node_modules/ws/lib/websocket.js",
        "node_modules/ws/LICENSE",
    ] {
        assert!(temp.path().join(file).is_file(), "{file}");
    }
    let output = Command::new("node")
        .current_dir(temp.path().join("sim/k1"))
        .args([
            "--input-type=module",
            "-e",
            "await import('./bridge.mjs');await import('./measure.mjs')",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let host = local_daemon();
    assert!(host.to_string_lossy().starts_with(if cfg!(windows) {
        "npipe:////./pipe/"
    } else {
        "unix:///"
    }));
}

#[cfg(unix)]
#[test]
fn missing_image_requires_consent_before_build() {
    use std::os::unix::fs::PermissionsExt;
    let temp = unpack().unwrap();
    let dir = temp.path().join("sim/k1");
    let docker = temp.path().join("test-docker");
    fs::write(&docker, r#"#!/bin/sh
case "$1" in
  image) exit 0 ;;
  build) test "$2" = "-t" && test "$3" = "pacmahs-k1:desktop-control-v1" && test -f Dockerfile && touch built ;;
  *) exit 2 ;;
esac
"#).unwrap();
    fs::set_permissions(&docker, fs::Permissions::from_mode(0o700)).unwrap();
    let rt = Runtime {
        docker,
        node: PathBuf::new(),
        host: local_daemon(),
        path: env::var_os("PATH").unwrap(),
    };
    let session = Session {
        state: Default::default(),
        cancel: Default::default(),
        calls: mpsc::channel().1,
    };
    let status = rt.prepare(&session, false, &dir).unwrap_err();
    assert!(status.needs_build);
    assert_eq!(serde_json::to_value(status).unwrap()["needsBuild"], true);
    assert!(!dir.join("built").exists());
    rt.prepare(&session, true, &dir).unwrap();
    assert!(dir.join("built").exists());
}

#[tokio::test]
#[ignore = "Requires Docker with the managed desktop-control-v1 image and loopback port 8765 free"]
async fn managed_telemetry_and_world() {
    use pacmahs::k1::{ConnectRequest, K1Core, Readout};
    let sim = Simulator::default();
    assert_eq!(sim.start(false).phase, Phase::Starting);
    wait_for(&sim, Phase::Running);
    let core = K1Core::default();
    core.connect_from_ui(ConnectRequest::Simulator {});
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let live = core.snapshot();
        if matches!(live.camera, Readout::Available { .. })
            && matches!(live.joints,Readout::Available{ sample } if sample.value.len()==22)
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "no live camera/joints: {:?}",
            live.connection
        );
        thread::sleep(TICK);
    }
    let world = sim.request(Request::Snapshot {}).await.unwrap();
    assert_eq!(world["robots"].as_array().unwrap().len(), 1);
    let world = sim
        .request(Request::SetRobotCount { count: 5 })
        .await
        .unwrap();
    assert_eq!(world["robots"].as_array().unwrap().len(), 5);
    assert_eq!(world["robots"][0]["active"], true);
    assert_eq!(world["robots"][1]["active"], false);
    sim.request(Request::ApplyPreset {
        id: "attack".into(),
    })
    .await
    .unwrap();
    sim.request(Request::MoveBall { x: 6.0, y: 4.0 })
        .await
        .unwrap();
    sim.request(Request::MoveRobot {
        id: "2".into(),
        x: 5.0,
        y: 4.0,
    })
    .await
    .unwrap();
    let world = sim
        .request(Request::ResetRobot { id: "2".into() })
        .await
        .unwrap();
    assert!((world["robots"][1]["x"].as_f64().unwrap() - 5.0).abs() < 0.02);
    core.disconnect();
    assert_eq!(sim.stop().phase, Phase::Stopped);
    let port = TcpListener::bind(("127.0.0.1", 8765)).unwrap();
    sim.start(false);
    wait_for(&sim, Phase::Error);
    assert!(sim.status().message.unwrap().contains("8765"));
    drop(port);
    sim.start(false);
    wait_for(&sim, Phase::Running);
    sim.shutdown();
    assert_eq!(sim.status().phase, Phase::Stopped);
    TcpListener::bind(("127.0.0.1", 8765)).unwrap();
}
