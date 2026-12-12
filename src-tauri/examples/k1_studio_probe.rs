use pacmahs::k1::{ConnectionStatus, K1Core, Readout, RobotBindings};
use std::{
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

fn main() -> Result<(), String> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let [profile_path, profile_id] = args.as_slice() else {
        return Err("Usage: k1_studio_probe <k1-bindings.json> <profile-id>".into());
    };
    let path = PathBuf::from(profile_path);
    let id = profile_id.to_str().ok_or("Invalid profile id")?;
    let core = K1Core::default();
    let profiles = RobotBindings::load(&path)?;
    if !profiles.has_studio_profiles() {
        return Err("Use a local manifest with a Studio bridge profile".into());
    }
    core.connect_pinned(id, || Ok((profiles, PathBuf::new())))?;
    let until = Instant::now() + Duration::from_secs(8);
    let mut stable = None;
    loop {
        let next = core.snapshot();
        if next.connection.status == ConnectionStatus::Connected {
            let first = *stable.get_or_insert_with(Instant::now);
            if first.elapsed() < Duration::from_secs(2) {
                thread::sleep(Duration::from_millis(80));
                continue;
            }
            let joints = match next.joints {
                pacmahs::k1::Readout::Available { sample } => sample.value,
                _ => return Err("No fresh joint sample".into()),
            };
            println!(
                "Fresh robot joints: {} ({} / {})",
                joints.len(),
                joints[0].name,
                joints[1].name
            );
            println!(
                "Head feedback: {}",
                matches!(next.head.feedback, pacmahs::k1::Readout::Available { .. })
            );
            let raw: Vec<_> = joints
                .iter()
                .filter_map(|j| j.motor_temperature_raw)
                .collect();
            println!(
                "Drive temperature fields: {} {:?}",
                raw.len(),
                raw.iter().min().zip(raw.iter().max())
            );
            if let Readout::Available { sample } = next.temperatures {
                let t = &sample.value;
                println!(
                    "Live physical drive temperatures: {} ({:?} °C)",
                    t.len(),
                    t.iter()
                        .map(|v| v.celsius)
                        .min()
                        .zip(t.iter().map(|v| v.celsius).max())
                );
            }
            if let Readout::Available { sample } = next.imu {
                println!("Live IMU: {:?}", sample.value);
            }
            if let Readout::Available { sample } = next.camera {
                println!("Live JPEG: {} base64 bytes", sample.value.jpeg_base64.len());
            }
            if let Readout::Available { sample } = next.odometry {
                println!("Live odometry: {:?}", sample.value);
            }
            println!(
                "Live battery: {}",
                matches!(next.battery, Readout::Available { .. })
            );
            let disconnected = core.disconnect();
            assert!(matches!(disconnected.joints, Readout::Unavailable { .. }));
            assert!(matches!(disconnected.imu, Readout::Unavailable { .. }));
            assert!(matches!(disconnected.camera, Readout::Unavailable { .. }));
            assert!(matches!(disconnected.odometry, Readout::Unavailable { .. }));
            assert!(matches!(disconnected.battery, Readout::Unavailable { .. }));
            assert!(matches!(
                disconnected.temperatures,
                Readout::Unavailable { .. }
            ));
            println!("Disconnect: all live readings cleared");
            return Ok(());
        }
        if next.connection.status != ConnectionStatus::Connecting || Instant::now() >= until {
            return Err(format!(
                "Connection ended: {:?} {:?}",
                next.connection.status, next.connection.reason
            ));
        }
        thread::sleep(Duration::from_millis(80));
    }
}
