use super::protocol::{Error, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, Operation, VERSION, dispatch};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::thread;
use std::time::{Duration, Instant};

const READ_DEADLINE: Duration = Duration::from_secs(2);
const WRITE_DEADLINE: Duration = Duration::from_secs(2);
const SOCKET_NAME: &str = "pacmahs.sock";
const DESCRIPTOR_NAME: &str = "pacmahs-api.json";

#[derive(Default)]
pub struct Service {
    cancelled: Arc<AtomicBool>,
    artifacts: Mutex<Option<(Artifact, Artifact)>>,
}

struct Artifact {
    path: PathBuf,
    dev: u64,
    ino: u64,
}

impl Artifact {
    fn new(path: PathBuf, metadata: fs::Metadata) -> Self {
        Self {
            path,
            dev: metadata.dev(),
            ino: metadata.ino(),
        }
    }
}

impl Drop for Artifact {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path)
            .is_ok_and(|m| m.dev() == self.dev && m.ino() == self.ino)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

impl Service {
    pub fn start(
        path: &Path,
        handle: impl Fn(Operation) -> Result<Value, Error> + Send + 'static,
    ) -> io::Result<Self> {
        if !path.is_absolute() {
            return Err(io::Error::other("automation directory must be absolute"));
        }
        let dir = fs::symlink_metadata(path)?;
        if !dir.is_dir() || dir.mode() & 0o777 != 0o700 {
            return Err(io::Error::other("automation directory must be private"));
        }
        let socket = path.join(SOCKET_NAME);
        let socket_text = socket
            .to_str()
            .ok_or_else(|| io::Error::other("automation socket path is not UTF-8"))?;
        let descriptor_path = path.join(DESCRIPTOR_NAME);
        let mut descriptor = tempfile::NamedTempFile::new_in(path)?;
        let file_metadata = descriptor.as_file().metadata()?;
        if file_metadata.uid() != dir.uid() || file_metadata.mode() & 0o777 != 0o600 {
            return Err(io::Error::other(
                "automation directory must belong to this user",
            ));
        }
        let listener = UnixListener::bind(&socket)?;
        let socket_artifact = Artifact::new(socket.clone(), fs::symlink_metadata(&socket)?);
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;

        let instance = uuid::Uuid::new_v4();
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        serde_json::to_writer(
            &mut descriptor,
            &json!({
                "version": VERSION,
                "instanceId": instance.to_string(),
                "transport": "unix",
                "socket": socket_text,
                "token": token,
            }),
        )?;
        descriptor.write_all(b"\n")?;
        let file: File = descriptor
            .persist_noclobber(&descriptor_path)
            .map_err(|e| e.error)?;
        let descriptor_artifact = Artifact::new(descriptor_path, file.metadata()?);

        let service = Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            artifacts: Mutex::new(Some((descriptor_artifact, socket_artifact))),
        };
        let cancelled = service.cancelled.clone();
        thread::Builder::new()
            .name("pacmahs-automation".into())
            .spawn(move || {
                while !cancelled.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((socket, _)) => {
                            if socket.set_nonblocking(false).is_ok() {
                                serve(&socket, &token, &cancelled, &handle);
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(20));
                        }
                        Err(_) => break,
                    }
                }
            })?;
        Ok(service)
    }

    pub fn stop(&self) {
        self.cancelled.store(true, Ordering::Release);
        // Unpublish even if the request worker is still completing an action.
        self.artifacts
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.stop();
    }
}

fn receive(mut socket: &UnixStream) -> io::Result<Result<Vec<u8>, Error>> {
    let deadline = Instant::now() + READ_DEADLINE;
    let mut buffer = Vec::new();
    let mut chunk = [0; 1024];
    loop {
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() {
            return Ok(Err(Error::INVALID_REQUEST));
        }
        socket.set_read_timeout(Some(remain))?;
        let count = socket.read(&mut chunk)?;
        if count == 0 {
            return Ok(Err(Error::INVALID_REQUEST));
        }
        let next = &chunk[..count];
        let end = next.iter().position(|&b| b == b'\n');
        let used = end.unwrap_or(count);
        if buffer.len() + used > MAX_REQUEST_BYTES {
            return Ok(Err(Error::TOO_LARGE));
        }
        buffer.extend_from_slice(&next[..used]);
        if end.is_some() {
            return if used + 1 == count {
                Ok(Ok(buffer))
            } else {
                Ok(Err(Error::INVALID_REQUEST))
            };
        }
    }
}

fn serve(
    mut socket: &UnixStream,
    token: &str,
    cancelled: &AtomicBool,
    handle: &impl Fn(Operation) -> Result<Value, Error>,
) {
    let reply = match receive(socket) {
        Ok(Ok(request)) if !cancelled.load(Ordering::Acquire) => dispatch(&request, token, handle),
        Ok(Ok(_)) => Error::UNAVAILABLE.reply(),
        Ok(Err(error)) => error.reply(),
        Err(_) => return,
    };
    let Ok(mut response) = serde_json::to_vec(&reply) else {
        return;
    };
    if response.len() > MAX_RESPONSE_BYTES {
        response = Error::TOO_LARGE.reply().to_string().into_bytes();
    }
    response.push(b'\n');
    let deadline = Instant::now() + WRITE_DEADLINE;
    let mut remaining = response.as_slice();
    while !remaining.is_empty() {
        let timeout = deadline.saturating_duration_since(Instant::now());
        if timeout.is_zero() || socket.set_write_timeout(Some(timeout)).is_err() {
            break;
        }
        let Ok(written) = socket.write(remaining) else {
            break;
        };
        if written == 0 {
            break;
        }
        remaining = &remaining[written..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn authorized_request(socket: &Path, value: &Value) -> Value {
        let mut connection = UnixStream::connect(socket).unwrap();
        connection.write_all(value.to_string().as_bytes()).unwrap();
        connection.write_all(b"\n").unwrap();
        let mut reply = String::new();
        connection.read_to_string(&mut reply).unwrap();
        serde_json::from_str(&reply).unwrap()
    }

    #[test]
    fn private_socket_authorizes_only_current_instance_and_cleans_up() {
        let temp = tempfile::tempdir().unwrap();
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let service = Service::start(temp.path(), |op| {
            assert!(matches!(op, Operation::Info {}));
            Ok(json!({"connected": false}))
        })
        .unwrap();
        let descriptor = temp.path().join(DESCRIPTOR_NAME);
        let socket = temp.path().join(SOCKET_NAME);
        assert!(Service::start(temp.path(), |_| panic!("duplicate listener")).is_err());
        assert_eq!(
            fs::metadata(&descriptor).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&socket).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let discovery: Value = serde_json::from_reader(File::open(&descriptor).unwrap()).unwrap();
        assert_eq!(discovery["socket"], socket.to_str().unwrap());
        let reply = authorized_request(
            &socket,
            &json!({
                "version": VERSION, "token": discovery["token"], "operation":{"op":"app.info"},
            }),
        );
        assert_eq!(reply["result"]["connected"], false);
        assert_eq!(
            authorized_request(
                &socket,
                &json!({
                    "version": VERSION, "token": "not-current", "operation":{"op":"app.info"},
                })
            )["error"]["code"],
            "unauthorized"
        );
        drop(service);
        let deadline = Instant::now() + Duration::from_secs(2);
        while descriptor.exists() || socket.exists() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn permissive_and_symlink_directories_fail_closed() {
        let temp = tempfile::tempdir().unwrap();
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(Service::start(temp.path(), |_| unreachable!()).is_err());
        let path = temp.path().join("real");
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let link = temp.path().join("link");
        symlink(&path, &link).unwrap();
        assert!(Service::start(&link, |_| unreachable!()).is_err());
        assert!(!path.join(SOCKET_NAME).exists());
    }
}
