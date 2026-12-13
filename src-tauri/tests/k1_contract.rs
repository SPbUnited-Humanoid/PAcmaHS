use pacmahs::k1::{ConnectRequest, K1Core};
use serde_json::{Value, json};

fn invoke_connect(core: &K1Core, request: Value) -> Value {
    let request = serde_json::from_value::<ConnectRequest>(request).unwrap();
    serde_json::to_value(core.connect(request)).unwrap()
}

#[test]
fn initial_snapshot_has_the_expected_module_ids_and_no_samples() {
    let core = K1Core::default();
    let snapshot = serde_json::to_value(core.snapshot()).unwrap();
    assert_eq!(
        snapshot["connection"],
        json!({"status": "disconnected", "source": null, "reason": "not_connected", "sdkTarget": null})
    );
    assert_eq!(
        snapshot.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec![
            "battery",
            "camera",
            "connection",
            "head",
            "imu",
            "joints",
            "motion",
            "odometry",
            "temperatures"
        ]
    );
    for reading in ["joints", "battery", "temperatures", "imu", "odometry"] {
        assert_eq!(
            snapshot[reading],
            json!({"status": "unavailable", "reason": "not_connected"})
        );
    }
    assert_eq!(snapshot["head"]["feedback"]["status"], "unavailable");
    assert_eq!(snapshot["camera"]["reason"], "camera_transport_unverified");
    assert_eq!(snapshot["motion"]["reason"], "write_disabled");
}

#[test]
fn demo_labels_every_sample_and_keeps_writes_unavailable() {
    let core = K1Core::default();
    let snapshot = invoke_connect(&core, json!({"source": "demo"}));
    assert_eq!(snapshot["connection"]["status"], "demo");
    assert_eq!(snapshot["connection"]["source"], "demo");
    for reading in ["joints", "battery", "temperatures", "imu"] {
        assert_eq!(snapshot[reading]["status"], "demo");
        assert!(snapshot[reading]["sample"]["receivedAtMs"].is_u64());
    }

    let joints = snapshot["joints"]["sample"]["value"].as_array().unwrap();
    assert_eq!(joints.len(), 22);
    assert_eq!(joints[0]["name"], "head_yaw");
    assert_eq!(joints[1]["name"], "head_pitch");
    assert_eq!(joints[10]["name"], "left_hip_pitch");
    assert_eq!(joints[21]["name"], "right_ankle_lower");
    let head = &snapshot["head"]["feedback"];
    assert_eq!(head["status"], "demo");
    assert_eq!(head["sample"]["value"]["yawRad"], joints[0]["positionRad"]);
    assert_eq!(
        head["sample"]["value"]["pitchRad"],
        joints[1]["positionRad"]
    );
    assert_eq!(snapshot["battery"]["sample"]["value"]["percent"], 73.0);
    assert_eq!(
        snapshot["temperatures"]["sample"]["value"][0]["celsius"],
        33
    );
    assert_eq!(
        snapshot["motion"],
        json!({"status": "unavailable", "reason": "write_disabled"})
    );
    assert_eq!(snapshot["head"]["control"], snapshot["motion"]);
}

#[test]
fn disconnect_and_failed_source_switch_drop_demo_data() {
    let core = K1Core::default();
    invoke_connect(&core, json!({"source": "demo"}));
    let disconnected = serde_json::to_value(core.disconnect()).unwrap();
    assert_eq!(disconnected["connection"]["status"], "disconnected");
    assert_eq!(disconnected["connection"]["reason"], "user_disconnected");
    assert_eq!(disconnected["joints"]["status"], "unavailable");

    invoke_connect(&core, json!({"source": "demo"}));
    let invalid_host = invoke_connect(&core, json!({"source": "stock_sdk", "hostIpv4": "0.0.0.0"}));
    assert_eq!(invalid_host["connection"]["source"], "stock_sdk");
    assert_eq!(invalid_host["connection"]["status"], "unavailable");
    assert_eq!(invalid_host["connection"]["reason"], "invalid_host_ipv4");
    assert!(invalid_host["joints"].get("sample").is_none());

    let invalid_domain = invoke_connect(
        &core,
        json!({"source": "stock_sdk", "hostIpv4": "192.0.2.10", "domainId": 233}),
    );
    assert_eq!(invalid_domain["connection"]["reason"], "invalid_domain_id");
}

#[test]
fn invoke_payload_cannot_override_the_executable_or_supply_credentials() {
    for (field, payload) in [
        (
            "executable",
            json!({"source": "stock_sdk", "hostIpv4": "192.0.2.10", "executable": "/bin/sh"}),
        ),
        (
            "password",
            json!({"source": "stock_sdk", "hostIpv4": "192.0.2.10", "password": "synthetic"}),
        ),
        (
            "demo hostIpv4",
            json!({"source": "demo", "hostIpv4": "192.0.2.10"}),
        ),
    ] {
        assert!(
            serde_json::from_value::<ConnectRequest>(payload).is_err(),
            "unexpected field {field} passed validation"
        );
    }
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
#[test]
fn unsupported_host_reports_unavailability_without_launching_a_reader() {
    let core = K1Core::default();
    let snapshot = invoke_connect(
        &core,
        json!({"source": "stock_sdk", "hostIpv4": "192.0.2.10"}),
    );
    assert_eq!(snapshot["connection"]["status"], "unavailable");
    assert_eq!(snapshot["connection"]["reason"], "unsupported_host");
    assert_eq!(snapshot["connection"]["sdkTarget"]["domainId"], 0);
}

#[test]
fn desktop_bridge_rejects_live_subscription_without_robot_identity() {
    use pacmahs::k1::{ConnectRequest, ConnectionStatus, K1Core, Reason};
    let core = K1Core::default();
    let demo = core.connect_from_ui(ConnectRequest::Demo {});
    assert_eq!(demo.connection.status, ConnectionStatus::Demo);
    let response = core.connect_from_ui(ConnectRequest::StockSdk {
        host_ipv4: "192.0.2.1".into(),
        domain_id: 0,
    });
    assert_eq!(response.connection.status, ConnectionStatus::Unavailable);
    assert_eq!(
        response.connection.reason,
        Some(Reason::TargetIdentityUnverified)
    );
    assert!(response.connection.sdk_target.is_none());
}
