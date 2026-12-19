use super::*;
use russh::{
    ChannelId,
    server::{self, Server, Session},
};
use std::io::BufRead;
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc;

type SResult<T> = std::result::Result<T, russh::Error>;

struct Fixture {
    store: PathBuf,
    authenticated: Arc<AtomicUsize>,
    tx: Option<mpsc::Sender<Vec<u8>>>,
}

impl Server for Fixture {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        Self {
            store: self.store.clone(),
            authenticated: self.authenticated.clone(),
            tx: None,
        }
    }
}

impl server::Handler for Fixture {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, pass: &str) -> SResult<server::Auth> {
        self.authenticated.fetch_add(1, Ordering::SeqCst);
        Ok(if (user, pass) == ("fixture", "fixture-password") {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> SResult<()> {
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> SResult<()> {
        if data != receiver_command().as_bytes() || self.tx.is_some() {
            session.channel_failure(channel)?;
            return Ok(());
        }
        let mut child = Command::new("python3")
            .args(["-I", "-c", concat!(
                "import runpy,sys; runpy.run_path(sys.argv[1])['main'](__import__('pathlib').Path(sys.argv[2]))"
            )])
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/demo_deploy_remote.py"))
            .arg(&self.store)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().expect("local Python fixture");
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        self.tx = Some(tx);
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let handle = session.handle();
        let runtime = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            while let Ok(bytes) = rx.recv() {
                if input.write_all(&bytes).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            let mut line = Vec::new();
            while output.read_until(b'\n', &mut line).unwrap_or(0) > 0 {
                if runtime
                    .block_on(handle.data(channel, std::mem::take(&mut line)))
                    .is_err()
                {
                    break;
                }
            }
            let status = child.wait().ok().and_then(|s| s.code()).unwrap_or(1) as u32;
            let _ = runtime.block_on(handle.exit_status_request(channel, status));
            let _ = runtime.block_on(handle.eof(channel));
            let _ = runtime.block_on(handle.close(channel));
        });
        session.channel_success(channel)?;
        Ok(())
    }

    async fn data(&mut self, _: ChannelId, data: &[u8], _: &mut Session) -> SResult<()> {
        if let Some(tx) = &self.tx {
            let _ = tx.send(data.to_vec());
        }
        Ok(())
    }

    async fn channel_eof(&mut self, _: ChannelId, _: &mut Session) -> SResult<()> {
        self.tx.take();
        Ok(())
    }
    async fn channel_close(&mut self, _: ChannelId, _: &mut Session) -> SResult<()> {
        self.tx.take();
        Ok(())
    }
}

fn artifact_for_k1(commit: char, payload: &[u8]) -> (tempfile::TempDir, Artifact) {
    let source = tempfile::tempdir().unwrap();
    fs::create_dir(source.path().join("bin")).unwrap();
    fs::write(source.path().join("bin/brain"), payload).unwrap();
    let artifact = Artifact::scan(
        source.path().into(),
        std::iter::repeat_n(commit, 40).collect(),
        Platform::K1,
        "0".repeat(64),
    )
    .unwrap();
    (source, artifact)
}

#[tokio::test]
#[ignore = "opens a loopback-only SSH fixture and uses local Python and ssh-keygen"]
async fn verifies_remote_pin_transfer_rejects_bad_file_and_rolls_back() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let store = root.join("remote-store");
    let key_path = root.join("fixture-key");
    assert!(
        Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&key_path)
            .status()
            .unwrap()
            .success()
    );
    let key = keys::load_secret_key(&key_path, None).unwrap();
    let pin = key
        .public_key()
        .fingerprint(keys::HashAlg::Sha256)
        .to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let std::net::SocketAddr::V4(address) = listener.local_addr().unwrap() else {
        panic!("IPv4 fixture")
    };
    let known_hosts = root.join("known_hosts");
    keys::known_hosts::learn_known_hosts_path(
        "127.0.0.1",
        address.port(),
        key.public_key(),
        &known_hosts,
    )
    .unwrap();
    let config = Arc::new(server::Config {
        keys: vec![key],
        auth_rejection_time: Duration::ZERO,
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let count = Arc::new(AtomicUsize::new(0));
    let mut server = Fixture {
        store: store.clone(),
        authenticated: count.clone(),
        tx: None,
    };
    let runner =
        tokio::spawn(async move { server.run_on_socket(config, &listener).await.unwrap() });
    let mut endpoint = PinnedK1 {
        target: Target::Physical {
            profile_id: "fixture".into(),
            robot_serial: "fixture-serial".into(),
        },
        address,
        known_hosts,
        fingerprint: "SHA256:wrong-fixture".into(),
        username: "fixture".into(),
        password: Zeroizing::new("fixture-password".into()),
    };
    let deploy = DemoDeploy::new(root.join("local-store"));
    assert_eq!(deploy.status_k1(&endpoint).await, Err(PIN_REJECTED));
    assert_eq!(count.load(Ordering::SeqCst), 0);
    endpoint.fingerprint = pin;
    assert_eq!(
        deploy.status_k1(&endpoint).await.unwrap(),
        Versions::default()
    );
    let (_old_src, old) = artifact_for_k1('a', b"old");
    let (fresh, new) = artifact_for_k1('b', &vec![0x40; 140_000]);
    let first = deploy.install_k1(&endpoint, None, &old).await.unwrap();
    assert_eq!(first.current.as_ref(), Some(&old.version()));
    assert_eq!(deploy.install_k1(&endpoint, None, &new).await, Err(STALE));
    fs::write(fresh.path().join("bin/brain"), vec![0x10; 140_000]).unwrap();
    assert_eq!(
        deploy.install_k1(&endpoint, Some(old.id()), &new).await,
        Err(BAD_ARTIFACT)
    );
    assert_eq!(deploy.status_k1(&endpoint).await.unwrap(), first);
    fs::write(fresh.path().join("bin/brain"), vec![0x40; 140_000]).unwrap();
    let second = deploy
        .install_k1(&endpoint, Some(old.id()), &new)
        .await
        .unwrap();
    assert_eq!(second.current.as_ref(), Some(&new.version()));
    assert_eq!(second.previous.as_ref(), Some(&old.version()));
    let rollback = deploy.rollback_k1(&endpoint, new.id()).await.unwrap();
    assert_eq!(rollback.current.as_ref(), Some(&old.version()));
    assert_eq!(rollback.previous.as_ref(), Some(&new.version()));
    assert_eq!(
        fs::read(
            store
                .join("versions")
                .join(old.id())
                .join("payload/bin/brain")
        )
        .unwrap(),
        b"old",
    );
    runner.abort();
}
