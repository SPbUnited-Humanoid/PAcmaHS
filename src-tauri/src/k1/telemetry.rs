use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Read};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use super::dto::{CameraFrame, HeadAngles, JointTemperature, Odometry};

// Serial feedback order, from JointIndexK1. The ankle labels keep the SDK's
// upper/lower ordering until the mapping to Studio joint names is verified.
const JOINT_NAMES: [&str; 22] = [
    "head_yaw",
    "head_pitch",
    "left_shoulder_pitch",
    "left_shoulder_roll",
    "left_elbow_pitch",
    "left_elbow_yaw",
    "right_shoulder_pitch",
    "right_shoulder_roll",
    "right_elbow_pitch",
    "right_elbow_yaw",
    "left_hip_pitch",
    "left_hip_roll",
    "left_hip_yaw",
    "left_knee_pitch",
    "left_ankle_upper",
    "left_ankle_lower",
    "right_hip_pitch",
    "right_hip_roll",
    "right_hip_yaw",
    "right_knee_pitch",
    "right_ankle_upper",
    "right_ankle_lower",
];

const FRAME_VERSION: u8 = 1;
const MAX_FRAME_BYTES: u64 = 16 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MotorState {
    position_rad: f32,
    velocity_rad_s: f32,
    estimated_torque_nm: f32,
    motor_mode_raw: u8,
    motor_temperature_raw: u8,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JointReading {
    pub index: usize,
    pub name: &'static str,
    pub position_rad: f32,
    pub velocity_rad_s: Option<f32>,
    pub estimated_torque_nm: Option<f32>,
    pub motor_mode_raw: Option<u8>,
    pub motor_temperature_raw: Option<u8>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ImuReading {
    pub rpy: [f32; 3],
    pub gyro: [f32; 3],
    pub acc: [f32; 3],
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LowState {
    serial: [MotorState; JOINT_NAMES.len()],
    pub imu: ImuReading,
}

impl LowState {
    pub fn joints(&self) -> Vec<JointReading> {
        self.serial
            .iter()
            .zip(JOINT_NAMES)
            .enumerate()
            .map(|(index, (motor, name))| JointReading {
                index,
                name,
                position_rad: motor.position_rad,
                velocity_rad_s: Some(motor.velocity_rad_s),
                estimated_torque_nm: Some(motor.estimated_torque_nm),
                motor_mode_raw: Some(motor.motor_mode_raw),
                motor_temperature_raw: Some(motor.motor_temperature_raw),
            })
            .collect()
    }

    pub fn head_angles(&self) -> HeadAngles {
        HeadAngles {
            yaw_rad: self.serial[0].position_rad,
            pitch_rad: self.serial[1].position_rad,
        }
    }

    pub fn demo_temperatures(&self) -> Vec<JointTemperature> {
        self.serial
            .iter()
            .enumerate()
            .map(|(index, motor)| JointTemperature {
                index,
                celsius: motor.motor_temperature_raw,
            })
            .collect()
    }

    fn is_finite(&self) -> bool {
        self.serial.iter().all(|motor| {
            motor.position_rad.is_finite()
                && motor.velocity_rad_s.is_finite()
                && motor.estimated_torque_nm.is_finite()
        }) && self
            .imu
            .rpy
            .into_iter()
            .chain(self.imu.gyro)
            .chain(self.imu.acc)
            .all(f32::is_finite)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Battery {
    pub percent: f32,
    pub voltage_v: f32,
    pub current_a: f32,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Frame {
    LowState { version: u8, data: Box<LowState> },
    Battery { version: u8, data: Battery },
}

pub(super) fn parse_frame(line: &[u8]) -> Option<Frame> {
    let frame = serde_json::from_slice(line).ok()?;
    let valid = match &frame {
        Frame::LowState { version, data } => *version == FRAME_VERSION && data.is_finite(),
        Frame::Battery { version, data } => {
            *version == FRAME_VERSION
                && (0.0..=100.0).contains(&data.percent)
                && data.voltage_v.is_finite()
                && data.current_a.is_finite()
        }
    };
    valid.then_some(frame)
}

// Return complete records only, retaining the buffer across reads. Stop on
// an oversized record so no suffix of it can be accepted as another sample.
pub(super) fn read_frame(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    let size = input.take(MAX_FRAME_BYTES + 1).read_until(b'\n', line)?;
    if size as u64 > MAX_FRAME_BYTES || (size != 0 && !line.ends_with(b"\n")) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incomplete or oversized K1 SDK record",
        ));
    }
    Ok(size != 0)
}

pub(super) struct Received<T> {
    pub instant: Instant,
    pub received_at_ms: u64,
    pub value: T,
}

impl<T> Received<T> {
    pub(super) fn new(value: T, instant: Instant) -> Self {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        Self {
            instant,
            received_at_ms: u64::try_from(millis).unwrap_or(u64::MAX),
            value,
        }
    }
}

pub(super) const DEMO_FIXTURE: &str = include_str!("../../fixtures/k1-demo.ndjson");

pub(super) struct BridgeJoints {
    pub position: [f32; 22],
    pub velocity: [Option<f32>; 22],
}

pub(super) struct BridgeLowState {
    pub imu: ImuReading,
    // These are physical actuators, not the kinematic ankle pitch/roll axes.
    pub motor_temperature: [u8; 22],
    pub motor_mode: [u8; 22],
}

#[derive(Default)]
pub(super) struct Telemetry {
    pub low_state: Option<Received<Box<LowState>>>,
    pub bridge_joints: Option<Received<BridgeJoints>>,
    pub bridge_low_state: Option<Received<BridgeLowState>>,
    pub stock_preview: Option<Received<Option<f32>>>,
    pub bridge_camera: Option<Received<CameraFrame>>,
    pub bridge_odometry: Option<Received<Odometry>>,
    pub battery: Option<Received<Battery>>,
}

impl Telemetry {
    pub fn receive(&mut self, frame: Frame, now: Instant) {
        match frame {
            Frame::LowState { data, .. } => self.low_state = Some(Received::new(data, now)),
            Frame::Battery { data, .. } => self.battery = Some(Received::new(data, now)),
        }
    }

    pub fn demo(now: Instant) -> Option<Self> {
        let mut telemetry = Self::default();
        for line in DEMO_FIXTURE.lines() {
            telemetry.receive(parse_frame(line.as_bytes())?, now);
        }
        (telemetry.low_state.is_some() && telemetry.battery.is_some()).then_some(telemetry)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_is_versioned_and_requires_exactly_22_serial_joints() {
        let low_state = DEMO_FIXTURE.lines().next().unwrap();
        assert!(parse_frame(low_state.as_bytes()).is_some());

        let unknown_version = low_state.replace("\"version\":1", "\"version\":2");
        assert!(parse_frame(unknown_version.as_bytes()).is_none());

        let mut invalid_count: serde_json::Value = serde_json::from_str(low_state).unwrap();
        invalid_count["data"]["serial"]
            .as_array_mut()
            .unwrap()
            .pop();
        assert!(parse_frame(&serde_json::to_vec(&invalid_count).unwrap()).is_none());

        let overflow = low_state.replacen("0.15", "1e80", 1);
        assert!(parse_frame(overflow.as_bytes()).is_none());
    }

    #[test]
    fn battery_is_percent_and_preserves_a_real_zero() {
        let battery = |percent| {
            format!(
                "{{\"kind\":\"battery\",\"version\":1,\"data\":{{\"percent\":{percent},\"voltageV\":45,\"currentA\":-1}}}}"
            )
        };
        let Some(Frame::Battery { data, .. }) = parse_frame(battery(0).as_bytes()) else {
            panic!("a zero state of charge is valid");
        };
        assert_eq!(data.percent, 0.0);
        assert_eq!(data.current_a, -1.0);
        assert!(parse_frame(battery(101).as_bytes()).is_none());
        assert!(parse_frame(battery(-1).as_bytes()).is_none());
    }

    #[test]
    fn framing_rejects_truncated_overlong_and_unterminated_records() {
        let mut line = Vec::new();
        let mut input = DEMO_FIXTURE.as_bytes();
        assert!(read_frame(&mut input, &mut line).unwrap());
        assert!(parse_frame(&line).is_some());
        assert!(read_frame(&mut input, &mut line).unwrap());
        assert!(parse_frame(&line).is_some());
        assert!(!read_frame(&mut input, &mut line).unwrap());
        assert!(read_frame(&mut b"{\"kind\":\"battery\"}".as_slice(), &mut line).is_err());
        let overlong = vec![b' '; MAX_FRAME_BYTES as usize + 8];
        assert!(read_frame(&mut overlong.as_slice(), &mut line).is_err());
        assert_eq!(line.len() as u64, MAX_FRAME_BYTES + 1);
    }
}
