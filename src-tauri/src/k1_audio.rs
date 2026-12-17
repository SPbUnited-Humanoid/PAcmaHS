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
    Status,
    Volume { volume: u8 },
    Update,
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
    version: u8,
    volume: u8,
    playback: Option<Playback>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tracks: Option<Vec<AudioTrack>>,
    playing_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Playback {
    id: String,
    position_ms: u64,
    duration_ms: u64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub stage: &'static str,
    pub received: usize,
    pub total: usize,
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
    VersionMismatch {
        message: &'static str,
    },
    NotInstalled {
        message: &'static str,
    },
}

impl AudioError {
    fn version_mismatch() -> Self {
        Self::VersionMismatch {
            message: "Версия аудиомодуля отличается. Обнови модуль на роботе.",
        }
    }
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
        Action::Volume { volume } if *volume > 100 => {
            return Err(AudioError::request("Громкость должна быть от 0 до 100."));
        }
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
    if serde_json::from_slice::<serde_json::Value>(bytes).map_err(|_| bad())?["version"].as_u64()
        != Some(2)
    {
        return Err(AudioError::version_mismatch());
    }
    let state = reply.state.ok_or_else(bad)?;
    let tracks = state.tracks.as_deref().unwrap_or(&[]);
    let mut ids = std::collections::HashSet::new();
    if tracks.len() > 256
        || tracks.iter().any(|t| {
            !valid_name(&t.name)
                || !valid_id(&t.id)
                || !(1..=3_600_000).contains(&t.duration_ms)
                || !ids.insert(&t.id)
        })
        || state.volume > 100
        || state
            .playing_id
            .as_ref()
            .is_some_and(|id| !valid_id(id) || state.tracks.is_some() && !ids.contains(id))
        || state.playback.as_ref().is_some_and(|p| {
            !valid_id(&p.id)
                || p.position_ms > p.duration_ms
                || !(1..=3_600_000).contains(&p.duration_ms)
                || state.playing_id.as_deref() != Some(p.id.as_str())
        })
        || state.playing_id.is_some() != state.playback.is_some()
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
    decode(&exchange_raw(channel.into_stream(), action).await?)
}

async fn exchange_raw(
    mut stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    action: &impl Serialize,
) -> Result<Vec<u8>, AudioError> {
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
    Ok(result)
}

const SERVICE_FILE: &[u8] = include_bytes!("../../robot/k1-audio/service.py");
const UNIT_FILE: &[u8] = include_bytes!("../../robot/k1-audio/pacmahs-k1-audio.service");

fn start_command(mode: u8) -> String {
    let source = r#"import hashlib, json, os, pathlib, socket, stat, subprocess, sys, tempfile, time
home = pathlib.Path.home()
unit_name = "pacmahs-k1-audio.service"
OLD = (
    "d6f0c52360322b07c507288be0e51aa605c7fa880cfe817e580729f1410dcac0",
    "d27c5b68ede418925731c1224f11bf4d434be5a0640d433e5cfd5f2e4275bd18",
)
def install_parent(path, create):
    current = home
    for part in path.relative_to(home).parts:
        current = current / part
        if create:
            current.mkdir(mode=0o700, exist_ok=True)
        elif not current.exists() and not current.is_symlink():
            sys.exit(23)
        meta = current.lstat()
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o022:
            raise OSError("Untrusted directory")
def read_verified(path, new, old):
    if not path.exists() and not path.is_symlink():
        return None
    meta = path.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o022 or meta.st_size > 256 * 1024:
        raise OSError("Untrusted installed file")
    data = path.read_bytes()
    if data != new and hashlib.sha256(data).hexdigest() != old:
        raise OSError("Unrecognized existing audio installation")
    return data
def write_atomic(path, data, replacing):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        stage = pathlib.Path(temp.name)
        try:
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
            if replacing:
                os.replace(stage, path)
            else:
                os.link(stage, path)
        finally:
            stage.unlink(missing_ok=True)
def system(*args, check=True):
    return subprocess.run(("/usr/bin/systemctl", "--user", *args), stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=9,
                          check=check, text=True)
def validate_unit(path, allow_missing):
    properties = system("show", unit_name, "-p", "FragmentPath", "-p", "DropInPaths", check=False).stdout
    values = dict(line.split("=", 1) for line in properties.splitlines() if "=" in line)
    if values.get("DropInPaths") or not (values.get("FragmentPath") == str(path)
         or allow_missing and not values.get("FragmentPath")):
        raise OSError("Unrecognized service configuration")
def require_listener():
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1",6767), timeout=.4) as conn:
                conn.sendall(b'{"type":"list"}\n')
                answer = bytearray()
                while not answer.endswith(b"\n") and len(answer) <= 524288:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("Audio protocol deadline")
                    conn.settimeout(min(.4, remaining))
                    chunk = conn.recv(8192)
                    if not chunk:
                        break
                    answer.extend(chunk)
                if len(answer) > 524288 or not answer.endswith(b"\n"):
                    raise ValueError("Invalid answer size")
                status = json.loads(answer)
                if isinstance(status, dict) and status.get("ok") is True and status.get("version") == 2:
                    return
        except (OSError, ValueError):
            pass
        time.sleep(.2)
    raise OSError("Installed service did not open the v2 protocol")
try:
    target = home / ".local/share/pacmahs-k1-audio"
    units = home / ".config/systemd/user"
    paths = (target / "service.py", units / unit_name)
    mode = int(sys.argv[1])
    lengths = tuple(map(int, sys.argv[2:4]))
    if len(lengths) != 2 or not all(0 < n <= 256 * 1024 for n in lengths):
        sys.exit(22)
    content = []
    received = 0
    for length in lengths:
        file = bytearray()
        while len(file) < length:
            chunk = sys.stdin.buffer.read(min(8192, length - len(file)))
            if not chunk:
                sys.exit(22)
            file.extend(chunk)
            received += len(chunk)
            print("RECEIVED=" + str(received), flush=True)
        content.append(bytes(file))
    for path in (target, units):
        install_parent(path, mode == 1)
    original = tuple(read_verified(path, new, old) for path, new, old in zip(paths, content, OLD))
    if mode != 1 and None in original:
        sys.exit(23)
    if mode != 2 and any(old is not None and old != new for old, new in zip(original, content)):
        sys.exit(24)
    if mode not in (0, 1, 2):
        sys.exit(22)
    validate_unit(paths[1], True)
    active = system("is-active", "--quiet", unit_name, check=False).returncode == 0
    if mode == 2 and active:
        system("stop", unit_name)
    written = []
    try:
        for path, old, new in zip(paths, original, content):
            if old != new:
                write_atomic(path, new, old is not None)
                written.append((path, old))
        system("daemon-reload")
        validate_unit(paths[1], False)
        system("start", unit_name)
        system("is-active", "--quiet", unit_name)
        if mode in (1, 2):
            require_listener()
    except (OSError, ValueError, subprocess.SubprocessError):
        if mode in (1, 2) and (written or not active):
            try:
                system("stop", unit_name, check=False)
            except (OSError, subprocess.SubprocessError):
                pass
        for path, old in reversed(written):
            try:
                if old is None:
                    path.unlink(missing_ok=True)
                else:
                    write_atomic(path, old, True)
            except OSError:
                pass  # Attempt to restore both files independently.
        if written or mode == 2:
            try:
                system("daemon-reload", check=False)
                if active:
                    system("start", unit_name, check=False)
            except (OSError, subprocess.SubprocessError):
                pass
        raise
except (OSError, ValueError, subprocess.SubprocessError):
    sys.exit(22)
"#;
    let quoted = source.replace('\'', "'\\''");
    format!(
        "/usr/bin/python3 -c '{quoted}' {mode} {} {}",
        SERVICE_FILE.len(),
        UNIT_FILE.len()
    )
}

async fn start_service(
    session: &Session,
    mode: u8,
    progress: &impl Fn(TransferProgress),
) -> Result<(), AudioError> {
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|_| AudioError::install("Не удалось открыть канал установки."))?;
    channel
        .exec(true, start_command(mode))
        .await
        .map_err(|_| AudioError::install("SSH не принял установку аудиомодуля."))?;
    let total = SERVICE_FILE.len() + UNIT_FILE.len();
    if mode != 0 {
        progress(TransferProgress {
            stage: "starting",
            received: 0,
            total,
        });
    }
    for file in [SERVICE_FILE, UNIT_FILE] {
        channel
            .data(file)
            .await
            .map_err(|_| AudioError::install("Не удалось передать файлы аудиомодуля."))?;
    }
    channel
        .eof()
        .await
        .map_err(|_| AudioError::install("Не удалось завершить отправку файлов."))?;
    let mut output = Vec::new();
    let mut confirmed = 0;
    let mut success = false;
    while let Some(event) = channel.wait().await {
        match event {
            ChannelMsg::ExitStatus { exit_status: 24 } => {
                return Err(AudioError::version_mismatch());
            }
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
                output.extend_from_slice(&data);
                while let Some(stop) = output.iter().position(|byte| *byte == b'\n') {
                    let line = std::str::from_utf8(&output[..stop]).unwrap_or("");
                    let received = line
                        .strip_prefix("RECEIVED=")
                        .and_then(|n| n.parse::<usize>().ok())
                        .filter(|value| *value > confirmed && *value <= total)
                        .ok_or_else(|| {
                            AudioError::install("Некорректное подтверждение от установщика K1.")
                        })?;
                    confirmed = received;
                    output.drain(..=stop);
                    if mode != 0 {
                        progress(TransferProgress {
                            stage: if confirmed == total {
                                "finishing"
                            } else {
                                "uploading"
                            },
                            received: confirmed,
                            total,
                        });
                    }
                }
            }
            ChannelMsg::Failure | ChannelMsg::Data { .. } | ChannelMsg::ExitSignal { .. } => break,
            _ => {}
        }
    }
    if !success || confirmed != total {
        return Err(AudioError::install(
            "K1 не подтвердил установку или запуск аудиосервиса. Проверь systemd пользователя и текущую установку.",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAck {
    upload_id: String,
    received: usize,
    total: usize,
}

async fn upload_query(session: &Session, action: serde_json::Value) -> Result<Vec<u8>, AudioError> {
    let channel = session
        .channel_open_direct_tcpip("127.0.0.1", 6767, "127.0.0.1", 0)
        .await
        .map_err(|_| AudioError::connection("Нет связи с аудиомодулем K1 на порту 6767."))?;
    exchange_raw(channel.into_stream(), &action).await
}

fn verify_ack(
    bytes: &[u8],
    id: Option<&str>,
    received: usize,
    total: usize,
) -> Result<UploadAck, AudioError> {
    decode(bytes)?;
    let ack: UploadAck = serde_json::from_slice(bytes)
        .map_err(|_| AudioError::connection("K1 не подтвердил принятые байты."))?;
    if !valid_id(&ack.upload_id)
        || id.is_some_and(|id| id != ack.upload_id)
        || ack.received != received
        || ack.total != total
    {
        return Err(AudioError::connection(
            "K1 вернул неверную позицию передачи аудиофайла.",
        ));
    }
    Ok(ack)
}

async fn upload(
    session: &Session,
    name: String,
    data: String,
    progress: &impl Fn(TransferProgress),
) -> Result<AudioState, AudioError> {
    use serde_json::json;
    let bytes = STANDARD
        .decode(data)
        .map_err(|_| AudioError::request("Некорректный аудиофайл."))?;
    if bytes.is_empty() || bytes.len() > MAX_AUDIO {
        return Err(AudioError::request("Файл больше 12 МиБ."));
    }
    let total = bytes.len();
    progress(TransferProgress {
        stage: "starting",
        received: 0,
        total,
    });
    // Do not send write requests to a legacy service: check protocol via list first.
    request(session, &Action::List).await?;
    let reply = upload_query(
        session,
        json!({"type":"uploadBegin","name":name,"size":total}),
    )
    .await?;
    let ack = verify_ack(&reply, None, 0, total)?;
    let id = ack.upload_id;
    let result = async {
        let mut received = 0;
        for chunk in bytes.chunks(256 * 1024) {
            let frame = json!({"type":"uploadChunk","uploadId":id,"offset":received,"data":STANDARD.encode(chunk)});
            let reply = upload_query(session, frame).await?;
            received += chunk.len();
            verify_ack(&reply, Some(&id), received, total)?;
            progress(TransferProgress { stage: "uploading", received, total });
        }
        progress(TransferProgress { stage: "finishing", received, total });
        let reply = upload_query(session, json!({"type":"uploadFinish","uploadId":id})).await?;
        verify_ack(&reply, Some(&id), received, total)?;
        decode(&reply)
    }.await;
    if result.is_err() {
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            upload_query(session, json!({"type":"uploadAbort","uploadId":id})),
        )
        .await;
    }
    result
}

pub async fn run(
    address: Ipv4Addr,
    known_hosts: PathBuf,
    credentials: &Credentials,
    action: Action,
    progress: impl Fn(TransferProgress),
) -> Result<AudioState, AudioError> {
    validate(&action)?;
    let installing = matches!(action, Action::Install);
    let updating = matches!(action, Action::Update);
    let starting = installing || updating || matches!(action, Action::Connect);
    let secs = if starting {
        67
    } else if matches!(action, Action::Upload { .. }) {
        90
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
            start_service(
                &session,
                if installing {
                    1
                } else if updating {
                    2
                } else {
                    0
                },
                &progress,
            )
            .await?;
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
        match action {
            Action::Upload { name, data } => upload(&session, name, data, &progress).await,
            _ => request(&session, &action).await,
        }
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
                        .write_all(b"{\"ok\":true,\"version\":2,\"volume\":75,\"playback\":null,\"tracks\":[],\"playingId\":null}\n")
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
                    .unwrap()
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
            socket.write_all(br#"{"ok":true,"version":2,"volume":75,"playback":{"id":"a","positionMs":40,"durationMs":500},"tracks":["#).await.unwrap();
            socket
                .write_all(br#"{"id":"a","name":"sound.wav","durationMs":500}],"playingId":"a"}"#)
                .await
                .unwrap();
            socket.write_all(b"\n").await.unwrap();
        };
        let (result, _) = tokio::join!(exchange_raw(client, &Action::List), remote);
        let state = decode(&result.unwrap()).unwrap();
        assert_eq!(state.playing_id.as_deref(), Some("a"));
        assert_eq!(state.tracks.unwrap()[0].duration_ms, 500);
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
    fn distinguishes_legacy_and_confirms_exact_progress() {
        let v1 = br#"{"ok":true,"tracks":[],"playingId":null}"#;
        assert!(matches!(
            decode(v1),
            Err(AudioError::VersionMismatch { .. })
        ));
        let v2 = br#"{"ok":true,"version":2,"volume":50,"playback":null,"playingId":null,"uploadId":"job","received":512,"total":1024}"#;
        assert!(verify_ack(v2, Some("job"), 512, 1024).is_ok());
        assert!(verify_ack(v2, Some("job"), 513, 1024).is_err());
        assert!(verify_ack(v2, Some("foreign"), 512, 1024).is_err());
        let status = br#"{"ok":true,"version":2,"volume":48,"playback":{"id":"a","positionMs":40,"durationMs":500},"playingId":"a"}"#;
        assert!(decode(status).unwrap().tracks.is_none());
    }

    #[test]
    fn parses_status_without_accepting_dangling_players() {
        assert!(decode(br#"{"ok":true,"version":2,"volume":75,"playback":null,"tracks":[],"playingId":null}"#).is_ok());
        assert!(decode(br#"{"ok":true,"version":2,"volume":75,"playback":null,"tracks":[],"playingId":"missing"}"#).is_err());
        assert!(matches!(
            decode(br#"{"ok":false,"error":"Library full"}"#),
            Err(AudioError::Request { .. })
        ));
    }
}
