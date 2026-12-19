use super::*;
use russh::{Channel, ChannelMsg, client, keys};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use zeroize::Zeroizing;

const RECEIVER: &str = include_str!("../demo_deploy_remote.py");
const LOST: &str = "Ответ SSH потерян. Проверь установленную версию; операция не повторялась.";
const LOCKED: &str = "Физическое обновление требует проверенного профиля и ключа SSH K1.";
const PIN_REJECTED: &str = "Ключ SSH K1 не подтверждён. Пароль не передан.";
const MAX_RESPONSE: usize = 4096;
const MAX_REQUEST: usize = 8 * 1024 * 1024;

pub struct PinnedK1 {
    target: Target,
    address: SocketAddrV4,
    known_hosts: PathBuf,
    fingerprint: String,
    username: String,
    password: Zeroizing<String>,
}
impl PinnedK1 {
    /// This is deliberately not Deserialize: only a native resolver with a
    /// verified serial and host key can construct an endpoint.
    pub fn from_verified_profile(
        target: Target,
        address: Ipv4Addr,
        known_hosts: PathBuf,
        fingerprint: String,
        username: String,
        password: Zeroizing<String>,
    ) -> Result<Self> {
        target.validate()?;
        if target.platform() != Platform::K1
            || !address.is_private()
            || !fingerprint.starts_with("SHA256:")
            || !crate::k1_bootstrap::valid_username(&username)
            || password.is_empty()
            || password.len() > 256
        {
            return Err(LOCKED);
        }
        Ok(Self {
            target,
            address: SocketAddrV4::new(address, 22),
            known_hosts,
            fingerprint,
            username,
            password,
        })
    }

    pub fn target(&self) -> &Target {
        &self.target
    }
}

pub struct RemoteInstall {
    pub endpoint: PinnedK1,
    pub expected_current: Option<String>,
}

impl DemoDeploy {
    pub async fn status_k1(&self, endpoint: &PinnedK1) -> Result<Versions> {
        self.remote_request(endpoint, WireRequest::Status, None)
            .await
    }

    pub async fn install_k1(
        &self,
        endpoint: &PinnedK1,
        expected: Option<&str>,
        artifact: &Artifact,
    ) -> Result<Versions> {
        if artifact.manifest.version.platform != Platform::K1 {
            return Err(BAD_ARTIFACT);
        }
        if expected.is_some_and(|id| !is_hex(id, 64)) {
            return Err(BAD_ARTIFACT);
        }
        self.remote_request(
            endpoint,
            WireRequest::Install {
                expected,
                manifest: &artifact.manifest,
            },
            Some(artifact),
        )
        .await
    }

    pub async fn rollback_k1(&self, endpoint: &PinnedK1, expected: &str) -> Result<Versions> {
        if !is_hex(expected, 64) {
            return Err(BAD_ARTIFACT);
        }
        self.remote_request(endpoint, WireRequest::Rollback { expected }, None)
            .await
    }

    pub async fn install_k1_batch(
        &self,
        artifact: &Artifact,
        requests: Vec<RemoteInstall>,
    ) -> Result<Vec<Outcome>> {
        validate_targets(requests.iter().map(|r| r.endpoint.target()))?;
        let unique_host_keys: HashSet<_> =
            requests.iter().map(|r| &r.endpoint.fingerprint).collect();
        if unique_host_keys.len() != requests.len() {
            return Err("Два профиля указывают на один SSH-ключ K1.");
        }
        let mut outcomes = Vec::with_capacity(requests.len());
        for request in requests {
            let result = self
                .install_k1(
                    &request.endpoint,
                    request.expected_current.as_deref(),
                    artifact,
                )
                .await;
            outcomes.push(Outcome {
                target: request.endpoint.target,
                result,
            });
        }
        Ok(outcomes)
    }

    async fn remote_request(
        &self,
        endpoint: &PinnedK1,
        request: WireRequest<'_>,
        artifact: Option<&Artifact>,
    ) -> Result<Versions> {
        let _lock = self.lock(endpoint.target())?;
        let deadline = if artifact.is_some() {
            Duration::from_secs(8 * 60)
        } else {
            Duration::from_secs(22)
        };
        tokio::time::timeout(deadline, request_k1(endpoint, request, artifact))
            .await
            .map_err(|_| LOST)?
    }
}

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum WireRequest<'a> {
    Status,
    Install {
        expected: Option<&'a str>,
        manifest: &'a Manifest,
    },
    Rollback {
        expected: &'a str,
    },
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Reply {
    Ready { ready: bool },
    State { state: Versions },
    Failure { error: String },
}
fn remote_error(error: &str) -> &'static str {
    match error {
        "busy" => "Для K1 уже готовится другая версия RoboCup Demo.",
        "stale" => STALE,
        "no_previous" => NO_PREVIOUS,
        "platform" => "Удалённая платформа не подтверждена как K1/Linux ARM64.",
        "artifact" => BAD_ARTIFACT,
        "io" => IO,
        _ => LOST,
    }
}

struct HostPin {
    address: SocketAddrV4,
    known_hosts: PathBuf,
    fingerprint: String,
    matched: Arc<AtomicBool>,
}
impl client::Handler for HostPin {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        presented: &keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let keys::PublicKeyOrCertificate::PublicKey { key, .. } = presented else {
            return Ok(false);
        };
        let matches_profile =
            key.fingerprint(keys::HashAlg::Sha256).to_string() == self.fingerprint;
        let known = matches_profile
            && keys::known_hosts::check_known_hosts_path(
                &self.address.ip().to_string(),
                self.address.port(),
                key,
                &self.known_hosts,
            )
            .unwrap_or(false);
        self.matched.store(known, Ordering::Release);
        Ok(known)
    }
}

fn receiver_command() -> String {
    // All command bytes are compiled in. A version, path, config, or auth
    // value is never substituted into the command interpreted by the shell.
    format!("python3 -I -c '{}'", RECEIVER.replace('\'', "'\\''"))
}

async fn request_k1(
    endpoint: &PinnedK1,
    request: WireRequest<'_>,
    artifact: Option<&Artifact>,
) -> Result<Versions> {
    let mut line = serde_json::to_vec(&request).map_err(|_| BAD_ARTIFACT)?;
    if line.len() >= MAX_REQUEST {
        return Err(BAD_ARTIFACT);
    }
    line.push(b'\n');
    let matched = Arc::new(AtomicBool::new(false));
    let handler = HostPin {
        address: endpoint.address,
        known_hosts: endpoint.known_hosts.clone(),
        fingerprint: endpoint.fingerprint.clone(),
        matched: matched.clone(),
    };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(4)),
        keepalive_max: 3,
        ..Default::default()
    });
    let mut session = tokio::time::timeout(
        Duration::from_secs(5),
        client::connect(config, endpoint.address, handler),
    )
    .await
    .map_err(|_| "SSH K1 не ответил.")?
    .map_err(|e| match e {
        russh::Error::UnknownKey => PIN_REJECTED,
        _ if !matched.load(Ordering::Acquire) => PIN_REJECTED,
        _ => "Не удалось открыть сеанс SSH K1.",
    })?;
    if !session
        .authenticate_password(&endpoint.username, endpoint.password.as_str())
        .await
        .map_err(|_| "Не удалось войти в SSH робота.")?
        .success()
    {
        return Err(crate::k1_bootstrap::BAD_PASSWORD);
    }
    let mut channel = session.channel_open_session().await.map_err(|_| LOST)?;
    channel
        .exec(true, receiver_command())
        .await
        .map_err(|_| LOST)?;
    send_bytes(&channel, &line).await?;
    let mut incoming = Inbox::default();
    if let Some(artifact) = artifact {
        match incoming.line(&mut channel).await? {
            Reply::Ready { ready: true } => {}
            _ => return Err(LOST),
        }
        for item in &artifact.manifest.files {
            let src = checked_payload_file(&artifact.root, &item.path)?;
            let mut input = BufReader::new(File::open(src).map_err(|_| IO)?);
            let mut remaining = item.size;
            let mut buffer = vec![0u8; 32 * 1024];
            while remaining != 0 {
                let amount = remaining.min(buffer.len() as u64) as usize;
                input
                    .read_exact(&mut buffer[..amount])
                    .map_err(|_| BAD_ARTIFACT)?;
                send_bytes(&channel, &buffer[..amount]).await?;
                remaining -= amount as u64;
            }
            if input.read(&mut buffer[..1]).map_err(|_| IO)? != 0 {
                return Err(BAD_ARTIFACT);
            }
        }
    }
    channel.eof().await.map_err(|_| LOST)?;
    let Reply::State { state } = incoming.line(&mut channel).await? else {
        return Err(LOST);
    };
    incoming.finish(&mut channel).await?;
    Ok(state)
}

async fn send_bytes(channel: &Channel<client::Msg>, bytes: &[u8]) -> Result<()> {
    for chunk in bytes.chunks(32 * 1024) {
        channel.data_bytes(chunk.to_vec()).await.map_err(|_| LOST)?;
    }
    Ok(())
}

#[derive(Default)]
struct Inbox {
    stdout: Vec<u8>,
    stderr_bytes: usize,
    exit_status: Option<u32>,
}
impl Inbox {
    async fn receive(&mut self, channel: &mut Channel<client::Msg>) -> Result<bool> {
        match channel.wait().await {
            Some(ChannelMsg::Data { data }) => {
                if self.stdout.len() + data.len() > MAX_RESPONSE {
                    return Err(LOST);
                }
                self.stdout.extend_from_slice(&data);
            }
            Some(ChannelMsg::ExtendedData { data, .. }) => {
                self.stderr_bytes += data.len();
                if self.stderr_bytes > MAX_RESPONSE {
                    return Err(LOST);
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => self.exit_status = Some(exit_status),
            Some(ChannelMsg::ExitSignal { .. } | ChannelMsg::Failure) => return Err(LOST),
            None => return Ok(false),
            _ => {}
        }
        Ok(true)
    }

    async fn line(&mut self, channel: &mut Channel<client::Msg>) -> Result<Reply> {
        loop {
            if let Some(end) = self.stdout.iter().position(|c| *c == b'\n') {
                let data: Vec<u8> = self.stdout.drain(..=end).collect();
                match serde_json::from_slice::<Reply>(&data).map_err(|_| LOST)? {
                    Reply::Failure { error } => return Err(remote_error(&error)),
                    reply => return Ok(reply),
                }
            }
            if !self.receive(channel).await? {
                return Err(LOST);
            }
        }
    }

    async fn finish(&mut self, channel: &mut Channel<client::Msg>) -> Result<()> {
        while self.exit_status.is_none() && self.receive(channel).await? {}
        (self.exit_status == Some(0) && self.stdout.is_empty())
            .then_some(())
            .ok_or(LOST)
    }
}

#[cfg(test)]
mod tests;
