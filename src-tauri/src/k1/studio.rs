use super::{
    Reason,
    sdk::ReaderState,
    telemetry::{BridgeJoints, Received},
};
use serde::Deserialize;
use serde_json::json;
use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig};

const PROTOCOL: &str = "ros.websocket.v1";
const SOCKET_TIMEOUT: Duration = Duration::from_millis(300);

pub(super) struct StudioReader {
    state: Arc<Mutex<ReaderState>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl StudioReader {
    pub fn start(host: Ipv4Addr) -> io::Result<Self> {
        let state = Arc::new(Mutex::new(ReaderState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (worker_state, worker_stop) = (state.clone(), stop.clone());
        let worker = thread::Builder::new()
            .name("k1-studio-reader".into())
            .spawn(move || {
                let reason = read(host, &worker_stop, &worker_state)
                    .err()
                    .unwrap_or(Reason::SdkReaderExited);
                worker_state.lock().unwrap().stopped = Some(reason);
            })?;
        Ok(Self {
            state,
            stop,
            worker: Some(worker),
        })
    }

    pub fn state(&self) -> MutexGuard<'_, ReaderState> {
        self.state.lock().unwrap()
    }
}

impl Drop for StudioReader {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

// Interrupt handshake/data reads on disconnect even if the peer keeps sending fragments.
struct Transport<'a> {
    stream: TcpStream,
    stop: &'a AtomicBool,
    handshake_deadline: Option<Instant>,
}

impl Transport<'_> {
    fn check(&self) -> io::Result<()> {
        if self.stop.load(Ordering::Relaxed)
            || self.handshake_deadline.is_some_and(|t| Instant::now() >= t)
        {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "Studio reader stopped",
            ));
        }
        Ok(())
    }
}
impl Read for Transport<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.check()?;
        self.stream.read(buf)
    }
}
impl Write for Transport<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.check()?;
        self.stream.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.check()?;
        self.stream.flush()
    }
}

#[derive(Deserialize)]
struct Channel {
    id: u32,
    topic: String,
    encoding: String,
    #[serde(rename = "schemaName")]
    schema_name: String,
}

fn read(host: Ipv4Addr, stop: &AtomicBool, state: &Mutex<ReaderState>) -> Result<(), Reason> {
    let fail = |_| Reason::SdkReaderStartFailed;
    let addr = SocketAddr::from((host, 8765));
    let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|error| {
        if cfg!(debug_assertions) {
            eprintln!("K1 bridge TCP: {error}");
        }
        Reason::SdkReaderStartFailed
    })?;
    tcp.set_read_timeout(Some(SOCKET_TIMEOUT)).map_err(fail)?;
    tcp.set_write_timeout(Some(SOCKET_TIMEOUT)).map_err(fail)?;
    let mut request = format!("ws://{host}:8765/")
        .into_client_request()
        .map_err(|_| Reason::SdkReaderStartFailed)?;
    request
        .headers_mut()
        .insert("sec-websocket-protocol", PROTOCOL.parse().unwrap());
    let config = WebSocketConfig::default()
        .max_message_size(Some(2 * 1024 * 1024))
        .max_frame_size(Some(2 * 1024 * 1024));
    let transport = Transport {
        stream: tcp,
        stop,
        handshake_deadline: Some(Instant::now() + Duration::from_secs(2)),
    };
    let (mut socket, response) =
        tungstenite::client::client_with_config(request, transport, Some(config)).map_err(
            |error| {
                if cfg!(debug_assertions) {
                    eprintln!("K1 bridge handshake: {error}");
                }
                Reason::SdkReaderStartFailed
            },
        )?;
    if response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        != Some(PROTOCOL)
    {
        return Err(Reason::SdkReaderOutputInvalid);
    }

    socket.get_mut().handshake_deadline = None;
    let mut matched = None;
    let mut next = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        match socket.read() {
            Ok(Message::Text(text)) => {
                let v: serde_json::Value =
                    serde_json::from_str(&text).map_err(|_| Reason::SdkReaderOutputInvalid)?;
                if v["op"] == "advertise" {
                    let channels: Vec<Channel> = serde_json::from_value(v["channels"].clone())
                        .map_err(|_| Reason::SdkReaderOutputInvalid)?;
                    for channel in channels {
                        if channel.topic != "/joint_states"
                            || channel.encoding != "cdr"
                            || channel.schema_name != "sensor_msgs/msg/JointState"
                        {
                            continue;
                        }
                        if matched == Some(channel.id) {
                            continue;
                        }
                        if matched.is_some() {
                            return Err(Reason::TargetIdentityUnverified);
                        }
                        // This is the only data operation the client can send.
                        socket
                            .send(Message::Text(
                                json!({"op":"subscribe","subscriptions":[
                                    {"id":1,"channelId":channel.id}
                                ]})
                                .to_string()
                                .into(),
                            ))
                            .map_err(|_| Reason::SdkReaderExited)?;
                        matched = Some(channel.id);
                    }
                } else if v["op"] == "unadvertise"
                    && matched.is_some_and(|id| {
                        v["channelIds"]
                            .as_array()
                            .is_some_and(|ids| ids.iter().any(|v| v == id))
                    })
                {
                    return Err(Reason::SdkReaderExited);
                }
            }
            Ok(Message::Binary(bytes))
                if matched.is_some()
                    && bytes.get(..5) == Some(&[1, 1, 0, 0, 0])
                    && Instant::now() >= next =>
            {
                if let Some(frame) = bytes.get(13..).and_then(decode_joint_state) {
                    let now = Instant::now();
                    next = now + Duration::from_millis(40);
                    state.lock().unwrap().telemetry.bridge_joints = Some(Received::new(frame, now));
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(Message::Ping(_)) => {
                socket.flush().map_err(|_| Reason::SdkReaderExited)?;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(_) => return Err(Reason::SdkReaderExited),
        }
    }
    Ok(())
}

pub(super) const NAMES: [&str; 22] = [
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
    "left_ankle_pitch",
    "left_ankle_roll",
    "right_hip_pitch",
    "right_hip_roll",
    "right_hip_yaw",
    "right_knee_pitch",
    "right_ankle_pitch",
    "right_ankle_roll",
];

struct Cdr<'a> {
    bytes: &'a [u8],
    offset: usize,
}
impl<'a> Cdr<'a> {
    fn take(&mut self, n: usize, align: usize) -> Option<&'a [u8]> {
        let offset = self.offset.next_multiple_of(align);
        self.offset = offset.checked_add(n)?;
        self.bytes.get(offset..self.offset)
    }
    fn count(&mut self) -> Option<usize> {
        Some(u32::from_le_bytes(self.take(4, 4)?.try_into().ok()?) as usize)
    }
    fn string(&mut self) -> Option<&'a str> {
        let n = self.count()?;
        if !(1..=128).contains(&n) {
            return None;
        }
        let bytes = self.take(n, 1)?.strip_suffix(&[0])?;
        std::str::from_utf8(bytes).ok()
    }
    fn values(&mut self) -> Option<Vec<f32>> {
        let n = self.count()?;
        if n != 0 && n != NAMES.len() {
            return None;
        }
        (0..n)
            .map(|_| {
                let v = f64::from_le_bytes(self.take(8, 8)?.try_into().ok()?) as f32;
                v.is_finite().then_some(v)
            })
            .collect()
    }
}

fn decode_joint_state(bytes: &[u8]) -> Option<BridgeJoints> {
    if !(4..=4096).contains(&bytes.len()) || bytes.get(..2)? != [0, 1] {
        return None;
    }
    let mut c = Cdr {
        bytes: &bytes[4..],
        offset: 0,
    };
    c.take(8, 4)?; // ROS timestamp; freshness uses receive time.
    c.string()?; // frame_id
    if c.count()? != NAMES.len() {
        return None;
    }
    let mut order = [usize::MAX; NAMES.len()];
    for idx in 0..NAMES.len() {
        let wire = c.string()?.strip_suffix("_joint")?;
        let name = match wire {
            "aahead_yaw" | "aahead_pitch" | "aaleft_shoulder_pitch" | "aaright_shoulder_pitch" => {
                &wire[2..]
            }
            _ => wire,
        };
        let slot = NAMES.iter().position(|v| *v == name)?;
        if order[slot] != usize::MAX {
            return None;
        }
        order[slot] = idx;
    }
    let position = c.values()?;
    let velocity = c.values()?;
    let _effort = c.values()?; // Do not label ROS effort as measured motor torque.
    if c.offset != c.bytes.len() || position.len() != NAMES.len() {
        return None;
    }
    Some(BridgeJoints {
        position: order.map(|idx| position[idx]),
        velocity: order.map(|idx| velocity.get(idx).copied()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn align(bytes: &mut Vec<u8>, n: usize) {
        bytes.resize(bytes.len().next_multiple_of(n), 0);
    }
    fn num(bytes: &mut Vec<u8>, n: u32) {
        align(bytes, 4);
        bytes.extend(n.to_le_bytes());
    }
    fn text(bytes: &mut Vec<u8>, s: &str) {
        num(bytes, s.len() as u32 + 1);
        bytes.extend(s.as_bytes());
        bytes.push(0);
    }
    fn frame(duplicate: bool) -> Vec<u8> {
        let mut b = Vec::new();
        num(&mut b, 0);
        num(&mut b, 0);
        text(&mut b, "");
        num(&mut b, NAMES.len() as u32);
        for (i, n) in NAMES.iter().rev().enumerate() {
            let n = if duplicate && i == 1 { NAMES[21] } else { n };
            text(
                &mut b,
                &format!("{}{}_joint", if n == "head_yaw" { "aa" } else { "" }, n),
            );
        }
        num(&mut b, NAMES.len() as u32);
        for i in 0..NAMES.len() {
            align(&mut b, 8);
            b.extend((i as f64).to_le_bytes());
        }
        num(&mut b, 0);
        num(&mut b, 0);
        [[0, 1, 0, 0].as_slice(), &b].concat()
    }
    #[test]
    fn maps_by_name_and_never_fills_absent_velocity() {
        let f = decode_joint_state(&frame(false)).unwrap();
        assert_eq!(f.position[0], 21.);
        assert_eq!(f.position[21], 0.);
        assert!(f.velocity.iter().all(Option::is_none));
    }
    #[test]
    fn rejects_duplicates_and_truncation() {
        assert!(decode_joint_state(&[0, 1]).is_none());
        assert!(decode_joint_state(&frame(true)).is_none());
        let mut f = frame(false);
        f.pop();
        assert!(decode_joint_state(&f).is_none());
    }
}
