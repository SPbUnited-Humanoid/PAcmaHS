use super::dto::SimulatorPlayer;
use super::{
    Battery, CameraFrame, ImuReading, Odometry, Reason,
    sdk::ReaderState,
    sim_camera::SimulatorCamera,
    telemetry::{BridgeJoints, BridgeLowState, Received, Telemetry},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::VecDeque,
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
const CAMERA_SLOT: usize = 3;

#[derive(Default)]
struct CameraRate(VecDeque<Instant>);

impl CameraRate {
    fn record(&mut self, now: Instant) -> Option<f64> {
        // Count validated frames from the bridge, not IPC polls or retained JPEGs.
        // Bound both the interval and memory for high-rate or stalled sources.
        while self.0.front().is_some_and(|first| {
            now.saturating_duration_since(*first) > Duration::from_secs(2) || self.0.len() >= 256
        }) {
            self.0.pop_front();
        }
        self.0.push_back(now);
        let span = now.saturating_duration_since(*self.0.front()?);
        (span >= Duration::from_millis(350)).then(|| (self.0.len() - 1) as f64 / span.as_secs_f64())
    }
}

fn adopt_simulator_player(
    state: &mut ReaderState,
    source: SimulatorPlayer,
    now: Instant,
) -> Result<bool, Reason> {
    let valid_id = matches!(
        source.id.as_str(),
        "blue-1" | "blue-2" | "blue-3" | "red-1" | "red-2" | "red-3"
    );
    if !valid_id || !(1..=(1u64 << 53) - 1).contains(&source.epoch) {
        return Err(Reason::SdkReaderOutputInvalid);
    }
    if let Some((current, _)) = &state.simulator_player {
        if current == &source {
            return Ok(false);
        }
        if current.epoch >= source.epoch {
            return Err(Reason::SdkReaderOutputInvalid);
        }
    }
    state.telemetry = Telemetry::default();
    state.simulator_player = Some((source, now));
    Ok(true)
}

fn save_camera(jpeg: &[u8], fps: Option<f64>, now: Instant, state: &Mutex<ReaderState>) {
    let frame = CameraFrame {
        jpeg_base64: BASE64.encode(jpeg),
        fps,
    };
    state.lock().unwrap().telemetry.bridge_camera = Some(Received::new(frame, now));
}

pub(super) struct StudioReader {
    state: Arc<Mutex<ReaderState>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    pub simulator_camera: Option<Arc<SimulatorCamera>>,
}

impl StudioReader {
    pub fn start(host: Ipv4Addr) -> io::Result<Self> {
        if !host.is_private() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected private K1 address",
            ));
        }
        Self::spawn(None, move |stop, state, _| read(host, stop, state))
    }

    pub fn simulator() -> io::Result<Self> {
        // Do not call the robot entry point, even when the stand is offline:
        // no DNS, other ports, profile lookup or hardware fallback.
        Self::spawn(Some(SimulatorCamera::new()), |stop, state, video| {
            let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 8765));
            let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(2))
                .map_err(|_| Reason::SdkReaderStartFailed)?;
            if tcp.peer_addr().ok() != Some(addr) {
                return Err(Reason::TargetIdentityUnverified);
            }
            read_bridge(tcp, Ipv4Addr::LOCALHOST, stop, state, video)
        })
    }

    fn spawn(
        simulator_camera: Option<Arc<SimulatorCamera>>,
        run: impl FnOnce(
            &AtomicBool,
            &Mutex<ReaderState>,
            Option<&SimulatorCamera>,
        ) -> Result<(), Reason>
        + Send
        + 'static,
    ) -> io::Result<Self> {
        let state = Arc::new(Mutex::new(ReaderState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (worker_state, worker_stop) = (state.clone(), stop.clone());
        let video = simulator_camera.clone();
        let worker = thread::Builder::new()
            .name("k1-studio-reader".into())
            .spawn(move || {
                let reason = run(&worker_stop, &worker_state, video.as_deref())
                    .err()
                    .unwrap_or(Reason::SdkReaderExited);
                worker_state.lock().unwrap().stopped = Some(reason);
                if let Some(video) = video {
                    video.close();
                }
            })?;
        Ok(Self {
            state,
            stop,
            worker: Some(worker),
            simulator_camera,
        })
    }

    pub fn state(&self) -> MutexGuard<'_, ReaderState> {
        self.state.lock().unwrap()
    }
}

impl Drop for StudioReader {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(video) = &self.simulator_camera {
            video.close();
        }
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
    let addr = SocketAddr::from((host, 8765));
    let tcp = match TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
        Ok(tcp) => tcp,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::TimedOut
            ) =>
        {
            return read_stock(host, stop, state);
        }
        Err(_) => return Err(Reason::SdkReaderStartFailed),
    };
    read_bridge(tcp, host, stop, state, None)
}

fn source_matches(host: Ipv4Addr, headers: &tungstenite::http::HeaderMap) -> bool {
    // A cross-wiring guard, not authentication of a local process.
    let mut markers = headers.get_all("x-pacmahs-source").iter();
    if host == Ipv4Addr::LOCALHOST {
        markers.next().is_some_and(|v| v == "k1-simulator-v1") && markers.next().is_none()
    } else {
        host.is_private() && markers.next().is_none()
    }
}

fn read_bridge(
    tcp: TcpStream,
    host: Ipv4Addr,
    stop: &AtomicBool,
    state: &Mutex<ReaderState>,
    video: Option<&SimulatorCamera>,
) -> Result<(), Reason> {
    let fail = |_| Reason::SdkReaderStartFailed;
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

    if !source_matches(host, response.headers()) {
        return Err(Reason::TargetIdentityUnverified);
    }
    socket.get_mut().handshake_deadline = None;
    let mut matched = [None; TOPICS.len()];
    let mut camera_rate = CameraRate::default();
    let mut next = [Instant::now(); TOPICS.len()];
    while !stop.load(Ordering::Relaxed) {
        match socket.read() {
            Ok(Message::Text(text)) => {
                let v: serde_json::Value =
                    serde_json::from_str(&text).map_err(|_| Reason::SdkReaderOutputInvalid)?;
                if v["op"] == "advertise" {
                    let channels: Vec<Channel> = serde_json::from_value(v["channels"].clone())
                        .map_err(|_| Reason::SdkReaderOutputInvalid)?;
                    let mut subscriptions = Vec::new();
                    for c in channels {
                        if c.encoding != "cdr"
                            || (host == Ipv4Addr::LOCALHOST && c.topic == "/battery_state")
                        {
                            continue;
                        }
                        let Some(i) = TOPICS.iter().position(|(topic, schema, _)| {
                            c.topic == *topic && c.schema_name == *schema
                        }) else {
                            continue;
                        };
                        if matched[i] == Some(c.id) {
                            continue;
                        }
                        if matched[i].is_some() || matched.contains(&Some(c.id)) {
                            return Err(Reason::TargetIdentityUnverified);
                        }
                        subscriptions.push(json!({"id":i+1, "channelId":c.id}));
                        matched[i] = Some(c.id);
                    }
                    if !subscriptions.is_empty() {
                        // This is the only application operation we send: no publish, services,
                        // parameter writes or device commands, even when the bridge offers them.
                        socket
                            .send(Message::Text(
                                json!({"op":"subscribe","subscriptions":subscriptions})
                                    .to_string()
                                    .into(),
                            ))
                            .map_err(|_| Reason::SdkReaderExited)?;
                    }
                } else if host == Ipv4Addr::LOCALHOST && v["op"] == "pacmahsSource" {
                    let source = serde_json::from_value(v["source"].clone())
                        .map_err(|_| Reason::SdkReaderOutputInvalid)?;
                    let now = Instant::now();
                    if adopt_simulator_player(&mut state.lock().unwrap(), source, now)? {
                        camera_rate = CameraRate::default();
                        if let Some(video) = video {
                            video.clear();
                        }
                        next.fill(now);
                    }
                } else if v["op"] == "unadvertise" {
                    let mut state = state.lock().unwrap();
                    for (i, slot) in matched.iter_mut().enumerate() {
                        if slot.is_some_and(|id| {
                            v["channelIds"]
                                .as_array()
                                .is_some_and(|ids| ids.iter().any(|v| v == id))
                        }) {
                            if i == 0 {
                                return Err(Reason::SdkReaderExited);
                            }
                            *slot = None;
                            if i == CAMERA_SLOT {
                                camera_rate = CameraRate::default();
                                if let Some(video) = video {
                                    video.clear();
                                }
                            }
                            clear_topic(i, &mut state.telemetry);
                        }
                    }
                }
            }
            Ok(Message::Binary(bytes)) => {
                let Some(i) = subscription_slot(&bytes).filter(|i| matched[*i].is_some()) else {
                    continue;
                };
                let now = Instant::now();
                if i == CAMERA_SLOT {
                    if let Some(jpeg) = decode_camera(&bytes[13..]) {
                        let fps = camera_rate.record(now);
                        if let Some(video) = video {
                            let frame = CameraFrame {
                                jpeg_base64: BASE64.encode(jpeg),
                                fps,
                            };
                            let mut state = state.lock().unwrap();
                            let player = state
                                .simulator_player
                                .as_ref()
                                .map(|(player, _)| player.clone());
                            // Keep core consumers compatible, but omit this from the simulator UI telemetry IPC.
                            state.telemetry.bridge_camera = Some(Received::new(frame.clone(), now));
                            video.push(player, frame);
                        } else if now >= next[i] {
                            save_camera(jpeg, fps, now, state);
                            next[i] = now + Duration::from_millis(TOPICS[i].2);
                        }
                    }
                } else if now >= next[i] {
                    next[i] = now + Duration::from_millis(TOPICS[i].2);
                    receive_topic(i, &bytes[13..], now, state);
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

pub(super) fn read_serial(host: Ipv4Addr) -> Option<String> {
    let timeout = Duration::from_secs(2);
    let deadline = Instant::now() + timeout;
    let tcp =
        TcpStream::connect_timeout(&SocketAddr::from((host, 51111)), Duration::from_millis(650))
            .ok()?;
    tcp.set_read_timeout(Some(SOCKET_TIMEOUT)).ok()?;
    tcp.set_write_timeout(Some(SOCKET_TIMEOUT)).ok()?;
    let stop = AtomicBool::new(false);
    let transport = Transport {
        stream: tcp,
        stop: &stop,
        handshake_deadline: Some(deadline),
    };
    let config = WebSocketConfig::default()
        .max_message_size(Some(512 * 1024))
        .max_frame_size(Some(512 * 1024));
    let (mut socket, _) = tungstenite::client::client_with_config(
        format!("ws://{host}:51111/"),
        transport,
        Some(config),
    )
    .ok()?;
    while Instant::now() < deadline {
        match socket.read() {
            Ok(Message::Binary(data)) => {
                if let Some(serial) = super::stock_status::serial(&data) {
                    return Some(serial);
                }
            }
            Ok(Message::Ping(_)) => {
                socket.flush().ok()?;
            }
            Ok(Message::Close(_)) => return None,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(_) => return None,
        }
    }
    None
}

fn read_stock(host: Ipv4Addr, stop: &AtomicBool, state: &Mutex<ReaderState>) -> Result<(), Reason> {
    let fail = |_| Reason::SdkReaderStartFailed;
    let tcp = TcpStream::connect_timeout(&SocketAddr::from((host, 51111)), Duration::from_secs(1))
        .map_err(fail)?;
    tcp.set_read_timeout(Some(SOCKET_TIMEOUT)).map_err(fail)?;
    tcp.set_write_timeout(Some(SOCKET_TIMEOUT)).map_err(fail)?;
    let transport = Transport {
        stream: tcp,
        stop,
        handshake_deadline: Some(Instant::now() + Duration::from_secs(1)),
    };
    let config = WebSocketConfig::default()
        .max_message_size(Some(512 * 1024))
        .max_frame_size(Some(512 * 1024));
    let (mut socket, _) = tungstenite::client::client_with_config(
        format!("ws://{host}:51111/"),
        transport,
        Some(config),
    )
    .map_err(|_| Reason::SdkReaderStartFailed)?;
    socket.get_mut().handshake_deadline = None;
    let mut next_camera = Instant::now();
    let mut camera_rate = CameraRate::default();
    while !stop.load(Ordering::Relaxed) {
        let packet = match socket.read() {
            Ok(Message::Binary(data)) => data,
            Ok(Message::Ping(_)) => {
                socket.flush().map_err(|_| Reason::SdkReaderExited)?;
                continue;
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => continue,
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(_) => return Err(Reason::SdkReaderExited),
        };
        let now = Instant::now();
        match super::stock_status::decode(&packet) {
            Some(super::stock_status::Frame::Status { percent }) => {
                state.lock().unwrap().telemetry.stock_preview = Some(Received::new(percent, now));
            }
            Some(super::stock_status::Frame::Jpeg(jpeg)) => {
                let fps = camera_rate.record(now);
                if now >= next_camera {
                    save_camera(&jpeg, fps, now, state);
                    next_camera = now + Duration::from_millis(250);
                }
            }
            _ => {}
        }
    }
    Ok(())
}

// Keep subscription IDs stable and independent of the robot's channel IDs.
const TOPICS: [(&str, &str, u64); 5] = [
    ("/joint_states", "sensor_msgs/msg/JointState", 40),
    ("/low_state", "booster_interface/msg/LowState", 40),
    ("/battery_state", "booster_interface/msg/BatteryState", 200),
    (
        "/booster_video_stream",
        "sensor_msgs/msg/CompressedImage",
        250,
    ),
    ("/odometer_state", "booster_interface/msg/Odometer", 100),
];

fn subscription_slot(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 13 || bytes[0] != 1 {
        return None;
    }
    let id = u32::from_le_bytes(bytes.get(1..5)?.try_into().ok()?);
    let slot = usize::try_from(id.checked_sub(1)?).ok()?;
    (slot < TOPICS.len()).then_some(slot)
}

fn receive_topic(i: usize, payload: &[u8], now: Instant, state: &Mutex<ReaderState>) {
    macro_rules! read {
        ($decoder:ident, $field:ident) => {
            if let Some(value) = $decoder(payload) {
                state.lock().unwrap().telemetry.$field = Some(Received::new(value, now));
            }
        };
    }
    match i {
        0 => read!(decode_joint_state, bridge_joints),
        1 => read!(decode_low_state, bridge_low_state),
        2 => read!(decode_battery, battery),
        4 => read!(decode_odometry, bridge_odometry),
        _ => {}
    }
}

fn clear_topic(i: usize, state: &mut Telemetry) {
    match i {
        1 => state.bridge_low_state = None,
        2 => state.battery = None,
        3 => state.bridge_camera = None,
        4 => state.bridge_odometry = None,
        _ => {}
    }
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

fn cdr(bytes: &[u8]) -> Option<Cdr<'_>> {
    (bytes.get(..2)? == [0, 1]).then_some(Cdr {
        bytes: bytes.get(4..)?,
        offset: 0,
    })
}
fn floats<const N: usize>(c: &mut Cdr<'_>) -> Option<[f32; N]> {
    let mut values = [0.; N];
    for v in &mut values {
        *v = f32::from_le_bytes(c.take(4, 4)?.try_into().ok()?);
        if !v.is_finite() {
            return None;
        }
    }
    Some(values)
}

fn decode_low_state(bytes: &[u8]) -> Option<BridgeLowState> {
    // CDR1 K1: 9 IMU floats, 22 physical motors, then 22 serial (kinematic) joints.
    // The serial array's temperature field is zero on this firmware; do not use it.
    if bytes.len() != 1632 {
        return None;
    }
    let mut c = cdr(bytes)?;
    let imu = ImuReading {
        rpy: floats(&mut c)?,
        gyro: floats(&mut c)?,
        acc: floats(&mut c)?,
    };
    if c.count()? != NAMES.len() {
        return None;
    }
    let mut motor_temperature = [0; 22];
    let mut motor_mode = [0; 22];
    for (temperature, mode) in motor_temperature.iter_mut().zip(&mut motor_mode) {
        let motor = c.take(36, 4)?;
        *temperature = motor[20];
        *mode = motor[0];
    }
    if c.count()? != NAMES.len() {
        return None;
    }
    c.take(36 * NAMES.len(), 4)?;
    (c.offset == c.bytes.len()).then_some(BridgeLowState {
        imu,
        motor_temperature,
        motor_mode,
    })
}

fn decode_battery(bytes: &[u8]) -> Option<Battery> {
    if bytes.len() != 20 {
        return None;
    }
    let [voltage_v, current_a, percent, _average_voltage] = floats(&mut cdr(bytes)?)?;
    (voltage_v > 0. && (0. ..=100.).contains(&percent)).then_some(Battery {
        percent,
        voltage_v,
        current_a,
    })
}

fn decode_odometry(bytes: &[u8]) -> Option<Odometry> {
    if bytes.len() != 16 {
        return None;
    }
    let [x, y, theta] = floats(&mut cdr(bytes)?)?;
    Some(Odometry { x, y, theta })
}

fn decode_camera(bytes: &[u8]) -> Option<&[u8]> {
    let mut c = cdr(bytes)?;
    c.take(8, 4)?; // ROS timestamp
    c.string()?; // frame_id
    if !matches!(c.string()?, "jpeg" | "jpg") {
        return None;
    }
    let n = c.count()?;
    if !(4..=512 * 1024).contains(&n) {
        return None;
    }
    let jpeg = c.take(n, 1)?;
    if c.offset != c.bytes.len()
        || !jpeg.starts_with(&[0xff, 0xd8])
        || !jpeg.ends_with(&[0xff, 0xd9])
    {
        return None;
    }
    Some(jpeg)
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

    #[test]
    fn camera_rate_measures_input_frames_and_resets_after_a_gap() {
        let start = Instant::now();
        let mut rate = CameraRate::default();
        for ms in [0, 210] {
            assert_eq!(rate.record(start + Duration::from_millis(ms)), None);
        }
        assert_eq!(rate.record(start + Duration::from_millis(400)), Some(5.));
        assert_eq!(rate.record(start + Duration::from_millis(600)), Some(5.));
        assert_eq!(rate.record(start + Duration::from_secs(4)), None);
        assert_eq!(rate.record(start + Duration::from_millis(4500)), Some(2.));
        let mut fast = CameraRate::default();
        for ms in 0..300 {
            fast.record(start + Duration::from_millis(ms));
        }
        assert_eq!(fast.0.len(), 256);
    }
    #[test]
    fn new_simulator_player_invalidates_every_previous_channel() {
        let now = Instant::now();
        let mut state = ReaderState {
            telemetry: Telemetry::demo(now).unwrap(),
            ..Default::default()
        };
        let from = SimulatorPlayer {
            id: "blue-1".into(),
            epoch: 1,
        };
        let to = SimulatorPlayer {
            id: "red-1".into(),
            epoch: 2,
        };
        assert_eq!(
            adopt_simulator_player(&mut state, from.clone(), now),
            Ok(true)
        );
        state.telemetry = Telemetry::demo(now).unwrap();
        state.telemetry.bridge_camera = Some(Received::new(
            CameraFrame {
                jpeg_base64: "former frame".to_owned(),
                fps: Some(5.),
            },
            now,
        ));
        state.telemetry.bridge_odometry = Some(Received::new(
            Odometry {
                x: 1.,
                y: 2.,
                theta: 3.,
            },
            now,
        ));
        assert_eq!(
            adopt_simulator_player(&mut state, from.clone(), now),
            Ok(false)
        );
        assert!(state.telemetry.bridge_camera.is_some());
        assert_eq!(
            adopt_simulator_player(&mut state, to.clone(), now),
            Ok(true)
        );
        assert_eq!(state.simulator_player, Some((to, now)));
        assert!(state.telemetry.bridge_camera.is_none());
        assert!(state.telemetry.bridge_odometry.is_none());
        assert!(state.telemetry.low_state.is_none());
        assert!(state.telemetry.battery.is_none());
        assert_eq!(
            adopt_simulator_player(&mut state, from, now),
            Err(Reason::SdkReaderOutputInvalid)
        );
    }

    #[test]
    fn only_a_marked_loopback_peer_can_supply_simulator_data() {
        let local = Ipv4Addr::LOCALHOST;
        let robot = Ipv4Addr::new(192, 168, 1, 21);
        assert!(StudioReader::start(local).is_err());
        let mut headers = tungstenite::http::HeaderMap::new();
        assert!(!source_matches(local, &headers));
        assert!(source_matches(robot, &headers));
        let key = "x-pacmahs-source";
        headers.insert(key, "k1-simulator-v1".parse().unwrap());
        assert!(source_matches(local, &headers));
        assert!(!source_matches(robot, &headers));
        assert!(!source_matches(Ipv4Addr::new(127, 0, 0, 2), &headers));
        headers.append(key, "k1-simulator-v1".parse().unwrap());
        assert!(!source_matches(local, &headers));
        headers.insert(key, "k1-simulator-v2".parse().unwrap());
        assert!(!source_matches(local, &headers));
    }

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
    fn separate_physical_motor_temperature_from_kinematic_joint_fields() {
        let mut b = vec![0, 1, 0, 0];
        for i in 1..=9 {
            b.extend((i as f32).to_le_bytes());
        }
        for physical in [true, false] {
            b.extend(22u32.to_le_bytes());
            for i in 0..22 {
                let mut motor = [0; 36];
                motor[0] = if physical { 3 } else { 0 };
                motor[20] = if physical { 35 + i } else { 0 };
                b.extend(motor);
            }
        }
        let low = decode_low_state(&b).unwrap();
        assert_eq!(low.motor_temperature[14], 49);
        assert_eq!(low.motor_mode[14], 3);
        assert_eq!(low.imu.rpy, [1., 2., 3.]);
        assert_eq!(low.imu.gyro, [4., 5., 6.]);
        assert_eq!(low.imu.acc, [7., 8., 9.]);
        let mut invalid_count = b.clone();
        invalid_count[40] = 21;
        assert!(decode_low_state(&invalid_count).is_none());
        assert!(decode_low_state(&b[..b.len() - 1]).is_none());
        b[4..8].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(decode_low_state(&b).is_none());
    }

    #[test]
    fn bridge_decodes_only_the_expected_jpeg_and_preserves_a_measured_zero_soc() {
        let mut j = Vec::new();
        num(&mut j, 0);
        num(&mut j, 0);
        text(&mut j, "optical");
        text(&mut j, "jpeg");
        num(&mut j, 4);
        j.extend([0xff, 0xd8, 0xff, 0xd9]);
        let mut c = [vec![0, 1, 0, 0], j].concat();
        assert_eq!(decode_camera(&c).unwrap(), [0xff, 0xd8, 0xff, 0xd9]);
        *c.last_mut().unwrap() = 0;
        assert!(decode_camera(&c).is_none());
        assert!(decode_camera(&c[..10]).is_none());
        let make = |values: &[f32]| {
            let mut b = vec![0, 1, 0, 0];
            for v in values {
                b.extend(v.to_le_bytes());
            }
            b
        };
        let batt = decode_battery(&make(&[48., -2., 0., 47.])).unwrap();
        assert_eq!(batt.percent, 0.);
        assert_eq!(batt.current_a, -2.);
        assert!(decode_battery(&make(&[48., 0., 101., 47.])).is_none());
        assert!(decode_battery(&make(&[0., 0., 0., 0.])).is_none());
        assert_eq!(decode_odometry(&make(&[0., -0.5, 0.25])).unwrap().y, -0.5);
        assert!(decode_odometry(&make(&[0., f32::NAN, 1.])).is_none());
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
