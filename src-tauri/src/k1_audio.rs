//! Audio commands use a pinned, password-authenticated SSH channel to K1 loopback.
use crate::{k1_bootstrap, k1_credentials::Credentials};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::{net::Ipv4Addr, path::PathBuf, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const MAX_AUDIO: usize = 12 * 1024 * 1024;
const MAX_RESPONSE: u64 = 512 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    List,
    Upload { name: String, data: String },
    Play { id: String },
    Delete { id: String },
    Stop,
    Install,
    Connect,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrack {
    id: String,
    name: String,
    duration_ms: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioState {
    tracks: Vec<AudioTrack>,
    playing_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AudioError {
    Credentials {
        username: String,
        message: &'static str,
    },
    Connection {
        message: String,
    },
    Request {
        message: String,
    },
    Install {
        message: String,
    },
    NotInstalled {
        message: &'static str,
    },
}

impl AudioError {
    pub fn connection(message: impl Into<String>) -> Self {
        Self::Connection {
            message: message.into(),
        }
    }
    pub fn request(message: impl Into<String>) -> Self {
        Self::Request {
            message: message.into(),
        }
    }
    fn install(message: impl Into<String>) -> Self {
        Self::Install {
            message: message.into(),
        }
    }
}

impl From<crate::k1_credentials::ConnectError> for AudioError {
    fn from(error: crate::k1_credentials::ConnectError) -> Self {
        match error {
            crate::k1_credentials::ConnectError::Credentials { username, message } => {
                Self::Credentials { username, message }
            }
            crate::k1_credentials::ConnectError::Connection { message } => {
                Self::connection(message)
            }
        }
    }
}

fn valid_name(s: &str) -> bool {
    !s.trim().is_empty()
        && s.len() <= 240
        && !s.chars().any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn validate(action: &Action) -> Result<(), AudioError> {
    match action {
        Action::Upload { name, data } => {
            if !valid_name(name) {
                return Err(AudioError::request("Некорректное имя аудиофайла."));
            }
            if data.is_empty()
                || data.len() > MAX_AUDIO.div_ceil(3) * 4
                || !data
                    .as_bytes()
                    .iter()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'='))
            {
                return Err(AudioError::request(
                    "Некорректный аудиофайл или размер больше 12 МиБ.",
                ));
            }
        }
        Action::Play { id } | Action::Delete { id } if !valid_id(id) => {
            return Err(AudioError::request("Некорректный идентификатор записи."));
        }
        _ => {}
    }
    Ok(())
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    #[serde(flatten)]
    state: Option<AudioState>,
    error: Option<String>,
}

fn decode(bytes: &[u8]) -> Result<AudioState, AudioError> {
    let bad = || AudioError::connection("Аудиомодуль K1 прислал некорректный ответ.");
    let reply: Reply = serde_json::from_slice(bytes).map_err(|_| bad())?;
    if !reply.ok {
        let message = reply
            .error
            .filter(|s| !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
            .unwrap_or_else(|| "Аудиомодуль отклонил команду.".to_owned());
        return Err(AudioError::request(message));
    }
    let state = reply.state.ok_or_else(bad)?;
    let mut ids = std::collections::HashSet::new();
    if state.tracks.len() > 256
        || state.tracks.iter().any(|t| {
            !valid_name(&t.name)
                || !valid_id(&t.id)
                || !(1..=3_600_000).contains(&t.duration_ms)
                || !ids.insert(&t.id)
        })
        || state
            .playing_id
            .as_ref()
            .is_some_and(|id| !ids.contains(id))
    {
        return Err(bad());
    }
    Ok(state)
}

type Session = russh::client::Handle<k1_bootstrap::PinnedHost>;

async fn request<H: russh::client::Handler>(
    session: &russh::client::Handle<H>,
    action: &Action,
) -> Result<AudioState, AudioError> {
    let channel = session
        .channel_open_direct_tcpip("127.0.0.1", 6767, "127.0.0.1", 0)
        .await
        .map_err(|_| AudioError::connection("Нет связи с аудиомодулем K1 на порту 6767."))?;
    exchange(channel.into_stream(), action).await
}

async fn exchange(
    mut stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    action: &Action,
) -> Result<AudioState, AudioError> {
    let mut wire = serde_json::to_vec(action)
        .map_err(|_| AudioError::request("Не удалось подготовить команду."))?;
    wire.push(b'\n');
    let gone = || AudioError::connection("Связь с аудиомодулем K1 прервалась.");
    stream.write_all(&wire).await.map_err(|_| gone())?;
    stream.flush().await.map_err(|_| gone())?;
    let mut result = Vec::new();
    let mut input = BufReader::new(stream.take(MAX_RESPONSE + 1));
    input
        .read_until(b'\n', &mut result)
        .await
        .map_err(|_| gone())?;
    if result.len() as u64 > MAX_RESPONSE || result.last() != Some(&b'\n') {
        return Err(gone());
    }
    decode(&result)
}

fn start_command(install: bool) -> String {
    let install = u8::from(install);
    let payload = STANDARD.encode(include_bytes!("../../robot/k1-audio/service.py"));
    let unit = STANDARD.encode(include_bytes!(
        "../../robot/k1-audio/pacmahs-k1-audio.service"
    ));
    format!(
        r#"/usr/bin/python3 - '{}' '{}' '{}' <<'PACMAHS_AUDIO_INSTALL'
import base64, os, pathlib, stat, subprocess, sys, tempfile
home = pathlib.Path.home()
unit_name = "pacmahs-k1-audio.service"
def install_parent(path, install):
    current = home
    for part in path.relative_to(home).parts:
        current = current / part
        if install:
            current.mkdir(mode=0o700, exist_ok=True)
        elif not current.exists() and not current.is_symlink():
            sys.exit(23)
        meta = current.lstat()
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o022:
            raise OSError("Untrusted directory")
def put(path, data, install):
    if path.exists() or path.is_symlink():
        meta = path.lstat()
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o022 or meta.st_size != len(data) or path.read_bytes() != data:
            raise OSError("Unrecognized existing audio installation")
        return
    if not install:
        sys.exit(23)
    with tempfile.NamedTemporaryFile(dir=path.parent) as temp:
        temp.write(data)
        temp.flush()
        os.fsync(temp.fileno())
        os.link(temp.name, path)
def system(*args):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=14, check=True, text=True)
try:
    target = home / ".local/share/pacmahs-k1-audio"
    units = home / ".config/systemd/user"
    install = sys.argv[3] == "1"
    install_parent(target, install)
    install_parent(units, install)
    put(target / "service.py", base64.b64decode(sys.argv[1], validate=True), install)
    put(units / unit_name, base64.b64decode(sys.argv[2], validate=True), install)
    system("/usr/bin/systemctl", "--user", "daemon-reload")
    properties = system("/usr/bin/systemctl", "--user", "show", unit_name,
                        "-p", "FragmentPath", "-p", "DropInPaths").stdout
    values = dict(line.split("=", 1) for line in properties.splitlines() if "=" in line)
    if values != {{"FragmentPath": str(units / unit_name), "DropInPaths": ""}}:
        raise OSError("Unrecognized service configuration")
    system("/usr/bin/systemctl", "--user", "start", unit_name)
    system("/usr/bin/systemctl", "--user", "is-active", "--quiet", unit_name)
except (OSError, ValueError, subprocess.SubprocessError):
    sys.exit(22)
PACMAHS_AUDIO_INSTALL"#,
        payload, unit, install
    )
}

async fn start_service(session: &Session, install: bool) -> Result<(), AudioError> {
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|_| AudioError::install("Не удалось открыть канал установки."))?;
    channel
        .exec(true, start_command(install))
        .await
        .map_err(|_| AudioError::install("SSH не принял установку аудиомодуля."))?;
    let mut output = Vec::new();
    let mut success = false;
    while let Some(event) = channel.wait().await {
        match event {
            ChannelMsg::ExitStatus { exit_status: 23 } => {
                return Err(AudioError::NotInstalled {
                    message: "Модуль не установлен",
                });
            }
            ChannelMsg::ExitStatus { exit_status } => {
                success = exit_status == 0;
                break;
            }
            ChannelMsg::Data { data } if output.len() + data.len() <= 4096 => {
                output.extend_from_slice(&data)
            }
            ChannelMsg::Failure | ChannelMsg::Data { .. } | ChannelMsg::ExitSignal { .. } => break,
            _ => {}
        }
    }
    if !success {
        return Err(AudioError::install(
            "K1 не подтвердил установку или запуск аудиосервиса. Проверь systemd пользователя и текущую установку.",
        ));
    }
    Ok(())
}

pub async fn run(
    address: Ipv4Addr,
    known_hosts: PathBuf,
    credentials: &Credentials,
    action: Action,
) -> Result<AudioState, AudioError> {
    validate(&action)?;
    let installing = matches!(action, Action::Install);
    let starting = installing || matches!(action, Action::Connect);
    let secs = if starting {
        67
    } else if matches!(action, Action::Upload { .. }) {
        30
    } else {
        9
    };
    tokio::time::timeout(Duration::from_secs(secs), async {
        let session = k1_bootstrap::authenticate(
            address,
            known_hosts,
            &credentials.username,
            credentials.secret_copy(),
        )
        .await
        .map_err(|message| {
            if message == k1_bootstrap::BAD_PASSWORD {
                AudioError::Credentials {
                    username: credentials.username.clone(),
                    message,
                }
            } else {
                AudioError::connection(message)
            }
        })?;
        if starting {
            start_service(&session, installing).await?;
            // systemctl considers a simple service active just before it binds.
            for attempt in 0..6 {
                match request(&session, &Action::List).await {
                    Ok(state) => return Ok(state),
                    Err(AudioError::Connection { .. }) if attempt < 5 => {
                        tokio::time::sleep(Duration::from_millis(250)).await
                    }
                    Err(error) => return Err(error),
                }
            }
            unreachable!();
        }
        request(&session, &action).await
    })
    .await
    .map_err(|_| AudioError::connection("Аудиомодуль K1 не ответил вовремя."))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pinned_mock_ssh_opens_only_robot_loopback_audio_port() {
        use russh::{
            Channel,
            keys::{
                self,
                ssh_key::private::{Ed25519Keypair, KeypairData},
            },
            server,
        };
        use std::sync::Arc;

        struct MockServer(usize);
        impl server::Handler for MockServer {
            type Error = russh::Error;

            async fn auth_password(
                &mut self,
                user: &str,
                password: &str,
            ) -> Result<server::Auth, Self::Error> {
                assert_eq!((user, password), ("fixture", "fixture-password"));
                Ok(server::Auth::Accept)
            }

            async fn channel_open_direct_tcpip(
                &mut self,
                channel: Channel<server::Msg>,
                host: &str,
                port: u32,
                origin: &str,
                origin_port: u32,
                reply: server::ChannelOpenHandle,
                _: &mut server::Session,
            ) -> Result<(), Self::Error> {
                assert_eq!(
                    (host, port, origin, origin_port),
                    ("127.0.0.1", 6767, "127.0.0.1", 0)
                );
                self.0 += 1;
                // The second request simulates a service that is no longer listening.
                if self.0 != 1 {
                    return Ok(());
                }
                reply.accept().await;
                tokio::spawn(async move {
                    let mut socket = BufReader::new(channel.into_stream());
                    let mut req = String::new();
                    socket.read_line(&mut req).await.unwrap();
                    assert_eq!(req, "{\"type\":\"list\"}\n");
                    socket
                        .get_mut()
                        .write_all(b"{\"ok\":true,\"tracks\":[],\"playingId\":null}\n")
                        .await
                        .unwrap();
                });
                Ok(())
            }
        }

        struct TestPin(keys::PublicKey);
        impl russh::client::Handler for TestPin {
            type Error = russh::Error;
            async fn check_server_key(
                &mut self,
                presented: &keys::PublicKeyOrCertificate,
            ) -> Result<bool, Self::Error> {
                Ok(
                    matches!(presented, keys::PublicKeyOrCertificate::PublicKey { key, .. } if key.key_data() == self.0.key_data()),
                )
            }
        }

        tokio::time::timeout(Duration::from_secs(8), async {
            let key = keys::PrivateKey::new(
                KeypairData::Ed25519(Ed25519Keypair::from_seed(&[42; 32])),
                "audio fixture",
            )
            .unwrap();
            let pin = TestPin(key.public_key().clone());
            let (client, remote) = tokio::io::duplex(128 * 1024);
            let config = Arc::new(server::Config {
                keys: vec![key],
                ..Default::default()
            });
            let running = tokio::spawn(async move {
                server::run_stream(config, remote, MockServer(0))
                    .await
                    .unwrap()
                    .await
                    .unwrap();
            });
            let mut session =
                russh::client::connect_stream(Arc::new(Default::default()), client, pin)
                    .await
                    .unwrap();
            assert!(
                session
                    .authenticate_password("fixture", "fixture-password")
                    .await
                    .unwrap()
                    .success()
            );
            assert!(
                request(&session, &Action::List)
                    .await
                    .unwrap()
                    .tracks
                    .is_empty()
            );
            assert!(matches!(
                request(&session, &Action::List).await,
                Err(AudioError::Connection { .. })
            ));
            running.abort();
        })
        .await
        .expect("in-process SSH fixture timed out");
    }

    #[tokio::test]
    async fn exchanges_one_ndjson_command_over_a_fragmented_stream() {
        let (client, server) = tokio::io::duplex(128);
        let remote = async move {
            let mut socket = BufReader::new(server);
            let mut req = String::new();
            socket.read_line(&mut req).await.unwrap();
            assert_eq!(req, "{\"type\":\"list\"}\n");
            let socket = socket.get_mut();
            socket.write_all(br#"{"ok":true,"tracks":["#).await.unwrap();
            socket
                .write_all(br#"{"id":"a","name":"sound.wav","durationMs":500}],"playingId":"a"}"#)
                .await
                .unwrap();
            socket.write_all(b"\n").await.unwrap();
        };
        let (result, _) = tokio::join!(exchange(client, &Action::List), remote);
        let state = result.unwrap();
        assert_eq!(state.playing_id.as_deref(), Some("a"));
        assert_eq!(state.tracks[0].duration_ms, 500);
    }

    #[test]
    fn rejects_path_components_and_wire_oversize() {
        assert!(
            validate(&Action::Play {
                id: "../escape".into()
            })
            .is_err()
        );
        assert!(
            validate(&Action::Upload {
                name: "sound.wav".into(),
                data: "A".repeat(MAX_AUDIO.div_ceil(3) * 4 + 1)
            })
            .is_err()
        );
        assert!(
            validate(&Action::Upload {
                name: "тест.wav".into(),
                data: "AAAA".into()
            })
            .is_ok()
        );
    }
    #[test]
    fn parses_status_without_accepting_dangling_players() {
        assert!(decode(br#"{"ok":true,"tracks":[],"playingId":null}"#).is_ok());
        assert!(decode(br#"{"ok":true,"tracks":[],"playingId":"missing"}"#).is_err());
        assert!(matches!(
            decode(br#"{"ok":false,"error":"Library full"}"#),
            Err(AudioError::Request { .. })
        ));
    }
}
