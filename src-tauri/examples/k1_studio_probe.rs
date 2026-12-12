use pacmahs::k1::{ConnectionStatus, K1Core, RobotBindings};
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
    loop {
        let next = core.snapshot();
        if next.connection.status == ConnectionStatus::Connected {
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
            println!("Battery, IMU and temperatures: not supplied by this profile");
            assert!(matches!(
                core.disconnect().joints,
                pacmahs::k1::Readout::Unavailable { .. }
            ));
            println!("Disconnect: joint readings cleared");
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
