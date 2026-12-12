use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;

use super::telemetry::{Battery, ImuReading, JointReading, Received};

#[derive(Debug, Deserialize)]
#[serde(
    tag = "source",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ConnectRequest {
    Demo {},
    StockSdk {
        host_ipv4: String,
        #[serde(default)]
        domain_id: u16,
    },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdkTarget {
    pub host_ipv4: Ipv4Addr,
    pub domain_id: u16,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Demo,
    StockSdk,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionStatus {
    Disconnected,
    Unavailable,
    Connecting,
    Connected,
    Demo,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    NotConnected,
    UserDisconnected,
    UnsupportedHost,
    InvalidHostIpv4,
    InvalidDomainId,
    TargetIdentityUnverified,
    SdkReaderNotConfigured,
    SdkReaderStartFailed,
    SdkReaderExited,
    SdkReaderOutputInvalid,
    WaitingForLowState,
    LowStateTimeout,
    LowStateStale,
    NoBatterySample,
    NoImuSample,
    NoOdometrySample,
    NoCameraFrame,
    BatteryStale,
    TemperatureMappingUnverified,
    CameraTransportUnverified,
    WriteDisabled,
    DemoFixtureInvalid,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub status: ConnectionStatus,
    pub source: Option<Source>,
    pub reason: Option<Reason>,
    pub sdk_target: Option<SdkTarget>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample<T> {
    pub received_at_ms: u64,
    pub value: T,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Readout<T> {
    Unavailable { reason: Reason },
    Available { sample: Sample<T> },
    Demo { sample: Sample<T> },
}

impl<T> Readout<T> {
    pub(super) fn from_sample<U>(source: Source, received: &Received<U>, value: T) -> Self {
        let sample = Sample {
            received_at_ms: received.received_at_ms,
            value,
        };
        match source {
            Source::Demo => Self::Demo { sample },
            Source::StockSdk => Self::Available { sample },
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Unavailable {
    Unavailable { reason: Reason },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadAngles {
    pub yaw_rad: f32,
    pub pitch_rad: f32,
}

#[derive(Debug, Serialize)]
pub struct HeadModule {
    pub feedback: Readout<HeadAngles>,
    pub control: Unavailable,
}

#[derive(Debug, Serialize)]
pub struct JointTemperature {
    pub index: usize,
    pub celsius: u8,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraFrame {
    pub jpeg_base64: String,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Odometry {
    pub x: f32,
    pub y: f32,
    pub theta: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatteryDisplay {
    pub percent: f32,
    pub voltage_v: Option<f32>,
    pub current_a: Option<f32>,
}
impl From<Battery> for BatteryDisplay {
    fn from(value: Battery) -> Self {
        Self {
            percent: value.percent,
            voltage_v: Some(value.voltage_v),
            current_a: Some(value.current_a),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct K1Snapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<super::RobotChoice>,
    pub connection: Connection,
    #[serde(rename = "stockPreviewAtMs", skip_serializing_if = "Option::is_none")]
    pub stock_preview_at_ms: Option<u64>,
    #[serde(rename = "canSetRobotMode", skip_serializing_if = "std::ops::Not::not")]
    pub can_set_robot_mode: bool,
    #[serde(
        rename = "canRunRobotActions",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub can_run_robot_actions: bool,
    pub joints: Readout<Vec<JointReading>>,
    pub camera: Readout<CameraFrame>,
    pub motion: Unavailable,
    pub head: HeadModule,
    pub battery: Readout<BatteryDisplay>,
    pub temperatures: Readout<Vec<JointTemperature>>,
    pub imu: Readout<ImuReading>,
    pub odometry: Readout<Odometry>,
}

impl K1Snapshot {
    pub(super) fn new(connection: Connection) -> Self {
        let reason = connection.reason.unwrap_or(Reason::WaitingForLowState);
        Self {
            profile: None,
            stock_preview_at_ms: None,
            can_set_robot_mode: false,
            can_run_robot_actions: false,
            connection,
            joints: Readout::Unavailable { reason },
            camera: Readout::Unavailable {
                reason: Reason::CameraTransportUnverified,
            },
            motion: Unavailable::Unavailable {
                reason: Reason::WriteDisabled,
            },
            head: HeadModule {
                feedback: Readout::Unavailable { reason },
                control: Unavailable::Unavailable {
                    reason: Reason::WriteDisabled,
                },
            },
            battery: Readout::Unavailable { reason },
            temperatures: Readout::Unavailable { reason },
            imu: Readout::Unavailable { reason },
            odometry: Readout::Unavailable { reason },
        }
    }
}
