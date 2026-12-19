//! Starts only the already-installed Booster Studio bridges on a pinned K1.
use russh::{ChannelMsg, client, keys};
use std::{net::Ipv4Addr, path::PathBuf, sync::Arc, time::Duration};
use zeroize::Zeroizing;

pub const BAD_PASSWORD: &str = "K1 не принял логин или пароль SSH.";

pub fn valid_username(username: &str) -> bool {
    !username.is_empty()
        && username.len() <= 32
        && username
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

const START: &str = include_str!("k1_start_bridges.sh");

pub(crate) struct PinnedHost {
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
    username: &str,
    password: Zeroizing<String>,
) -> Result<(), &'static str> {
    if !address.is_private()
        || !valid_username(username)
        || password.is_empty()
        || password.len() > 256
    {
        return Err("Для запуска мостов нужен локальный профиль K1 и пароль SSH.");
    }
    tokio::time::timeout(
        Duration::from_secs(22),
        run(address, known_hosts, username, password),
    )
    .await
    .map_err(|_| "Мосты K1 не подтвердили запуск вовремя. Повтори подключение.")?
}

async fn run(
    address: Ipv4Addr,
    known_hosts: PathBuf,
    username: &str,
    password: Zeroizing<String>,
) -> Result<(), &'static str> {
    let session = authenticate(address, known_hosts, username, password).await?;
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
            ChannelMsg::ExitStatus { exit_status: 0 } => return Ok(()),
            ChannelMsg::ExitStatus { exit_status: 21 } => {
                return Err("Штатный ROS-мост K1 не запустился или не открыл порт.");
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

// Host authentication shared by the bridge and audio transports.
pub(crate) async fn authenticate(
    address: Ipv4Addr,
    known_hosts: PathBuf,
    username: &str,
    password: Zeroizing<String>,
) -> Result<client::Handle<PinnedHost>, &'static str> {
    if !address.is_private()
        || !valid_username(username)
        || password.is_empty()
        || password.len() > 256
    {
        return Err("Для SSH нужен локальный профиль K1 и пароль.");
    }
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
        .authenticate_password(username, password.as_str())
        .await
        .map_err(|_| "Не удалось войти в SSH робота.")?;
    drop(password);
    if !authenticated.success() {
        return Err(BAD_PASSWORD);
    }
    Ok(session)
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
