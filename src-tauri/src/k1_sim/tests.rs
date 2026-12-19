use super::super::{FieldRequest, Request, RobotMode, Simulator, Team};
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
        json!({"type":"moveRobot","id":"red-2","x":6.71,"y":1}),
        json!({"type":"moveBall","x":0,"y":4.401}),
        json!({"type":"resetRobot","id":"01"}),
        json!({"type":"applyPreset","id":"unknown"}),
        json!({"type":"addRobot","team":"green","mode":"active"}),
        json!({"type":"addRobot","team":"red","mode":"active","script":"external"}),
        json!({"type":"removeRobot","id":"red-4"}),
        json!({"type":"setRobotMode","id":"blue-1","mode":"hardware"}),
        json!({"type":"move","host":"unknown"}),
        json!({"type":"setTiming","cameraFps":100,"speedPercent":100}),
        json!({"type":"setTiming","cameraFps":10,"speedPercent":0}),
        json!({"type":"setTiming","cameraFps":5,"speedPercent":100,"host":"unknown"}),
    ] {
        assert!(!serde_json::from_value::<Request>(request).is_ok_and(|r| r.valid()));
    }
    let timing = json!({"type":"setTiming","cameraFps":30,"speedPercent":50});
    let request = serde_json::from_value::<Request>(timing.clone()).unwrap();
    assert!(request.valid());
    assert_eq!(serde_json::to_value(request).unwrap(), timing);
    assert!(Request::MoveBall { x: 6.85, y: -4.4 }.valid());
    assert!(!Request::MoveBall { x: f64::NAN, y: 0. }.valid());
    assert!(
        Request::MoveRobot {
            id: "red-3".into(),
            x: -6.7,
            y: 4.2
        }
        .valid()
    );
}

#[test]
fn accepts_bounded_simulation_controls_but_no_external_endpoints() {
    for input in [
        json!({"type":"scene3dSnapshot"}),
        json!({"type":"setPaused","paused":true}),
        json!({"type":"setSpeed","speed":0.25}),
        json!({"type":"setSpeed","speed":0.5}),
        json!({"type":"setSpeed","speed":1.0}),
        json!({"type":"setSpeed","speed":1.5}),
        json!({"type":"setSpeed","speed":2.0}),
        json!({"type":"step"}),
        json!({"type":"resetMatch"}),
        json!({"type":"rotateRobot","id":"red-3","yaw":-3.1}),
        json!({"type":"applyForce","id":"ball","fx":6.0,"fy":8.0,"fz":0.0}),
        json!({"type":"applyForce","id":"blue-2","fx":0.0,"fy":0.0,"fz":-100.0}),
        json!({"type":"applyForce","id":"red-1","fx":0.0,"fy":0.0,"fz":0.0}),
    ] {
        let request: Request = serde_json::from_value(input.clone()).unwrap();
        assert!(request.valid(), "{input}");
        assert_eq!(serde_json::to_value(request).unwrap(), input);
    }
    for input in [
        json!({"type":"scene3dSnapshot","ip":"10.1.1.1"}),
        json!({"type":"step","count":999}),
        json!({"type":"setPaused","paused":"true"}),
        json!({"type":"setSpeed","speed":0}),
        json!({"type":"setSpeed","speed":1.01}),
        json!({"type":"rotateRobot","id":"ball","yaw":0}),
        json!({"type":"rotateRobot","id":"red-1","yaw":3.15}),
        json!({"type":"applyForce","id":"ball","fx":6,"fy":8,"fz":1}),
        json!({"type":"applyForce","id":"red-2","fx":100,"fy":1,"fz":1}),
        json!({"type":"applyForce","id":"red-4","fx":1,"fy":0,"fz":0}),
        json!({"type":"applyForce","id":"ball","fx":1,"fy":0,"fz":0,"url":"tcp://host"}),
    ] {
        assert!(
            !serde_json::from_value::<Request>(input.clone()).is_ok_and(|r| r.valid()),
            "{input}"
        );
    }
}

#[test]
fn scene_mutations_must_target_the_observed_match_and_player_incarnation() {
    let scene = format!("simulator-3d-{}", Uuid::new_v4());
    for mut action in [
        json!({"type":"setPaused","paused":true}),
        json!({"type":"setTiming","cameraFps":15,"speedPercent":50}),
        json!({"type":"setSpeed","speed":1.5}),
        json!({"type":"step"}),
        json!({"type":"resetMatch"}),
        json!({"type":"addRobot","team":"blue","mode":"active"}),
        json!({"type":"moveBall","x":0.0,"y":0.0}),
        json!({"type":"applyPreset","id":"kickoff"}),
        json!({"type":"applyPreset","id":"blue-attack"}),
        json!({"type":"applyForce","id":"ball","fx":0.0,"fy":0.0,"fz":0.0}),
        json!({"type":"rotateRobot","id":"red-1","yaw":0.0}),
        json!({"type":"applyForce","id":"red-1","fx":1.0,"fy":0.0,"fz":0.0}),
        json!({"type":"moveRobot","id":"red-1","x":1.0,"y":1.0}),
        json!({"type":"resetRobot","id":"red-1"}),
        json!({"type":"removeRobot","id":"red-1"}),
        json!({"type":"setRobotMode","id":"red-1","mode":"active"}),
    ] {
        let valid = |input: &Value, label: &str| {
            serde_json::from_value::<FieldRequest>(input.clone()).is_ok_and(|r| r.valid(label))
        };
        assert!(valid(&action, "main"), "{action}");
        assert!(!valid(&action, &scene), "{action}");
        action["matchEpoch"] = json!(0);
        if action["id"] == "red-1" {
            assert!(!valid(&action, &scene), "{action}");
            action["expectedGeneration"] = json!(0);
            assert!(!valid(&action, &scene), "{action}");
            action["expectedGeneration"] = json!(12);
        }
        assert!(valid(&action, &scene), "{action}");
        let request: FieldRequest = serde_json::from_value(action.clone()).unwrap();
        assert_eq!(serde_json::to_value(request).unwrap(), action);
        action["address"] = json!("elsewhere");
        assert!(!valid(&action, &scene));
    }
    for input in [
        json!({"type":"scene3dSnapshot","matchEpoch":0}),
        json!({"type":"snapshot","expectedGeneration":1}),
        json!({"type":"resetMatch","matchEpoch":-1}),
        json!({"type":"step","matchEpoch":42,"expectedGeneration":1}),
        json!({"type":"step","matchEpoch":9007199254740992u64}),
        json!({"type":"removeRobot","id":"blue-1","expectedGeneration":12}),
    ] {
        assert!(!serde_json::from_value::<FieldRequest>(input).is_ok_and(|r| r.valid(&scene)));
    }
}

#[test]
fn body_mode_never_uses_legacy_unbound_field_ipc() {
    for mode in ["DAMP", "PREP", "WALK"] {
        let data = json!({
            "type":"setBodyMode","id":"blue-1","mode": mode,
            "matchEpoch":0,"expectedGeneration":1,"expectedBodyModeRevision":0
        });
        let parse = |value: Value| serde_json::from_value::<FieldRequest>(value);
        let request = parse(data.clone()).unwrap();
        assert!(request.valid("main"));
        assert!(!request.valid(&format!("simulator-3d-{}", Uuid::new_v4())));
        assert_eq!(serde_json::to_value(request).unwrap(), data);
        for key in ["matchEpoch", "expectedGeneration"] {
            let mut missing = data.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(!parse(missing).unwrap().valid("main"));
        }
        let mut missing_revision = data.clone();
        missing_revision
            .as_object_mut()
            .unwrap()
            .remove("expectedBodyModeRevision");
        assert!(parse(missing_revision).is_err());
        let mut invalid_revision = data.clone();
        invalid_revision["expectedBodyModeRevision"] = json!(9007199254740992u64);
        assert!(!parse(invalid_revision).unwrap().valid("main"));
        let sim = Simulator::default();
        assert!(
            sim.enqueue("main", None, parse(data.clone()).unwrap())
                .unwrap_err()
                .contains("сессия")
        );
        assert!(
            sim.enqueue("main", Some("elsewhere"), parse(data).unwrap())
                .is_err()
        );
    }
    for value in [
        json!({"type":"setBodyMode","id":"blue-1","mode":"CUSTOM"}),
        json!({"type":"setBodyMode","id":"blue-1","mode":"active"}),
        json!({"type":"setBodyMode","id":"blue-1","mode":"PREP","host":"remote"}),
        json!({"type":"setBodyMode","id":"10.0.0.1","mode":"PREP"}),
        json!({"type":"setBodyMode","id":"blue-1","mode":"PREP","matchEpoch":0,"expectedGeneration":0}),
    ] {
        assert!(!serde_json::from_value::<FieldRequest>(value).is_ok_and(|r| r.valid("main")));
    }
}

#[test]
fn accepts_only_the_six_managed_match_options() {
    for format in ["solo", "duel", "teams"] {
        for working in ["one", "team", "all"] {
            let input = json!({"format":format,"working":working});
            let config: MatchConfig = serde_json::from_value(input.clone()).unwrap();
            assert_eq!(serde_json::to_value(config).unwrap(), input);
            assert_eq!(
                config.valid(),
                working == "one" || format == "teams" || (format == "duel" && working == "all")
            );
            if !config.valid() {
                let sim = Simulator::default();
                assert_eq!(sim.start(false, config).phase, Phase::Error);
                assert!(!sim.active());
            }
        }
    }
    assert!(MatchConfig::default().valid());
    assert!(
        serde_json::from_value::<MatchConfig>(
            json!({"format":"solo","working":"one","endpoint":"external"})
        )
        .is_err()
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
async fn timed_out_reply_does_not_stop_match_or_replay_an_edit() {
    let sim = Simulator::default();
    sim.launch(|s| {
        serve(
            &s,
            fake_program(
                r#"
        const lines = require('node:readline').createInterface({ input: process.stdin });
        console.log('K1-SIM mine');
        let edits = 0;
        lines.on('line', line => {
          const {id,request} = JSON.parse(line);
          if (request.type === 'moveBall') edits++;
          const send = () => console.log(JSON.stringify({
            kind:'pacmahs-sim-response', id, snapshot:{id, edits}
          }));
          if (id <= 2) setTimeout(send, 3250);
          else setTimeout(send, 400);
        });
    "#,
            ),
            "mine",
        )
    });
    wait_for(&sim, Phase::Running);
    assert_eq!(
        sim.request(Request::Snapshot {}).await.unwrap_err(),
        REPLY_TIMEOUT
    );
    // Let the late first read be queued before sending the edit.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        sim.request(Request::MoveBall { x: 1.0, y: 1.0 })
            .await
            .unwrap_err(),
        REPLY_TIMEOUT
    );
    let snapshot = sim.request(Request::Snapshot {}).await.unwrap();
    assert_eq!(snapshot["id"], 3);
    assert_eq!(snapshot["edits"], 1);
    assert_eq!(sim.status().phase, Phase::Running);
    assert_eq!(sim.stop().phase, Phase::Stopped);
}

#[tokio::test]
async fn repeated_reply_timeouts_close_an_unresponsive_match() {
    let sim = Simulator::default();
    sim.launch(|s| {
        serve(
            &s,
            fake_program("process.stdin.resume(); console.log('K1-SIM mine')"),
            "mine",
        )
    });
    wait_for(&sim, Phase::Running);
    for _ in 0..MAX_CONSECUTIVE_TIMEOUTS {
        assert_eq!(
            sim.request(Request::Snapshot {}).await.unwrap_err(),
            REPLY_TIMEOUT
        );
    }
    wait_for(&sim, Phase::Error);
    assert!(sim.request(Request::Snapshot {}).await.is_err());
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

#[tokio::test]
async fn both_views_can_enqueue_without_a_spurious_busy_error() {
    let sim = Simulator::default();
    sim.launch(|s| {
        s.publish(Status::new(Phase::Running, None));
        for _ in 0..2 {
            let call = s.calls.recv_timeout(Duration::from_secs(3)).unwrap();
            call.reply.send(Ok(json!({"ok":true}))).unwrap();
        }
        Ok(())
    });
    wait_for(&sim, Phase::Running);
    let id = sim.status().session_id.unwrap();
    let label = format!("simulator-3d-{id}");
    let (main, scene) = {
        // Hold one dispatch guard to force overlap deterministically rather
        // than relying on the two UI polling timers hitting the same instant.
        let _poll = sim.worker.read().unwrap();
        let main = sim
            .enqueue(
                "main",
                Some(&id),
                FieldRequest::unguarded(Request::Snapshot {}),
            )
            .unwrap();
        let scene = sim
            .enqueue(
                &label,
                Some(&id),
                FieldRequest::unguarded(Request::Scene3dSnapshot {}),
            )
            .unwrap();
        (main, scene)
    };
    for reply in [main, scene] {
        assert_eq!(reply.await.unwrap().unwrap()["ok"], true);
    }
    assert_eq!(sim.stop().phase, Phase::Stopped);
}

#[tokio::test]
async fn stale_3d_window_cannot_read_or_edit_replacement_match() {
    use super::super::scene::ENDED;
    let sim = Simulator::default();
    let launch = || {
        sim.launch(|s| serve(&s, fake_program(r#"
            const input = require('node:readline').createInterface({ input: process.stdin });
            let edits = 0;
            console.log('K1-SIM mine');
            input.on('line', line => {
              const {id,request} = JSON.parse(line);
              if (request.type === 'setPaused' && request.matchEpoch === 0) edits++;
              const scene = request.type === 'scene3dSnapshot' ? 's'.repeat(120000) : '';
              console.log(JSON.stringify({ kind:'pacmahs-sim-response',id,snapshot:{edits,scene} }));
            });
        "#), "mine"));
        wait_for(&sim, Phase::Running);
        sim.status().session_id.unwrap()
    };
    let id = launch();
    let label = format!("simulator-3d-{id}");
    let read = || FieldRequest::unguarded(Request::Scene3dSnapshot {});
    let scene = sim.request_from(&label, Some(&id), read()).await.unwrap();
    assert_eq!(scene["scene"].as_str().unwrap().len(), 120000);
    let edit = || FieldRequest {
        action: Request::SetPaused { paused: true },
        match_epoch: Some(0),
        expected_generation: None,
    };
    assert_eq!(
        sim.request_from(&label, Some(&id), edit()).await.unwrap()["edits"],
        1
    );
    assert_eq!(sim.request(Request::Snapshot {}).await.unwrap()["edits"], 1);
    assert_eq!(sim.stop().phase, Phase::Stopped);
    assert!(sim.status().session_id.is_none());
    assert_eq!(
        sim.request_from(&label, Some(&id), edit())
            .await
            .unwrap_err(),
        ENDED
    );
    let replacement = launch();
    assert_ne!(replacement, id);
    for supplied in [None, Some(id.as_str()), Some(replacement.as_str())] {
        assert_eq!(
            sim.request_from(&label, supplied, edit())
                .await
                .unwrap_err(),
            ENDED
        );
        assert_eq!(
            sim.request_from(&label, supplied, read())
                .await
                .unwrap_err(),
            ENDED
        );
    }
    assert_eq!(sim.request(Request::Snapshot {}).await.unwrap()["edits"], 0);
    assert_eq!(sim.stop().phase, Phase::Stopped);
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

#[cfg(unix)]
#[test]
fn discovery_skips_unusable_node_and_selects_a_working_host_runtime() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let wrong = temp.path().join("wrong");
    let right = temp.path().join("right");
    fs::create_dir(&wrong).unwrap();
    fs::create_dir(&right).unwrap();
    fs::write(wrong.join("docker"), "").unwrap();
    fs::write(wrong.join("node"), "not executable").unwrap();
    let real_node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join("node"))
        .find(|p| {
            Command::new(p)
                .args([
                    "-e",
                    "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)",
                ])
                .status()
                .is_ok_and(|s| s.success())
        })
        .expect("test requires Node.js 24 or newer");
    symlink(real_node, right.join("node")).unwrap();
    let runtime = Runtime::discover_in(vec![wrong, right.clone()]).unwrap();
    assert_eq!(runtime.node, right.join("node"));
}

#[test]
fn app_embeds_its_runtime_and_uses_local_docker() {
    let temp = unpack().unwrap();
    for file in [
        "sim/k1/run.mjs",
        "sim/k1/Dockerfile",
        "sim/k1/main.cpp",
        "sim/k1/timing.hpp",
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
  build)
    test "$2" = "--progress=rawjson" && test "$3" = "-t" && test "$4" = "TEST_SIM_IMAGE" && test -f Dockerfile || exit 3
    printf '%s\n' '{"vertexes":[{"digest":"base","name":"[base 1/3] FROM python","started":"t"}]}' >&2
    printf '%s\n' '{"statuses":[{"id":"layer","vertex":"base","name":"downloading","current":100,"total":200}]}' >&2
    while [ ! -f continue-build ]; do sleep 0.05; done
    touch built ;;
  *) exit 2 ;;
esac
"#.replace("TEST_SIM_IMAGE", IMAGE)).unwrap();
    fs::set_permissions(&docker, fs::Permissions::from_mode(0o700)).unwrap();
    let rt = Runtime {
        docker,
        node: PathBuf::new(),
        host: local_daemon(),
        path: env::var_os("PATH").unwrap(),
    };
    let session = Session {
        id: Uuid::new_v4(),
        state: Default::default(),
        cancel: Default::default(),
        calls: mpsc::channel().1,
        cleanup: Default::default(),
        read_only: false,
    };
    let status = rt.prepare(&session, false, &dir).unwrap_err();
    assert!(status.needs_build);
    assert_eq!(serde_json::to_value(status).unwrap()["needsBuild"], true);
    assert!(!dir.join("built").exists());
    let state = session.state.clone();
    let context = dir.clone();
    let worker = thread::spawn(move || {
        // Receiver is live for this build; no simulated robot is started.
        rt.prepare(&session, true, &context)
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut observed = false;
    while Instant::now() < deadline {
        let json = serde_json::to_value(lock(&state).clone()).unwrap();
        if json["buildProgress"]["downloadedBytes"] == 100
            && json["buildProgress"]["totalBytes"] == 200
        {
            observed = true;
            break;
        }
        thread::sleep(TICK);
    }
    fs::write(dir.join("continue-build"), "").unwrap();
    worker.join().unwrap().unwrap();
    assert!(
        observed,
        "native status did not receive BuildKit byte counts"
    );
    assert!(dir.join("built").exists());
    let status = serde_json::to_value(lock(&state).clone()).unwrap();
    assert_eq!(status["buildProgress"]["stage"], "launching");
}

#[tokio::test]
#[ignore = "Requires Docker with the current managed image and loopback port 8765 free"]
async fn managed_telemetry_and_world() {
    use pacmahs::k1::{ConnectRequest, K1Core, Readout};
    let sim = Simulator::default();
    assert_eq!(
        sim.start(false, MatchConfig::default()).phase,
        Phase::Starting
    );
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
        .request(Request::AddRobot {
            team: Team::Red,
            mode: RobotMode::Static,
        })
        .await
        .unwrap();
    assert_eq!(world["robots"].as_array().unwrap().len(), 2);
    assert_eq!(world["robots"][0]["active"], true);
    assert_eq!(world["robots"][1]["id"], "red-1");
    assert_eq!(world["robots"][1]["codeStatus"], "inactive");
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
        id: "red-1".into(),
        x: 5.0,
        y: 4.0,
    })
    .await
    .unwrap();
    let world = sim
        .request(Request::ResetRobot { id: "red-1".into() })
        .await
        .unwrap();
    assert!((world["robots"][1]["x"].as_f64().unwrap() - 5.0).abs() < 0.02);
    let before = core.snapshot();
    let blue = before.simulator_player.expect("managed player marker");
    assert_eq!(blue.id, "blue-1");
    let Readout::Available { sample: blue_frame } = before.camera else {
        panic!("no camera before changing player");
    };
    let world = sim
        .request(Request::RemoveRobot {
            id: "blue-1".into(),
        })
        .await
        .unwrap();
    assert_eq!(world["telemetrySource"]["id"], "red-1");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let switched = core.snapshot();
        if let Some(player) = switched.simulator_player
            && player.id == "red-1"
        {
            assert!(player.epoch > blue.epoch);
            if let Readout::Available { sample } = switched.camera {
                assert_ne!(
                    sample.value.jpeg_base64, blue_frame.value.jpeg_base64,
                    "the new player must never inherit the old JPEG"
                );
                assert!(matches!(switched.joints, Readout::Available { .. }));
                break;
            }
        }
        assert!(
            Instant::now() < deadline,
            "no live camera for the new player"
        );
        thread::sleep(Duration::from_millis(5));
    }
    core.disconnect();
    // Simulate Docker becoming unavailable only to our cleanup verifier.
    // The launcher and the user's Docker daemon stay untouched.
    let unavailable = tempfile::tempdir().unwrap();
    let (docker, id) = {
        let mut ticket = lock(&sim.cleanup.0);
        let owned = ticket.first_mut().unwrap();
        let id = owned.lookup().unwrap().expect("missing live session label");
        let binary = std::mem::replace(
            &mut owned.runtime.docker,
            unavailable.path().join("missing-docker"),
        );
        (binary, id)
    };
    assert_eq!(sim.stop().phase, Phase::Error);
    assert_eq!(sim.stop().phase, Phase::Error);
    assert!(sim.active());
    {
        let mut ticket = lock(&sim.cleanup.0);
        let owned = ticket.first_mut().unwrap();
        owned.runtime.docker = docker;
        assert_eq!(
            owned.id.as_ref(),
            Some(&id),
            "private CID file not retained"
        );
    }
    assert_eq!(sim.stop().phase, Phase::Stopped);
    assert!(!sim.active());
    let port = TcpListener::bind(("127.0.0.1", 8765)).unwrap();
    sim.start(false, MatchConfig::default());
    wait_for(&sim, Phase::Error);
    assert!(sim.status().message.unwrap().contains("8765"));
    drop(port);
    let config = serde_json::from_value(json!({"format":"teams","working":"team"})).unwrap();
    sim.start(false, config);
    wait_for(&sim, Phase::Running);
    let world = sim.request(Request::Snapshot {}).await.unwrap();
    let robots = world["robots"].as_array().unwrap();
    assert_eq!(robots.len(), 6);
    assert_eq!(robots.iter().filter(|r| r["mode"] == "active").count(), 3);
    assert!(
        robots
            .iter()
            .all(|r| (r["mode"] == "active") == (r["team"] == "blue"))
    );
    // Exercise the same native IPC path as the separate 3D window against
    // the real managed image, not just the JS protocol harness.
    let id = sim.status().session_id.unwrap();
    let label = format!("simulator-3d-{id}");
    let send = |input| sim.request_from(&label, Some(&id), serde_json::from_value(input).unwrap());
    let epoch = &world["matchEpoch"];
    let paused = send(json!({"type":"setPaused", "paused":true, "matchEpoch":epoch}))
        .await
        .unwrap();
    let scene = send(json!({"type":"scene3dSnapshot"})).await.unwrap();
    let field = sim.request(Request::Snapshot {}).await.unwrap();
    assert_eq!(field["paused"], true);
    assert_eq!(field["simTime"], paused["simTime"]);
    assert_eq!(scene["simTime"], field["simTime"]);
    assert_eq!(scene["telemetrySource"], field["telemetrySource"]);
    assert_eq!(scene["robots"].as_array().unwrap().len(), 6);
    assert!(scene["robots"].as_array().unwrap().iter().all(|r| {
        r["generation"].as_u64().unwrap() > 0 && !r["links"].as_object().unwrap().is_empty()
    }));
    let target = &scene["robots"][0];
    let virtual_body = |mode: &str, revision: u64| {
        json!({
            "type":"setBodyMode","id":target["id"],"mode":mode,
            "matchEpoch":epoch,"expectedGeneration":target["generation"],
            "expectedBodyModeRevision":revision
        })
    };
    let parse = |input| serde_json::from_value(input).unwrap();
    let main = |input| sim.request_from("main", Some(&id), parse(input));
    assert!(
        sim.request_from("main", None, parse(virtual_body("DAMP", 0)))
            .await
            .is_err()
    );
    assert!(
        sim.request_from("main", Some("elsewhere"), parse(virtual_body("DAMP", 0)))
            .await
            .is_err()
    );
    assert!(send(virtual_body("DAMP", 0)).await.is_err());
    main(virtual_body("DAMP", 0)).await.unwrap();
    let observed = main(json!({"type":"snapshot"})).await.unwrap();
    assert_eq!(observed["robots"][0]["bodyMode"], "DAMP");
    assert_eq!(observed["robots"][0]["bodyModeRevision"], 1);
    assert_eq!(observed["simTime"], field["simTime"]);
    assert!(
        main(virtual_body("PREP", 0))
            .await
            .unwrap_err()
            .contains("mode changed")
    );
    assert!(
        main(virtual_body("WALK", 1))
            .await
            .unwrap_err()
            .contains("not allowed")
    );
    main(virtual_body("PREP", 1)).await.unwrap();
    assert_eq!(
        main(json!({"type":"snapshot"})).await.unwrap()["robots"][0]["bodyMode"],
        "PREP"
    );
    let stale = json!({
        "type":"removeRobot", "id":target["id"], "matchEpoch":epoch,
        "expectedGeneration":target["generation"].as_u64().unwrap() + 1
    });
    assert!(send(stale).await.unwrap_err().contains("robot changed"));
    let reset = sim.request(Request::ResetMatch {}).await.unwrap();
    assert_ne!(reset["matchEpoch"], *epoch);
    assert!(
        send(json!({"type":"setPaused", "paused":false, "matchEpoch":epoch}))
            .await
            .unwrap_err()
            .contains("match changed")
    );
    let final_field = sim.request(Request::Snapshot {}).await.unwrap();
    assert_eq!(final_field["paused"], true);
    assert_eq!(final_field["robots"].as_array().unwrap().len(), 6);
    sim.shutdown();
    assert_eq!(sim.status().phase, Phase::Stopped);
    TcpListener::bind(("127.0.0.1", 8765)).unwrap();
}

#[cfg(unix)]
mod teardown {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const NAME: &str = "pacmahs-sim-201981c6-df5f-42da-b5c5-c32a75cc47c0";
    const ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const FOREIGN: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // A daemon that can be offline, lose the rm acknowledgement, keep the old
    // container alive, or show an unrelated replacement under the old name.
    fn daemon() -> (TempDir, Runtime) {
        let temp = tempfile::tempdir().unwrap();
        let docker = temp.path().join("test-docker");
        fs::write(&docker,r#"#!/bin/sh
cd "$(dirname "$0")" || exit 2
echo "$*" >> calls
test -f offline && exit 1
case "$1" in
  container)
    if test -f inconsistent; then cat inconsistent; exit 0; fi
    if test -f owned; then
      case "$6" in
        "id=$(cat owned)"|"label=io.pacmahs.sim-session=pacmahs-sim-201981c6-df5f-42da-b5c5-c32a75cc47c0") cat owned ;;
        *) cat foreign ;;
      esac
    elif test -f foreign && test "$6" = "name=^/pacmahs-sim-201981c6-df5f-42da-b5c5-c32a75cc47c0$"; then cat foreign
    fi ;;
  rm)
    test -f stuck && exit 0
    test "$3" = "$(cat owned)" && mv owned removed || exit 2
    exit 1 ;;
  *) exit 2 ;;
esac
"#).unwrap();
        fs::set_permissions(&docker, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(temp.path().join("owned"), ID).unwrap();
        fs::write(temp.path().join("foreign"), FOREIGN).unwrap();
        let rt = Runtime {
            docker,
            node: PathBuf::new(),
            host: local_daemon(),
            path: env::var_os("PATH").unwrap(),
        };
        (temp, rt)
    }

    fn check_unconfirmed(sim: &Simulator) {
        assert_eq!(sim.status().phase, Phase::Error);
        assert!(sim.status().message.unwrap().contains(NAME));
        assert!(sim.active(), "an unresolved container must block updates");
        assert_eq!(
            sim.launch(|_| panic!("restarted before cleanup")).phase,
            Phase::Error
        );
    }

    #[test]
    fn retry_does_not_forget_a_failed_container_stop() {
        let (temp, rt) = daemon();
        let dir = temp.path();
        fs::write(dir.join("offline"), "").unwrap();
        let sim = Simulator::default();
        sim.launch(move |s| {
            s.cleanup.track(rt, NAME.into())?;
            s.cleanup.pin(ID);
            s.publish(Status::new(Phase::Running, None));
            while !s.cancelled() {
                thread::sleep(TICK);
            }
            s.cleanup.verify()
        });
        wait_for(&sim, Phase::Running);
        assert_eq!(sim.stop().phase, Phase::Error);
        assert_eq!(
            sim.stop().phase,
            Phase::Error,
            "second stop without any Docker confirmation must not report success"
        );
        check_unconfirmed(&sim);
        fs::remove_file(dir.join("offline")).unwrap();
        fs::write(dir.join("stuck"), "").unwrap();
        assert_eq!(
            sim.stop().phase,
            Phase::Error,
            "successful rm with container still present is not a stop"
        );
        check_unconfirmed(&sim);
        fs::remove_file(dir.join("stuck")).unwrap();
        assert_eq!(sim.stop().phase, Phase::Stopped);
        assert!(!sim.active());
        let calls = fs::read_to_string(dir.join("calls")).unwrap();
        assert_eq!(
            calls
                .lines()
                .filter(|l| l.contains(&format!("id={ID}")))
                .count(),
            6
        );
        assert!(!calls.contains(FOREIGN));
        assert_eq!(fs::read_to_string(dir.join("removed")).unwrap(), ID);
        assert_eq!(sim.stop().phase, Phase::Stopped);
        assert_eq!(fs::read_to_string(dir.join("calls")).unwrap(), calls);
    }

    #[test]
    fn dead_launcher_keeps_ownership_and_never_removes_replacements() {
        let (temp, rt) = daemon();
        let dir = temp.path();
        fs::write(dir.join("stuck"), "").unwrap();
        let sim = Simulator::default();
        sim.launch(move |s| {
            s.cleanup.track(rt, NAME.into())?;
            // Launcher died before writing the CID. Pin only its random label match.
            s.cleanup.verify()?;
            Err(Status::error(EXITED))
        });
        wait_for(&sim, Phase::Error);
        check_unconfirmed(&sim);
        fs::write(dir.join("inconsistent"), FOREIGN).unwrap();
        assert_eq!(sim.stop().phase, Phase::Error);
        check_unconfirmed(&sim);
        fs::remove_file(dir.join("inconsistent")).unwrap();
        fs::remove_file(dir.join("owned")).unwrap();
        assert_eq!(sim.stop().phase, Phase::Stopped);
        let calls = fs::read_to_string(dir.join("calls")).unwrap();
        assert_eq!(calls.matches("label=io.pacmahs.sim-session=").count(), 1);
        assert!(!calls.contains("name="));
        assert!(!calls.contains(FOREIGN));
        assert!(calls.contains(&format!("rm -f {ID}")));
        assert!(calls.contains(&format!("id={ID}")));
    }
}

#[tokio::test]
async fn snapshot_runtime_refuses_field_edits() {
    let sim = Simulator::default();
    sim.launch(|mut session| {
        session.read_only = true;
        serve(
            &session,
            fake_program("console.log('K1-SIM mine'); process.stdin.resume()"),
            "mine",
        )
    });
    wait_for(&sim, Phase::Running);
    assert!(sim.status().session_id.is_none());
    assert_eq!(
        sim.request(Request::MoveBall { x: 1.0, y: 1.0 })
            .await
            .unwrap_err(),
        "Поле и 3D доступны в облегчённой модели."
    );
    assert_eq!(sim.stop().phase, Phase::Stopped);
}
