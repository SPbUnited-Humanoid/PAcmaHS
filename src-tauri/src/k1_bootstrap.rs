//! Starts only the already-installed Booster Studio bridges on a pinned K1.
use russh::{ChannelMsg, client, keys};
use std::{net::Ipv4Addr, path::PathBuf, sync::Arc, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

pub struct MotionPipe(client::Handle<PinnedHost>, bool);
impl MotionPipe {
    pub fn is_open(&self) -> bool {
        self.1 && !self.0.is_closed()
    }
    pub async fn run_action(
        &self,
        action: MotionAction,
        still_selected: impl FnOnce() -> bool,
    ) -> Result<(), &'static str> {
        let payload = action_payload(action);
        self.run_packet(payload, still_selected).await
    }

    pub async fn turn_head(
        &self,
        pitch: f64,
        yaw: f64,
        still_selected: impl FnOnce() -> bool,
    ) -> Result<(), &'static str> {
        if !(-0.3..=0.3).contains(&pitch) || !(-0.55..=0.55).contains(&yaw) {
            return Err("Угол головы вне безопасного диапазона PAcmaHS.");
        }
        let payload = serde_json::to_vec(
            &serde_json::json!({"cmd":"RotateHead","params":{"pitch":pitch,"yaw":yaw}}),
        )
        .map_err(|_| "Неверные углы головы.")?;
        self.run_packet(&payload, still_selected).await
    }

    async fn run_packet(
        &self,
        payload: &[u8],
        still_selected: impl FnOnce() -> bool,
    ) -> Result<(), &'static str> {
        tokio::time::timeout(Duration::from_secs(3), async {
            let channel = self
                .0
                .channel_open_direct_tcpip("127.0.0.1", 8051, "127.0.0.1", 0)
                .await
                .map_err(|_| "SSH не открыл локальный канал движения K1.")?;
            if !still_selected() {
                return Err("Подключение изменилось, команда не отправлена.");
            }
            send_packet(&mut channel.into_stream(), payload).await
        })
        .await
        .map_err(|_| "Ответ на действие не получен. Перед повтором проверь положение K1.")?
    }
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotionAction {
    Stand,
    Lie,
}

fn action_payload(action: MotionAction) -> &'static [u8] {
    match action {
        MotionAction::Stand => br#"{"cmd":"GetUp","params":{}}"#,
        MotionAction::Lie => br#"{"cmd":"LieDown","params":{}}"#,
    }
}

async fn send_packet(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    payload: &[u8],
) -> Result<(), &'static str> {
    let err = |_| "Мост движения не подтвердил действие. Проверь положение K1.";
    let mut packet = (payload.len() as u32).to_le_bytes().to_vec();
    packet.extend_from_slice(payload);
    stream.write_all(&packet).await.map_err(err)?;
    stream.flush().await.map_err(err)?;
    let len = stream.read_u32_le().await.map_err(err)? as usize;
    if !(1..=4096).contains(&len) {
        return Err("Неверный ответ моста движения K1.");
    }
    let mut data = vec![0; len];
    stream.read_exact(&mut data).await.map_err(err)?;
    #[derive(serde::Deserialize)]
    struct Reply {
        status_code: u16,
    }
    match serde_json::from_slice::<Reply>(&data) {
        Ok(Reply { status_code: 200 }) => Ok(()),
        Ok(_) => Err("K1 отклонил действие. Проверь текущий режим робота."),
        Err(_) => Err("Неверный ответ моста движения K1."),
    }
}

const START: &str = include_str!("k1_start_bridges.sh");

struct PinnedHost {
    address: Ipv4Addr,
    known_hosts: PathBuf,
    matched: Arc<std::sync::atomic::AtomicBool>,
}

impl client::Handler for PinnedHost {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        presented: &keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let keys::PublicKeyOrCertificate::PublicKey { key, .. } = presented else {
            return Ok(false);
        };
        let trusted = keys::known_hosts::check_known_hosts_path(
            &self.address.to_string(),
            22,
            key,
            &self.known_hosts,
        )
        .unwrap_or(false);
        self.matched
            .store(trusted, std::sync::atomic::Ordering::Release);
        Ok(trusted)
    }
}

pub async fn start(
    address: Ipv4Addr,
    known_hosts: PathBuf,
    password: Zeroizing<String>,
) -> Result<MotionPipe, &'static str> {
    if !address.is_private() || password.is_empty() || password.len() > 256 {
        return Err("Для запуска мостов нужен локальный профиль K1 и пароль SSH.");
    }
    tokio::time::timeout(Duration::from_secs(22), run(address, known_hosts, password))
        .await
        .map_err(|_| "Мосты K1 не подтвердили запуск вовремя. Повтори подключение.")?
}

async fn run(
    address: Ipv4Addr,
    known_hosts: PathBuf,
    password: Zeroizing<String>,
) -> Result<MotionPipe, &'static str> {
    let matched = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let handler = PinnedHost {
        address,
        known_hosts,
        matched: matched.clone(),
    };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(4)),
        keepalive_max: 3,
        ..Default::default()
    });
    let mut session = tokio::time::timeout(
        Duration::from_secs(5),
        client::connect(config, (address, 22), handler),
    )
    .await
    .map_err(|_| "SSH K1 не ответил.")?
    .map_err(|e| match e {
        russh::Error::UnknownKey => {
            "Ключ SSH робота не подтверждён в known_hosts. Пароль не отправлен."
        }
        _ if !matched.load(std::sync::atomic::Ordering::Acquire) => {
            "Не удалось подключиться к SSH K1 или подтвердить его ключ."
        }
        _ => "Не удалось открыть сеанс SSH K1.",
    })?;
    let authenticated = session
        .authenticate_password("booster", password.as_str())
        .await
        .map_err(|_| "Не удалось войти в SSH робота.")?;
    drop(password);
    if !authenticated.success() {
        return Err("K1 не принял пароль SSH.");
    }
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|_| "Не удалось открыть канал запуска мостов.")?;
    channel
        .exec(true, START)
        .await
        .map_err(|_| "Не удалось передать запрос подготовки K1.")?;
    let mut seen: usize = 0;
    while let Some(event) = channel.wait().await {
        match event {
            ChannelMsg::ExitStatus { exit_status: 0 } => {
                let ready = match tokio::time::timeout(
                    Duration::from_secs(2),
                    session.channel_open_direct_tcpip("127.0.0.1", 8051, "127.0.0.1", 0),
                )
                .await
                {
                    Ok(Ok(forward)) => {
                        let _ = forward.close().await;
                        true
                    }
                    _ => false,
                };
                return Ok(MotionPipe(session, ready));
            }
            ChannelMsg::ExitStatus { exit_status: 21 } => {
                return Err("Штатный ROS-мост K1 не запустился или не открыл порт.");
            }
            ChannelMsg::ExitStatus { exit_status: 22 } => {
                return Err("Штатный мост движения K1 не запустился.");
            }
            ChannelMsg::ExitStatus { exit_status: 23 } => {
                return Err(
                    "Мост движения доступен в сети; запуск отменён. Он должен слушать только 127.0.0.1.",
                );
            }
            ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. } | ChannelMsg::Failure => {
                break;
            }
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                seen += data.len();
                if seen > 128 * 1024 {
                    break;
                }
            }
            _ => {}
        }
    }
    Err("K1 не подтвердил готовность мостов.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    fn public_key(byte: u8) -> String {
        let mut wire = b"\0\0\0\x0bssh-ed25519\0\0\0 ".to_vec();
        wire.extend_from_slice(&[byte; 32]);
        format!("ssh-ed25519 {}", STANDARD.encode(wire))
    }

    #[tokio::test]
    async fn actions_send_one_bounded_request_over_the_motion_stream() {
        for (action, name, code) in [
            (MotionAction::Stand, "GetUp", 200),
            (MotionAction::Lie, "LieDown", 400),
        ] {
            let (mut client, mut server) = tokio::io::duplex(128);
            let handled = tokio::spawn(async move {
                let n = server.read_u32_le().await.unwrap() as usize;
                let mut payload = vec![0; n];
                server.read_exact(&mut payload).await.unwrap();
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&payload).unwrap(),
                    serde_json::json!({"cmd":name,"params":{}})
                );
                let reply =
                    serde_json::to_vec(&serde_json::json!({"status_code":code,"body":"{}"}))
                        .unwrap();
                server.write_u32_le(reply.len() as u32).await.unwrap();
                server.write_all(&reply).await.unwrap();
            });
            assert_eq!(
                send_packet(&mut client, action_payload(action))
                    .await
                    .is_ok(),
                code == 200
            );
            handled.await.unwrap();
        }
    }

    #[tokio::test]
    async fn uses_only_the_key_pinned_for_selected_address() {
        use russh::client::Handler;
        let path = std::env::temp_dir().join(format!("pa-k1-ssh-{}", uuid::Uuid::new_v4()));
        let mut pin = PinnedHost {
            address: "10.0.0.2".parse().unwrap(),
            known_hosts: path.clone(),
            matched: Default::default(),
        };
        let presented = |byte| {
            keys::PublicKey::from_openssh(&public_key(byte))
                .unwrap()
                .into()
        };
        assert!(!pin.check_server_key(&presented(3)).await.unwrap());
        std::fs::write(
            &path,
            format!("10.0.0.2 {}\n10.0.0.3 {}\n", public_key(3), public_key(4)),
        )
        .unwrap();
        assert!(pin.check_server_key(&presented(3)).await.unwrap());
        assert!(!pin.check_server_key(&presented(4)).await.unwrap());
        std::fs::remove_file(path).unwrap();
    }
}
