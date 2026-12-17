//! Physical motion uses the selected K1's authenticated SSH channel. Telemetry,
//! the renderer and legacy Studio ports cannot confer permission to move.
use crate::{
    app_update::Updates,
    k1_bootstrap,
    k1_credentials::{self, ConnectError, Credentials, SshRequest},
    k1_profile_path,
};
use pacmahs::k1::{K1Core, RobotBindings};
use russh::{Channel, ChannelMsg, client};
use serde::{Deserialize, Serialize};
use std::{
    net::Ipv4Addr,
    time::{Duration, Instant},
};
use tauri::{Manager, State, WebviewWindow};
use tokio::{sync::Mutex, time::timeout};

const PROTOCOL: u8 = 1;
const MAX_FRAME: usize = 2048;
const INPUT_AGE: Duration = Duration::from_millis(250);
const STALE_SESSION: Duration = Duration::from_secs(2);
const STOCK_SDK: &str = include_str!("k1_motion/stock_sdk.py");
const NO_SDK: &str = "В прошивке K1 не найден штатный Python SDK Booster.";
const CLOSED: &str = "Сеанс управления K1 закрыт. Подключи управление заново.";

#[derive(Default)]
pub struct Motion(Mutex<Option<Session>>);

type Pin = (Ipv4Addr, Instant);

struct Session {
    id: String,
    robot_id: String,
    pin: Pin,
    channel: Channel<client::Msg>,
    _ssh: client::Handle<k1_bootstrap::PinnedHost>,
    sequence: u32,
    last_reply: Instant,
}

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Mode {
    Damp,
    Prep,
    Walk,
    Soccer,
    Custom,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Stand,
    Wave,
    Dance,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WalkAxes {
    x: f32,
    y: f32,
    turn: f32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HeadAxes {
    x: f32,
    y: f32,
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    Status,
    Stop {
        #[serde(default)]
        center_head: bool,
    },
    Mode {
        mode: Mode,
        expected_mode: Mode,
    },
    Action {
        action: Action,
        expected_mode: Mode,
    },
    Axes {
        expected_mode: Mode,
        walk: Option<WalkAxes>,
        head: Option<HeadAxes>,
    },
}

impl Command {
    fn validate(&self) -> Result<(), &'static str> {
        let axis = |value: f32| (-1.0..=1.0).contains(&value);
        match self {
            Self::Mode {
                mode: Mode::Soccer | Mode::Custom,
                ..
            } => Err("Этот режим недоступен для физического K1."),
            Self::Axes { walk, head, .. }
                if (walk.is_none() && head.is_none())
                    || walk
                        .as_ref()
                        .is_some_and(|axes| ![axes.x, axes.y, axes.turn].into_iter().all(axis))
                    || head
                        .as_ref()
                        .is_some_and(|axes| ![axes.x, axes.y].into_iter().all(axis)) =>
            {
                Err("Оси джойстика вне диапазона.")
            }
            _ => Ok(()),
        }
    }

    fn write(&self) -> bool {
        !matches!(self, Self::Status | Self::Stop { .. })
    }
}

#[derive(Deserialize, Serialize)]
pub struct Status {
    mode: Option<Mode>,
    modes: Vec<Mode>,
    actions: Vec<Action>,
    walk: bool,
    head: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    session_id: String,
    serial: String,
    firmware: String,
    status: Status,
}

#[derive(Serialize)]
pub struct Outcome {
    status: Status,
    accepted: bool,
    refusal: Option<&'static str>,
}

#[derive(Deserialize)]
struct Frame {
    sequence: u32,
    protocol: Option<u8>,
    serial: Option<String>,
    firmware: Option<String>,
    status: Option<Status>,
    accepted: Option<bool>,
    refusal: Option<String>,
    error: Option<String>,
}

fn refusal(code: &str) -> &'static str {
    match code {
        "sdk_not_installed" => NO_SDK,
        "authority_busy" => "Другой сеанс уже управляет этим K1.",
        "authority_lost" => "Зафиксирован ввод с пульта K1. Сеанс закрыт.",
        "identity_mismatch" => "SDK опознал другой K1 или версию прошивки.",
        "sdk_unavailable" => "SDK на K1 не подтвердил доступность управления.",
        "mode_changed" => "K1 не подтвердил исходный режим. Команда отклонена.",
        "session_invalid" => CLOSED,
        "input_expired" => "Ввод устарел. Подключи управление заново.",
        _ => "K1 отклонил команду в текущем состоянии.",
    }
}

fn parse_frame(data: &[u8], sequence: u32) -> Result<Frame, &'static str> {
    let frame: Frame =
        serde_json::from_slice(data).map_err(|_| "Некорректный ответ штатного SDK K1.")?;
    if frame.sequence != sequence {
        return Err("Ответ штатного SDK K1 не соответствует запросу.");
    }
    if let Some(error) = &frame.error {
        return Err(refusal(error));
    }
    Ok(frame)
}

async fn read_frame(
    channel: &mut Channel<client::Msg>,
    sequence: u32,
) -> Result<Frame, &'static str> {
    let mut buffer = Vec::new();
    let mut logs = 0;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } if buffer.len() + data.len() <= MAX_FRAME => {
                buffer.extend_from_slice(&data);
                if buffer.contains(&b'\n') {
                    if buffer.last() != Some(&b'\n') || buffer[..buffer.len() - 1].contains(&b'\n')
                    {
                        break;
                    }
                    return parse_frame(&buffer, sequence);
                }
            }
            ChannelMsg::ExtendedData { data, .. } if logs + data.len() <= 16 * 1024 => {
                logs += data.len()
            }
            ChannelMsg::ExitStatus { exit_status: 44 } => {
                return Err(NO_SDK);
            }
            ChannelMsg::ExitStatus { exit_status } if exit_status != 0 => {
                return Err("Не удалось запустить штатный SDK на K1.");
            }
            // OpenSSH can deliver EOF before the exit status.
            ChannelMsg::Eof => {}
            ChannelMsg::Data { .. }
            | ChannelMsg::ExtendedData { .. }
            | ChannelMsg::ExitStatus { .. }
            | ChannelMsg::ExitSignal { .. }
            | ChannelMsg::Close
            | ChannelMsg::Failure => break,
            _ => {}
        }
    }
    Err("Штатный SDK K1 закрыл канал управления.")
}

async fn write_frame(
    channel: &Channel<client::Msg>,
    request: &impl Serialize,
) -> Result<(), &'static str> {
    let mut data = serde_json::to_vec(request).map_err(|_| "Некорректная команда K1.")?;
    data.push(b'\n');
    channel.data(data.as_slice()).await.map_err(|_| CLOSED)
}

fn focused(window: &WebviewWindow, updates: &Updates) -> bool {
    window.label() == "main"
        && window.is_focused().unwrap_or(false)
        && updates
            .installing
            .lock()
            .is_ok_and(|installing| !*installing)
}

fn stock_sdk_command() -> String {
    // Isolate imports from user configuration and leave bytecode caches alone.
    // The SSH exec argument is static code from the desktop binary.
    format!(
        "test -x /usr/bin/python3 || exit 44\nexec /usr/bin/python3 -I -B -u -c '{}'",
        STOCK_SDK.replace('\'', "'\\''"),
    )
}

#[tauri::command]
pub async fn k1_motion_open(
    window: WebviewWindow,
    core: State<'_, K1Core>,
    state: State<'_, Motion>,
    updates: State<'_, Updates>,
    robot_id: String,
    ssh: Option<SshRequest>,
) -> Result<Opened, ConnectError> {
    let disconnected = || "Подключи физический K1 с телеметрией и открой панель управления.";
    if !focused(&window, &updates) {
        return Err(disconnected().into());
    }
    let pin = core
        .connected_studio_bridge(&robot_id)
        .ok_or_else(disconnected)?;
    let mut slot = state
        .0
        .try_lock()
        .map_err(|_| "Дождись завершения запроса K1.")?;
    if slot
        .as_ref()
        .is_some_and(|active| active.pin == pin && active.last_reply.elapsed() < STALE_SESSION)
    {
        return Err("Сеанс управления этим K1 уже открыт.".into());
    }
    *slot = None;
    let bindings = RobotBindings::load(&k1_profile_path(window.app_handle())?)?;
    if bindings.studio_bridge_ipv4(&robot_id) != Some(pin.0) {
        return Err(disconnected().into());
    }
    let serial = bindings
        .choices()
        .into_iter()
        .find(|profile| profile.id == robot_id)
        .and_then(|profile| profile.serial_number)
        .filter(|value| value.len() == 14 && value.bytes().all(|byte| byte.is_ascii_digit()))
        .ok_or("Дождись подтверждения серийного номера K1 в профиле.")?;
    let key = format!("{robot_id}@{}", pin.0);
    let (credentials, save) = match ssh.unwrap_or(SshRequest::Saved) {
        SshRequest::Saved => (k1_credentials::load(key.clone()).await?, false),
        SshRequest::Password { username, password } => {
            (Credentials::new(username, password)?, true)
        }
    };
    let known_hosts = window
        .path()
        .home_dir()
        .map_err(|_| "Не удалось найти known_hosts.")?
        .join(".ssh")
        .join("known_hosts");
    let bound =
        || core.connected_studio_bridge(&robot_id) == Some(pin) && focused(&window, &updates);
    let (ssh, channel, frame) = timeout(Duration::from_secs(9), async {
        if !bound() {
            return Err(CLOSED.into());
        }
        let ssh = k1_bootstrap::authenticate(
            pin.0,
            known_hosts,
            &credentials.username,
            credentials.secret_copy(),
        )
        .await
        .map_err(|error| {
            if error == k1_bootstrap::BAD_PASSWORD {
                ConnectError::credentials(credentials.username.clone(), error)
            } else {
                error.into()
            }
        })?;
        let mut channel = ssh.channel_open_session().await.map_err(|_| CLOSED)?;
        if !bound() {
            return Err(CLOSED.into());
        }
        channel
            .exec(true, stock_sdk_command())
            .await
            .map_err(|_| CLOSED)?;
        let sent = write_frame(
            &channel,
            &serde_json::json!({"type":"hello", "version": PROTOCOL, "serial": serial}),
        )
        .await;
        let frame = read_frame(&mut channel, 0).await?;
        sent?;
        Ok::<_, ConnectError>((ssh, channel, frame))
    })
    .await
    .map_err(|_| "Штатный SDK K1 не ответил вовремя.")??;
    if !bound() {
        return Err(CLOSED.into());
    }
    let (firmware, status) = verify_hello(frame, &serial)?;
    let session_id = uuid::Uuid::new_v4().to_string();
    *slot = Some(Session {
        id: session_id.clone(),
        robot_id,
        pin,
        channel,
        _ssh: ssh,
        sequence: 0,
        last_reply: Instant::now(),
    });
    if save {
        tauri::async_runtime::spawn(async move {
            let _ = k1_credentials::save(key, credentials).await;
        });
    }
    Ok(Opened {
        session_id,
        serial,
        firmware,
        status,
    })
}

fn verify_hello(frame: Frame, serial: &str) -> Result<(String, Status), &'static str> {
    if frame.protocol != Some(PROTOCOL) {
        return Err("Штатный SDK K1 ответил несовместимым сообщением.");
    }
    if frame.serial.as_deref() != Some(serial) {
        return Err(refusal("identity_mismatch"));
    }
    match (frame.firmware, frame.status) {
        (Some(firmware), Some(status)) if !firmware.is_empty() && firmware.len() <= 128 => {
            Ok((firmware, status))
        }
        _ => Err("Штатный SDK K1 не подтвердил состояние."),
    }
}

#[tauri::command]
pub async fn k1_motion_exchange(
    window: WebviewWindow,
    core: State<'_, K1Core>,
    state: State<'_, Motion>,
    updates: State<'_, Updates>,
    session_id: String,
    command: Command,
) -> Result<Outcome, String> {
    command.validate()?;
    if window.label() != "main" {
        return Err(CLOSED.into());
    }
    let mut slot = state
        .0
        .try_lock()
        .map_err(|_| "Предыдущий запрос K1 ещё выполняется.")?;
    let session = slot
        .as_mut()
        .filter(|item| item.id == session_id)
        .ok_or(CLOSED)?;
    let bound = |session: &Session| {
        core.connected_studio_bridge(&session.robot_id) == Some(session.pin)
            && focused(&window, &updates)
    };
    if !bound(session) || session.last_reply.elapsed() >= STALE_SESSION {
        *slot = None;
        return Err(CLOSED.into());
    }
    // The robot checks age from its own monotonic clock as well. A request is
    // never queued for a later connection or replayed after an uncertain reply.
    if command.write() && session.last_reply.elapsed() >= INPUT_AGE {
        *slot = None;
        return Err(refusal("input_expired").into());
    }
    let wait = if matches!(command, Command::Mode { .. } | Command::Action { .. }) {
        Duration::from_millis(1300)
    } else {
        INPUT_AGE
    };
    #[derive(Serialize)]
    struct Request<'a> {
        sequence: u32,
        #[serde(flatten)]
        command: &'a Command,
    }
    let result = timeout(wait, async {
        write_frame(
            &session.channel,
            &Request {
                sequence: session.sequence,
                command: &command,
            },
        )
        .await?;
        let sequence = session.sequence.checked_add(1).ok_or(CLOSED)?;
        let frame = read_frame(&mut session.channel, sequence).await?;
        let status = frame
            .status
            .ok_or("Штатный SDK K1 не подтвердил состояние.")?;
        let accepted = frame
            .accepted
            .ok_or("Штатный SDK K1 не подтвердил запрос.")?;
        session.sequence = sequence;
        session.last_reply = Instant::now();
        Ok::<_, &'static str>(Outcome {
            status,
            accepted,
            refusal: frame.refusal.as_deref().map(refusal),
        })
    })
    .await
    .unwrap_or(Err(
        "Штатный SDK K1 не подтвердил запрос вовремя. Сеанс закрыт.",
    ));
    if !bound(session) || result.is_err() {
        *slot = None;
        return Err(result.err().unwrap_or(CLOSED).into());
    }
    Ok(result?)
}

#[tauri::command]
pub async fn k1_motion_close(
    window: WebviewWindow,
    state: State<'_, Motion>,
    session_id: String,
) -> Result<(), ()> {
    if window.label() != "main" {
        return Err(());
    }
    let session = {
        let mut slot = state.0.lock().await;
        if slot.as_ref().is_none_or(|session| session.id != session_id) {
            return Ok(());
        }
        slot.take()
    };
    if let Some(session) = session {
        let _ = timeout(INPUT_AGE, session.channel.eof()).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ssh_eof_does_not_hide_the_startup_exit_status() {
        use keys::ssh_key::private::{Ed25519Keypair, KeypairData};
        use russh::{keys, server};
        use std::sync::Arc;

        struct MissingSdk;
        impl server::Handler for MissingSdk {
            type Error = russh::Error;

            async fn auth_none(&mut self, _: &str) -> Result<server::Auth, Self::Error> {
                Ok(server::Auth::Accept)
            }

            async fn channel_open_session(
                &mut self,
                channel: Channel<server::Msg>,
                reply: server::ChannelOpenHandle,
                _: &mut server::Session,
            ) -> Result<(), Self::Error> {
                reply.accept().await;
                channel.eof().await?;
                channel.exit_status(44).await?;
                channel.close().await
            }
        }

        struct FixturePin(keys::PublicKey);
        impl client::Handler for FixturePin {
            type Error = russh::Error;

            async fn check_server_key(
                &mut self,
                key: &keys::PublicKeyOrCertificate,
            ) -> Result<bool, Self::Error> {
                Ok(
                    matches!(key, keys::PublicKeyOrCertificate::PublicKey { key, .. }
                    if key.key_data() == self.0.key_data()),
                )
            }
        }

        timeout(Duration::from_secs(8), async {
            let key = keys::PrivateKey::new(
                KeypairData::Ed25519(Ed25519Keypair::from_seed(&[81; 32])),
                "K1 motion fixture",
            )
            .unwrap();
            let pin = FixturePin(key.public_key().clone());
            let (local, remote) = tokio::io::duplex(128 * 1024);
            let running = tokio::spawn(async move {
                let config = Arc::new(server::Config {
                    keys: vec![key],
                    ..Default::default()
                });
                server::run_stream(config, remote, MissingSdk)
                    .await
                    .unwrap()
                    .await
                    .unwrap();
            });
            let mut session = client::connect_stream(Arc::new(Default::default()), local, pin)
                .await
                .unwrap();
            assert!(
                session
                    .authenticate_none("fixture")
                    .await
                    .unwrap()
                    .success()
            );
            let mut channel = session.channel_open_session().await.unwrap();
            let reason = read_frame(&mut channel, 0).await.err();
            running.abort();
            assert_eq!(reason, Some(NO_SDK));
        })
        .await
        .expect("in-process SSH fixture timed out");
    }

    #[test]
    fn ipc_rejects_lie_custom_and_invalid_axes() {
        assert!(
            serde_json::from_str::<Command>(
                r#"{"type":"action","action":"lie","expectedMode":"WALK"}"#
            )
            .is_err()
        );
        for input in [
            r#"{"type":"mode","mode":"CUSTOM","expectedMode":"PREP"}"#,
            r#"{"type":"axes","expectedMode":"WALK","walk":{"x":0,"y":2,"turn":0},"head":null}"#,
        ] {
            assert!(
                serde_json::from_str::<Command>(input)
                    .unwrap()
                    .validate()
                    .is_err()
            );
        }
    }

    #[test]
    fn hello_is_correlated_to_protocol_and_sdk_serial() {
        let bytes = br#"{"sequence":0,"protocol":1,"serial":"01032026080001","firmware":"test","status":{"mode":"PREP","modes":["WALK"],"actions":[],"walk":false,"head":true}}"#;
        assert!(parse_frame(bytes, 1).is_err());
        assert!(verify_hello(parse_frame(bytes, 0).unwrap(), "01032026080002").is_err());
        assert!(verify_hello(parse_frame(bytes, 0).unwrap(), "01032026080001").is_ok());
    }
}
