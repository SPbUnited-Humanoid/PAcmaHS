use prost::Message;

#[derive(Message)]
struct Envelope {
    #[prost(uint32, tag = "1")]
    kind: u32,
    #[prost(string, tag = "2")]
    id: String,
    #[prost(bytes, tag = "3")]
    payload: Vec<u8>,
}

#[derive(Message)]
struct Status {
    #[prost(bytes, optional, tag = "2")]
    robot_info: Option<Vec<u8>>,
    #[prost(message, optional, tag = "6")]
    battery: Option<Battery>,
}

#[derive(Message)]
struct Battery {
    #[prost(string, tag = "1")]
    name: String,
    #[prost(float, optional, tag = "3")]
    soc: Option<f32>,
}

#[derive(Message)]
struct Camera {
    #[prost(bytes, tag = "1")]
    jpeg: Vec<u8>,
}

#[derive(Message)]
struct RobotInfo {
    #[prost(string, tag = "1")]
    serial: String,
}

pub(super) fn serial(bytes: &[u8]) -> Option<String> {
    let packet = Envelope::decode(bytes).ok()?;
    uuid::Uuid::parse_str(&packet.id).ok()?;
    if packet.kind != 10_000 {
        return None;
    }
    let status = Status::decode(packet.payload.as_slice()).ok()?;
    let serial = RobotInfo::decode(status.robot_info?.as_slice())
        .ok()?
        .serial;
    super::valid_robot_serial(&serial).then_some(serial)
}

pub(super) enum Frame {
    Status { percent: Option<f32> },
    Jpeg(Vec<u8>),
}

/// The tested firmware broadcasts status and camera packets without a request.
/// Unknown and malformed packets must not become a fresh sample.
pub(super) fn decode(bytes: &[u8]) -> Option<Frame> {
    let packet = Envelope::decode(bytes).ok()?;
    uuid::Uuid::parse_str(&packet.id).ok()?;
    match packet.kind {
        10_000 => {
            let status = Status::decode(packet.payload.as_slice()).ok()?;
            if status.robot_info?.is_empty() {
                return None;
            }
            let battery = status.battery?;
            if battery.name != "battery" {
                return None;
            }
            let percent = match battery.soc {
                Some(value) if (0. ..=100.).contains(&value) => Some(value),
                Some(_) => return None,
                None => None,
            };
            Some(Frame::Status { percent })
        }
        10_001 => {
            let camera = Camera::decode(packet.payload.as_slice()).ok()?;
            (camera.jpeg.starts_with(&[0xff, 0xd8, 0xff]) && camera.jpeg.ends_with(&[0xff, 0xd9]))
                .then_some(Frame::Jpeg(camera.jpeg))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(kind: u32, payload: impl Message) -> Vec<u8> {
        Envelope {
            kind,
            id: "01234567-89ab-cdef-0123-456789abcdef".into(),
            payload: payload.encode_to_vec(),
        }
        .encode_to_vec()
    }

    #[test]
    fn reads_serial_only_from_robot_info_in_a_stock_status_frame() {
        let status = |value: &str| Status {
            robot_info: Some(
                RobotInfo {
                    serial: value.to_string(),
                }
                .encode_to_vec(),
            ),
            battery: None,
        };
        assert_eq!(
            serial(&packet(10_000, status("01032026080001"))).as_deref(),
            Some("01032026080001")
        );
        assert!(serial(&packet(10_001, status("01032026080001"))).is_none());
        assert!(serial(&packet(10_000, status("robot"))).is_none());
    }

    #[test]
    fn stock_status_distinguishes_explicit_zero_missing_and_invalid() {
        let status = |soc| {
            packet(
                10_000,
                Status {
                    robot_info: Some(vec![1]),
                    battery: Some(Battery {
                        name: "battery".into(),
                        soc,
                    }),
                },
            )
        };
        assert!(matches!(
            decode(&status(Some(0.))),
            Some(Frame::Status { percent: Some(0.) })
        ));
        assert!(matches!(
            decode(&status(None)),
            Some(Frame::Status { percent: None })
        ));
        assert!(decode(&status(Some(f32::NAN))).is_none());
        assert!(decode(&status(Some(101.))).is_none());
    }

    #[test]
    fn stock_camera_uses_only_the_typed_image_field() {
        let jpeg = vec![0xff, 0xd8, 0xff, 0xff, 0xd9];
        assert!(
            matches!(decode(&packet(10_001, Camera { jpeg: jpeg.clone() })), Some(Frame::Jpeg(p)) if p == jpeg)
        );
        assert!(
            decode(&packet(
                10_001,
                Camera {
                    jpeg: vec![0xff, 0xd8, 0xff]
                }
            ))
            .is_none()
        );
        assert!(decode(&packet(10_002, Camera { jpeg })).is_none());
    }
}
