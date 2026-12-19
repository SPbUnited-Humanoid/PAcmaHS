mod bindings;
mod dto;
mod sdk;
mod sim_camera;
#[cfg(test)]
mod simulator_contract;
mod stock_status;
mod studio;
mod telemetry;

pub use bindings::{RobotBindings, RobotChoice};
pub use dto::*;
pub use sim_camera::{CameraPoll, SimulatorCameraFrame};
pub use telemetry::{Battery, ImuReading, JointReading};

pub fn read_studio_serial(host: std::net::Ipv4Addr) -> Option<String> {
    if !host.is_private() {
        return None;
    }
    studio::read_serial(host)
}

fn valid_robot_serial(value: &str) -> bool {
    value.len() == 14 && value.bytes().all(|byte| byte.is_ascii_digit())
}

use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use sdk::{ReaderState, SdkReader};
use telemetry::Telemetry;

const FIRST_SAMPLE_TIMEOUT: Duration = Duration::from_secs(5);
const LOW_STATE_TTL: Duration = Duration::from_secs(3);
const BATTERY_TTL: Duration = Duration::from_secs(10);

pub struct K1Core {
    session: Mutex<Session>,
}

impl Default for K1Core {
    fn default() -> Self {
        Self {
            session: Mutex::new(Session::disconnected(Reason::NotConnected)),
        }
    }
}

impl K1Core {
    pub fn snapshot(&self) -> K1Snapshot {
        self.session().snapshot()
    }

    pub fn ui_snapshot(&self) -> K1Snapshot {
        self.session().snapshot_with_camera(false)
    }

    pub async fn next_simulator_camera(&self, session_id: u64, after: Option<u64>) -> CameraPoll {
        let video = {
            let session = self.session();
            match &*session {
                Session::Simulator { reader, .. } => reader
                    .simulator_camera
                    .as_ref()
                    .filter(|video| video.id == session_id)
                    .cloned(),
                _ => None,
            }
        };
        match video {
            Some(video) => video.poll(after).await,
            None => CameraPoll {
                active: false,
                frame: None,
            },
        }
    }

    pub fn connect(&self, request: ConnectRequest) -> K1Snapshot {
        self.connect_with_camera(request, true)
    }

    fn connect_with_camera(
        &self,
        request: ConnectRequest,
        include_simulator_camera: bool,
    ) -> K1Snapshot {
        let mut session = self.session();
        // Close any previous reader before opening a new participant.
        *session = Session::disconnected(Reason::UserDisconnected);
        *session = Session::connect(request);
        session.snapshot_with_camera(include_simulator_camera)
    }

    // The legacy DDS adapter selects only a domain and a host interface. The UI
    // must not start a subscription until a selected robot can be authenticated
    // as the source of the incoming stream.
    pub fn connect_from_ui(&self, request: ConnectRequest) -> K1Snapshot {
        match request {
            ConnectRequest::Demo {} | ConnectRequest::Simulator {} => {
                self.connect_with_camera(request, false)
            }
            ConnectRequest::StockSdk { .. } => {
                let mut session = self.session();
                *session =
                    Session::unavailable(Source::StockSdk, Reason::TargetIdentityUnverified, None);
                session.snapshot()
            }
        }
    }

    pub fn connect_pinned(
        &self,
        robot_id: &str,
        resolve: impl FnOnce() -> Result<(RobotBindings, PathBuf), String>,
    ) -> Result<K1Snapshot, String> {
        let mut session = self.session();
        // Always stop the old feed, even when the new selection is unavailable.
        *session = Session::disconnected(Reason::UserDisconnected);
        // Resolve inside this lock: a failed file read or executable lookup must leave
        // the old reader stopped, and a concurrent disconnect cannot pass the replacement.
        let (profiles, reader_path) = resolve()?;
        *session = match profiles.binding(robot_id) {
            Some(bindings::Binding {
                choice,
                transport: bindings::Transport::Dds(target, low, battery),
            }) => {
                let (target, battery) = (*target, battery.as_ref());
                match SdkReader::start_pinned(&reader_path, target, low, battery) {
                    Ok(reader) => Session::Stock {
                        profile: Some(choice.clone()),
                        target,
                        started: Instant::now(),
                        reader,
                    },
                    Err(reason) => Session::unavailable(Source::StockSdk, reason, Some(target)),
                }
            }
            Some(bindings::Binding {
                choice,
                transport: bindings::Transport::Studio(ip),
            }) => match studio::StudioReader::start(*ip) {
                Ok(reader) => Session::Studio {
                    profile: choice.clone(),
                    host: *ip,
                    started: Instant::now(),
                    reader,
                },
                Err(_) => {
                    Session::unavailable(Source::StockSdk, Reason::SdkReaderStartFailed, None)
                }
            },
            None => Session::unavailable(Source::StockSdk, Reason::TargetIdentityUnverified, None),
        };
        Ok(session.snapshot())
    }

    pub fn selected_bridge(&self, robot_id: &str) -> Option<(Ipv4Addr, Instant)> {
        let session = self.session();
        match &*session {
            Session::Studio {
                profile,
                host,
                started,
                ..
            } if profile.id == robot_id => Some((*host, *started)),
            _ => None,
        }
    }

    pub fn disconnect_studio_bridge(&self, robot_id: &str, pin: (Ipv4Addr, Instant)) -> bool {
        let mut session = self.session();
        if matches!(&*session, Session::Studio { profile, host, started, .. }
            if profile.id == robot_id && (*host, *started) == pin)
        {
            *session = Session::disconnected(Reason::SerialMismatch);
            true
        } else {
            false
        }
    }

    pub fn connected_studio_bridge(&self, robot_id: &str) -> Option<(Ipv4Addr, Instant)> {
        let session = self.session();
        let Session::Studio {
            profile,
            host,
            started,
            reader,
        } = &*session
        else {
            return None;
        };
        let state = reader.state();
        let last = state
            .telemetry
            .stock_preview
            .as_ref()
            .map(|sample| sample.instant)
            .or_else(|| {
                state
                    .telemetry
                    .bridge_joints
                    .as_ref()
                    .map(|sample| sample.instant)
            });
        (profile.id == robot_id
            && state.stopped.is_none()
            && last.is_some_and(|instant| instant.elapsed() < LOW_STATE_TTL))
        .then_some((*host, *started))
    }

    pub fn rename_selected(&self, id: &str, profile: RobotChoice) {
        let mut session = self.session();
        match &mut *session {
            Session::Studio {
                profile: active, ..
            }
            | Session::Stock {
                profile: Some(active),
                ..
            } if active.id == id => *active = profile,
            _ => {}
        }
    }

    pub fn disconnect(&self) -> K1Snapshot {
        let mut session = self.session();
        *session = Session::disconnected(Reason::UserDisconnected);
        session.snapshot()
    }

    fn session(&self) -> MutexGuard<'_, Session> {
        self.session.lock().expect("K1 session lock poisoned")
    }
}

enum Session {
    Inactive(Connection),
    Demo(Telemetry),
    // Intentionally carries no robot profile, hardware address, or DDS identity.
    Simulator {
        started: Instant,
        reader: studio::StudioReader,
    },
    Studio {
        profile: RobotChoice,
        host: Ipv4Addr,
        started: Instant,
        reader: studio::StudioReader,
    },
    Stock {
        profile: Option<RobotChoice>,
        target: SdkTarget,
        started: Instant,
        reader: SdkReader,
    },
}

impl Session {
    fn disconnected(reason: Reason) -> Self {
        Self::Inactive(Connection {
            status: ConnectionStatus::Disconnected,
            source: None,
            reason: Some(reason),
            sdk_target: None,
        })
    }

    fn unavailable(source: Source, reason: Reason, sdk_target: Option<SdkTarget>) -> Self {
        Self::Inactive(Connection {
            status: ConnectionStatus::Unavailable,
            source: Some(source),
            reason: Some(reason),
            sdk_target,
        })
    }

    fn connect(request: ConnectRequest) -> Self {
        let started = Instant::now();
        match request {
            ConnectRequest::Simulator {} => match studio::StudioReader::simulator() {
                Ok(reader) => Self::Simulator { started, reader },
                Err(_) => Self::unavailable(Source::Simulator, Reason::SdkReaderStartFailed, None),
            },
            ConnectRequest::Demo {} => match Telemetry::demo(started) {
                Some(telemetry) => Self::Demo(telemetry),
                None => Self::unavailable(Source::Demo, Reason::DemoFixtureInvalid, None),
            },
            ConnectRequest::StockSdk {
                host_ipv4,
                domain_id,
            } => {
                let target = match sdk_target(&host_ipv4, domain_id) {
                    Ok(target) => target,
                    Err(reason) => return Self::unavailable(Source::StockSdk, reason, None),
                };
                match SdkReader::start(target) {
                    Ok(reader) => Self::Stock {
                        profile: None,
                        target,
                        started,
                        reader,
                    },
                    Err(reason) => Self::unavailable(Source::StockSdk, reason, Some(target)),
                }
            }
        }
    }

    fn snapshot(&mut self) -> K1Snapshot {
        self.snapshot_with_camera(true)
    }

    fn snapshot_with_camera(&mut self, include_simulator_camera: bool) -> K1Snapshot {
        match self {
            Self::Inactive(connection) => K1Snapshot::new(*connection),
            Self::Simulator { started, reader } => {
                let mut snapshot = bridge_snapshot(
                    Source::Simulator,
                    *started,
                    &reader.state(),
                    Instant::now(),
                    include_simulator_camera,
                );
                if matches!(
                    snapshot.connection.status,
                    ConnectionStatus::Connected | ConnectionStatus::Connecting
                ) {
                    snapshot.simulator_camera_session =
                        reader.simulator_camera.as_ref().map(|video| video.id);
                }
                if snapshot.connection.status == ConnectionStatus::Disconnected {
                    *self = Self::Inactive(snapshot.connection);
                }
                snapshot
            }
            Self::Demo(telemetry) => {
                let connection = Connection {
                    status: ConnectionStatus::Demo,
                    source: Some(Source::Demo),
                    reason: None,
                    sdk_target: None,
                };
                readings(connection, Source::Demo, telemetry, None)
            }
            Self::Studio {
                profile,
                started,
                reader,
                ..
            } => {
                let mut snapshot = studio_snapshot(*started, &reader.state(), Instant::now());
                snapshot.profile = Some(profile.clone());
                if snapshot.connection.status == ConnectionStatus::Disconnected {
                    *self = Self::Inactive(snapshot.connection);
                }
                snapshot
            }
            Self::Stock {
                profile,
                target,
                started,
                reader,
            } => {
                let mut snapshot =
                    stock_snapshot(*target, *started, &reader.state(), Instant::now());
                snapshot.profile = profile.clone();
                if snapshot.connection.status == ConnectionStatus::Disconnected {
                    *self = Self::Inactive(snapshot.connection);
                }
                snapshot
            }
        }
    }
}

fn sdk_target(host_ipv4: &str, domain_id: u16) -> Result<SdkTarget, Reason> {
    let host_ipv4: Ipv4Addr = host_ipv4.parse().map_err(|_| Reason::InvalidHostIpv4)?;
    if host_ipv4.is_unspecified() || host_ipv4.is_multicast() || host_ipv4.is_broadcast() {
        return Err(Reason::InvalidHostIpv4);
    }
    if domain_id > 232 {
        return Err(Reason::InvalidDomainId);
    }
    Ok(SdkTarget {
        host_ipv4,
        domain_id,
    })
}

fn studio_snapshot(started: Instant, state: &ReaderState, now: Instant) -> K1Snapshot {
    bridge_snapshot(Source::StockSdk, started, state, now, true)
}

fn bridge_snapshot(
    source: Source,
    started: Instant,
    state: &ReaderState,
    now: Instant,
    include_camera: bool,
) -> K1Snapshot {
    let snapshot_for = |status, reason| {
        let mut snapshot = K1Snapshot::new(Connection {
            status,
            source: Some(source),
            reason,
            sdk_target: None,
        });
        if matches!(source, Source::Simulator) {
            snapshot.simulator_player = state
                .simulator_player
                .as_ref()
                .map(|(player, _)| player.clone());
        }
        snapshot
    };
    if let Some(reason) = state.stopped {
        return snapshot_for(ConnectionStatus::Disconnected, Some(reason));
    }
    if let Some(status) = &state.telemetry.stock_preview {
        if now.duration_since(status.instant) >= LOW_STATE_TTL {
            return snapshot_for(ConnectionStatus::Disconnected, Some(Reason::LowStateStale));
        }
        let mut snapshot = snapshot_for(ConnectionStatus::Connected, None);
        snapshot.stock_preview_at_ms = Some(status.received_at_ms);
        snapshot.battery = status.value.map_or(
            Readout::Unavailable {
                reason: Reason::NoBatterySample,
            },
            |percent| {
                Readout::from_sample(
                    Source::StockSdk,
                    status,
                    BatteryDisplay {
                        percent,
                        voltage_v: None,
                        current_a: None,
                    },
                )
            },
        );
        snapshot.camera = state
            .telemetry
            .bridge_camera
            .as_ref()
            .filter(|frame| now.duration_since(frame.instant) < LOW_STATE_TTL)
            .map_or(
                Readout::Unavailable {
                    reason: Reason::NoCameraFrame,
                },
                |frame| Readout::from_sample(Source::StockSdk, frame, frame.value.clone()),
            );
        return snapshot;
    }
    let Some(joints) = &state.telemetry.bridge_joints else {
        let since = state
            .simulator_player
            .as_ref()
            .map_or(started, |(_, at)| *at);
        return if now.duration_since(since) < FIRST_SAMPLE_TIMEOUT {
            snapshot_for(
                ConnectionStatus::Connecting,
                Some(Reason::WaitingForLowState),
            )
        } else {
            snapshot_for(
                ConnectionStatus::Disconnected,
                Some(Reason::LowStateTimeout),
            )
        };
    };
    if now.duration_since(joints.instant) >= LOW_STATE_TTL {
        return snapshot_for(ConnectionStatus::Disconnected, Some(Reason::LowStateStale));
    }
    let mut snapshot = snapshot_for(ConnectionStatus::Connected, None);
    let fresh_low = state
        .telemetry
        .bridge_low_state
        .as_ref()
        .filter(|value| now.duration_since(value.instant) < LOW_STATE_TTL);
    // The stand has kinematic feedback and IMU only. Zero-filled actuator
    // bytes in its LowState must not appear as real drive modes or temperatures.
    let physical = fresh_low.filter(|_| matches!(source, Source::StockSdk));
    snapshot.joints = Readout::from_sample(
        source,
        joints,
        studio::NAMES
            .iter()
            .enumerate()
            .map(|(index, name)| JointReading {
                index,
                name,
                position_rad: joints.value.position[index],
                velocity_rad_s: joints.value.velocity[index],
                estimated_torque_nm: None,
                // JointState ankle pitch/roll rows are not physical actuator measurements.
                motor_mode_raw: physical
                    .filter(|_| ![14, 15, 20, 21].contains(&index))
                    .map(|low| low.value.motor_mode[index]),
                motor_temperature_raw: physical
                    .filter(|_| ![14, 15, 20, 21].contains(&index))
                    .map(|low| low.value.motor_temperature[index]),
            })
            .collect(),
    );
    snapshot.head.feedback = Readout::from_sample(
        source,
        joints,
        HeadAngles {
            yaw_rad: joints.value.position[0],
            pitch_rad: joints.value.position[1],
        },
    );
    snapshot.imu = fresh_low.map_or(
        Readout::Unavailable {
            reason: Reason::NoImuSample,
        },
        |low| Readout::from_sample(source, low, low.value.imu.clone()),
    );
    snapshot.battery = match source {
        Source::StockSdk => battery_readout(source, &state.telemetry, Some(now)),
        _ => Readout::Unavailable {
            reason: Reason::NoBatterySample,
        },
    };
    if include_camera {
        snapshot.camera = state
            .telemetry
            .bridge_camera
            .as_ref()
            .filter(|frame| now.duration_since(frame.instant) < LOW_STATE_TTL)
            .map_or_else(
                || Readout::Unavailable {
                    reason: Reason::NoCameraFrame,
                },
                |frame| Readout::from_sample(source, frame, frame.value.clone()),
            );
    }
    snapshot.odometry = state
        .telemetry
        .bridge_odometry
        .as_ref()
        .filter(|odometry| now.duration_since(odometry.instant) < LOW_STATE_TTL)
        .map_or(
            Readout::Unavailable {
                reason: Reason::NoOdometrySample,
            },
            |odometry| Readout::from_sample(source, odometry, odometry.value),
        );
    snapshot.temperatures = physical
        .and_then(|low| {
            let measured: Vec<_> = low
                .value
                .motor_temperature
                .iter()
                .copied()
                .enumerate()
                // Official joint temperature feedback uses degrees Celsius. On the observed
                // K1, only the physical parallel array carries these readings. Do not assign
                // units to zero (missing in serial) or above the signed 8-bit overlap.
                .filter(|(_, celsius)| (1..=127).contains(celsius))
                .map(|(index, celsius)| JointTemperature { index, celsius })
                .collect();
            (!measured.is_empty()).then(|| Readout::from_sample(source, low, measured))
        })
        .unwrap_or(Readout::Unavailable {
            reason: Reason::TemperatureMappingUnverified,
        });
    snapshot
}

fn stock_snapshot(
    target: SdkTarget,
    started: Instant,
    state: &ReaderState,
    now: Instant,
) -> K1Snapshot {
    if let Some(reason) = state.stopped {
        return stock_disconnected(target, reason);
    }

    let Some(low_state) = &state.telemetry.low_state else {
        return if now.duration_since(started) < FIRST_SAMPLE_TIMEOUT {
            K1Snapshot::new(Connection {
                status: ConnectionStatus::Connecting,
                source: Some(Source::StockSdk),
                reason: Some(Reason::WaitingForLowState),
                sdk_target: Some(target),
            })
        } else {
            stock_disconnected(target, Reason::LowStateTimeout)
        };
    };

    if now.duration_since(low_state.instant) >= LOW_STATE_TTL {
        return stock_disconnected(target, Reason::LowStateStale);
    }

    readings(
        Connection {
            status: ConnectionStatus::Connected,
            source: Some(Source::StockSdk),
            reason: None,
            sdk_target: Some(target),
        },
        Source::StockSdk,
        &state.telemetry,
        Some(now),
    )
}

fn stock_disconnected(target: SdkTarget, reason: Reason) -> K1Snapshot {
    K1Snapshot::new(Connection {
        status: ConnectionStatus::Disconnected,
        source: Some(Source::StockSdk),
        reason: Some(reason),
        sdk_target: Some(target),
    })
}

fn readings(
    connection: Connection,
    source: Source,
    telemetry: &Telemetry,
    live_now: Option<Instant>,
) -> K1Snapshot {
    let mut snapshot = K1Snapshot::new(connection);

    if let Some(received) = &telemetry.low_state {
        let low_state = &received.value;
        snapshot.joints = Readout::from_sample(source, received, low_state.joints());
        snapshot.head.feedback = Readout::from_sample(source, received, low_state.head_angles());
        snapshot.imu = Readout::from_sample(source, received, low_state.imu.clone());
        snapshot.temperatures = match source {
            Source::Demo => Readout::from_sample(source, received, low_state.demo_temperatures()),
            Source::StockSdk | Source::Simulator => Readout::Unavailable {
                reason: Reason::TemperatureMappingUnverified,
            },
        };
    }

    snapshot.battery = battery_readout(source, telemetry, live_now);
    snapshot
}

fn battery_readout(
    source: Source,
    telemetry: &Telemetry,
    live_now: Option<Instant>,
) -> Readout<BatteryDisplay> {
    match &telemetry.battery {
        Some(received)
            if live_now.is_some_and(|now| now.duration_since(received.instant) >= BATTERY_TTL) =>
        {
            Readout::Unavailable {
                reason: Reason::BatteryStale,
            }
        }
        Some(received) => Readout::from_sample(source, received, received.value.into()),
        None => Readout::Unavailable {
            reason: Reason::NoBatterySample,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use telemetry::{DEMO_FIXTURE, parse_frame};

    fn target() -> SdkTarget {
        sdk_target("192.0.2.10", 0).unwrap()
    }

    #[test]
    fn failing_to_resolve_a_new_profile_leaves_no_previous_session() {
        let core = K1Core::default();
        assert_eq!(
            core.connect_from_ui(ConnectRequest::Demo {})
                .connection
                .status,
            ConnectionStatus::Demo
        );
        let result = core.connect_pinned("fixture", || Err("unreadable manifest".into()));
        assert!(result.is_err());
        let next = core.snapshot();
        assert_eq!(next.connection.status, ConnectionStatus::Disconnected);
        assert!(matches!(next.joints, Readout::Unavailable { .. }));
        assert!(next.profile.is_none());
    }

    #[test]
    fn bridge_keeps_physical_temperatures_and_expires_optional_streams_independently() {
        use telemetry::{BridgeJoints, BridgeLowState, Received};
        let now = Instant::now();
        let stale = now - LOW_STATE_TTL;
        let mut state = ReaderState::default();
        let joints = BridgeJoints {
            position: [0.; 22],
            velocity: [Some(0.); 22],
        };
        state.telemetry.bridge_joints = Some(Received::new(joints, now));
        let mut raw = [35; 22];
        raw[1] = 0;
        raw[6] = 255;
        raw[14] = 48;
        let low = || BridgeLowState {
            imu: ImuReading {
                rpy: [0.; 3],
                gyro: [0.; 3],
                acc: [0., 0., 9.81],
            },
            motor_temperature: raw,
            motor_mode: [0; 22],
        };
        state.telemetry.bridge_low_state = Some(Received::new(low(), now));
        state.telemetry.bridge_camera = Some(Received::new(
            CameraFrame {
                jpeg_base64: "/9j/2Q==".into(),
                fps: None,
            },
            stale,
        ));
        let snap = studio_snapshot(stale, &state, now);
        let Readout::Available { sample } = snap.temperatures else {
            panic!("no measured drives");
        };
        assert_eq!(sample.value.len(), 20);
        assert!(
            sample
                .value
                .iter()
                .any(|t| t.index == 14 && t.celsius == 48)
        );
        let Readout::Available { sample } = snap.joints else {
            panic!("no measured joints");
        };
        assert_eq!(sample.value[14].motor_temperature_raw, None);
        assert!(matches!(snap.imu, Readout::Available { .. }));
        assert!(matches!(
            snap.camera,
            Readout::Unavailable {
                reason: Reason::NoCameraFrame
            }
        ));
        state.telemetry.bridge_low_state = Some(Received::new(low(), stale));
        let snap = studio_snapshot(stale, &state, now);
        assert_eq!(snap.connection.status, ConnectionStatus::Connected);
        assert!(matches!(snap.imu, Readout::Unavailable { .. }));
        assert!(matches!(snap.temperatures, Readout::Unavailable { .. }));
    }

    #[test]
    fn live_connection_requires_a_fresh_low_state() {
        let start = Instant::now();
        let mut state = ReaderState::default();
        let battery = DEMO_FIXTURE.lines().nth(1).unwrap();
        state
            .telemetry
            .receive(parse_frame(battery.as_bytes()).unwrap(), start);

        let snapshot = stock_snapshot(target(), start, &state, start);
        assert_eq!(snapshot.connection.status, ConnectionStatus::Connecting);
        assert!(matches!(snapshot.battery, Readout::Unavailable { .. }));
        let snapshot = stock_snapshot(target(), start, &state, start + FIRST_SAMPLE_TIMEOUT);
        assert_eq!(snapshot.connection.status, ConnectionStatus::Disconnected);
        assert_eq!(snapshot.connection.reason, Some(Reason::LowStateTimeout));

        let low_state = DEMO_FIXTURE.lines().next().unwrap();
        state
            .telemetry
            .receive(parse_frame(low_state.as_bytes()).unwrap(), start);
        let snapshot = stock_snapshot(target(), start, &state, start);
        assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
        assert!(matches!(snapshot.joints, Readout::Available { .. }));
        assert!(matches!(snapshot.battery, Readout::Available { .. }));
        assert!(matches!(
            snapshot.temperatures,
            Readout::Unavailable {
                reason: Reason::TemperatureMappingUnverified
            }
        ));

        let snapshot = stock_snapshot(target(), start, &state, start + LOW_STATE_TTL);
        assert_eq!(snapshot.connection.status, ConnectionStatus::Disconnected);
        assert_eq!(snapshot.connection.reason, Some(Reason::LowStateStale));
        assert!(matches!(snapshot.joints, Readout::Unavailable { .. }));
        assert!(matches!(snapshot.battery, Readout::Unavailable { .. }));
    }

    #[test]
    fn missing_and_stale_battery_are_independent_of_joints() {
        let start = Instant::now();
        let mut state = ReaderState::default();
        let low_state = DEMO_FIXTURE.lines().next().unwrap();
        state.telemetry.receive(
            parse_frame(low_state.as_bytes()).unwrap(),
            start + BATTERY_TTL,
        );

        let snapshot = stock_snapshot(target(), start, &state, start + BATTERY_TTL);
        assert!(matches!(
            snapshot.battery,
            Readout::Unavailable {
                reason: Reason::NoBatterySample
            }
        ));

        let battery = DEMO_FIXTURE.lines().nth(1).unwrap();
        state
            .telemetry
            .receive(parse_frame(battery.as_bytes()).unwrap(), start);
        let snapshot = stock_snapshot(target(), start, &state, start + BATTERY_TTL);
        assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
        assert!(matches!(snapshot.joints, Readout::Available { .. }));
        assert!(matches!(
            snapshot.battery,
            Readout::Unavailable {
                reason: Reason::BatteryStale
            }
        ));
    }

    #[test]
    fn reader_exit_clears_all_live_readings_immediately() {
        let now = Instant::now();
        let state = ReaderState {
            telemetry: Telemetry::demo(now).unwrap(),
            simulator_player: None,
            stopped: Some(Reason::SdkReaderExited),
        };
        let snapshot = stock_snapshot(target(), now, &state, now);
        assert_eq!(snapshot.connection.status, ConnectionStatus::Disconnected);
        assert_eq!(snapshot.connection.reason, Some(Reason::SdkReaderExited));
        assert!(matches!(snapshot.imu, Readout::Unavailable { .. }));
        assert!(matches!(
            snapshot.head.feedback,
            Readout::Unavailable { .. }
        ));
    }
}
