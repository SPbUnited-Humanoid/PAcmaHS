use super::{Call, Phase, Status, lock};
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
    },
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;
use uuid::Uuid;

const ASSETS: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/sim_assets.rs"));
const IMAGE: &str = "pacmahs-k1:desktop-control-v1";
const TICK: Duration = Duration::from_millis(40);
const DOCKER_ERROR: &str =
    "Не удалось связаться с локальным Docker. Запусти Docker в режиме Linux-контейнеров.";
const EXITED: &str = "Симулятор остановился. Проверь Docker и доступность 127.0.0.1:8765.";
const MAX_LINE: u64 = 16 * 1024;

pub(super) struct Session {
    pub state: Arc<Mutex<Status>>,
    pub cancel: Arc<AtomicBool>,
    pub calls: Receiver<Call>,
}

impl Session {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn publish(&self, status: Status) {
        let mut state = lock(&self.state);
        if !self.cancelled() {
            *state = status;
        }
    }
}

fn unpack() -> std::io::Result<TempDir> {
    let dir = tempfile::Builder::new().prefix("pacmahs-k1-").tempdir()?;
    for (name, data) in ASSETS {
        let file = dir.path().join(name);
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(file, data)?;
    }
    Ok(dir)
}

// Finder launches GUI apps with a different PATH than Terminal.
fn runtime_paths() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = vec![];
    #[cfg(target_os = "macos")]
    paths.extend(
        [
            "/opt/homebrew/opt/node@24/bin",
            "/usr/local/opt/node@24/bin",
            "/Applications/Docker.app/Contents/Resources/bin",
            "/opt/homebrew/bin",
        ]
        .map(PathBuf::from),
    );
    #[cfg(windows)]
    if let Some(program_files) = env::var_os("ProgramFiles").map(PathBuf::from) {
        paths.extend([
            program_files.join("nodejs"),
            program_files.join(r"Docker\Docker\resources\bin"),
        ]);
    }
    #[cfg(unix)]
    paths.extend(["/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    paths.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
    paths.retain(|p| p.is_absolute());
    paths
}

fn local_daemon() -> OsString {
    #[cfg(windows)]
    return "npipe:////./pipe/docker_engine".into();
    #[cfg(unix)]
    {
        let mut paths = Vec::new();
        if let Some(dir) = env::var_os("XDG_RUNTIME_DIR") {
            paths.push(PathBuf::from(dir).join("docker.sock"));
        }
        if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
            paths.push(home.join(".docker/run/docker.sock"));
            paths.push(home.join(".docker/desktop/docker.sock"));
        }
        let socket = paths
            .into_iter()
            .find(|p| p.is_absolute() && p.exists())
            .unwrap_or_else(|| PathBuf::from("/var/run/docker.sock"));
        let mut host = OsString::from("unix://");
        host.push(socket);
        host
    }
}

struct Runtime {
    docker: PathBuf,
    node: PathBuf,
    path: OsString,
    host: OsString,
}

impl Runtime {
    fn discover() -> Result<Self, Status> {
        let paths = runtime_paths();
        let executable = |name: &str| {
            paths
                .iter()
                .map(|dir| dir.join(format!("{name}{}", env::consts::EXE_SUFFIX)))
                .find(|candidate| candidate.is_file())
        };
        Ok(Self {
            docker: executable("docker").ok_or_else(|| {
                Status::error("Установи Docker Desktop или Docker Engine и запусти Docker.")
            })?,
            node: executable("node")
                .ok_or_else(|| Status::error("Для симулятора нужен Node.js 24 в PATH."))?,
            path: env::join_paths(paths).map_err(|_| Status::error("Некорректный PATH."))?,
            host: local_daemon(),
        })
    }

    fn command(&self, executable: &Path) -> Command {
        let mut command = Command::new(executable);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        command
            .env("PATH", &self.path)
            .env("DOCKER_HOST", &self.host)
            .env_remove("DOCKER_CONTEXT")
            .env_remove("DOCKER_TLS_VERIFY")
            .env_remove("DOCKER_TLS")
            .env_remove("DOCKER_CERT_PATH")
            .env_remove("DOCKER_DEFAULT_PLATFORM")
            .env_remove("BUILDKIT_HOST")
            .env("BUILDX_BUILDER", "default")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env("WS_NO_BUFFER_UTIL", "1")
            .env("WS_NO_UTF_8_VALIDATE", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        command
    }

    // Only the two exact-name queries capture stdout; their result is at most
    // one image/container identifier. Builds must never block on a full pipe.
    fn docker(
        &self,
        args: &[&str],
        timeout: Duration,
        session: Option<&Session>,
        build_dir: Option<&Path>,
    ) -> Result<String, Status> {
        let mut command = self.command(&self.docker);
        command.args(args);
        let building = build_dir.is_some();
        if let Some(dir) = build_dir {
            command.current_dir(dir).stdout(Stdio::inherit());
        } else {
            command.stdout(Stdio::piped());
        }
        let mut child = command.spawn().map_err(|_| Status::error(DOCKER_ERROR))?;
        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(code)) if code.success() => {
                    let mut line = String::new();
                    if let Some(mut out) = child.stdout.take() {
                        out.read_to_string(&mut line)
                            .map_err(|_| Status::error(DOCKER_ERROR))?;
                    }
                    return Ok(line.trim().into());
                }
                Ok(None)
                    if Instant::now() < deadline && !session.is_some_and(Session::cancelled) =>
                {
                    thread::sleep(TICK)
                }
                _ => {
                    terminate(&mut child);
                    return Err(Status::error(if building {
                        "Не удалось собрать образ K1. Проверь интернет, свободное место и Docker."
                    } else {
                        DOCKER_ERROR
                    }));
                }
            }
        }
    }

    fn prepare(&self, session: &Session, prepare: bool, context: &Path) -> Result<(), Status> {
        let image = self.docker(
            &["image", "ls", "--quiet", IMAGE],
            Duration::from_secs(8),
            Some(session),
            None,
        )?;
        if !image.is_empty() || session.cancelled() {
            return Ok(());
        }
        if !prepare {
            let mut state = Status::error(
                "Первый запуск: нужно скачать зависимости и собрать локальный образ K1. Потребуются интернет и место на диске.",
            );
            state.needs_build = true;
            return Err(state);
        }
        session.publish(Status::new(
            Phase::Starting,
            Some(
                "Подготовка образа K1. При первом запуске это может занять несколько минут.".into(),
            ),
        ));
        self.docker(
            &["build", "-t", IMAGE, "."],
            Duration::from_secs(1800),
            Some(session),
            Some(context),
        )?;
        Ok(())
    }

    // Always use a random per-session name; never stop by image, port or prefix.
    // Re-check the exact ID even if Node exited unexpectedly or was interrupted.
    fn cleanup(&self, name: &str) -> Result<(), Status> {
        let filter = format!("name=^/{name}$");
        let inspect = || {
            self.docker(
                &["container", "ls", "-aq", "--no-trunc", "--filter", &filter],
                Duration::from_secs(4),
                None,
                None,
            )
        };
        let id = inspect()?;
        if id.is_empty() {
            return Ok(());
        }
        if id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()) {
            let _ = self.docker(&["rm", "-f", &id], Duration::from_secs(5), None, None);
            if inspect()?.is_empty() {
                return Ok(());
            }
        }
        Err(Status::error(format!(
            "Не удалось подтвердить остановку контейнера {name}."
        )))
    }
}

// Call only before reaping the owned child; never signal an inherited group.
fn terminate(child: &mut Child) {
    if child.try_wait().is_ok_and(|status| status.is_none()) {
        #[cfg(unix)]
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &format!("-{}", child.id())])
            .status();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            if let Some(root) = env::var_os("SystemRoot") {
                let _ = Command::new(PathBuf::from(root).join(r"System32\taskkill.exe"))
                    .creation_flags(0x08000000)
                    .args(["/T", "/F", "/PID", &child.id().to_string()])
                    .status();
            }
        }
        let _ = child.kill();
    }
    let _ = child.wait();
}

pub(super) fn run(session: Session, prepare: bool) -> Result<(), Status> {
    let runtime = Runtime::discover()?;
    let dir = unpack().map_err(|_| Status::error("Не удалось подготовить временную папку K1."))?;
    let context = dir.path().join("sim/k1");
    let result = runtime.prepare(&session, prepare, &context);
    if session.cancelled() {
        return Ok(());
    }
    result?;
    if TcpListener::bind(("127.0.0.1", 8765)).is_err() {
        return Err(Status::error(
            "127.0.0.1:8765 уже занят. Останови внешний симулятор или подключись к нему только для чтения.",
        ));
    }
    let name = format!("pacmahs-sim-{}", Uuid::new_v4());
    let mut command = runtime.command(&runtime.node);
    command
        .current_dir(&context)
        .env("PACMAHS_SIM_NAME", &name)
        .env("PACMAHS_SIM_IMAGE", IMAGE)
        .args(["run.mjs", "--camera", "--scenario", "--control"]);
    let result = serve(&session, command, &name);
    runtime.cleanup(&name)?;
    if session.cancelled() { Ok(()) } else { result }
}

fn lines(output: impl Read + Send + 'static) -> Receiver<String> {
    let (writer, reader) = mpsc::sync_channel(4);
    thread::spawn(move || {
        let mut output = BufReader::new(output);
        loop {
            let mut line = String::new();
            if let Ok(1..=MAX_LINE) = (&mut output)
                .take(MAX_LINE + 1)
                .read_line(&mut line)
                .map(|size| size as u64)
                && line.ends_with('\n')
                && writer.send(line.trim_end().into()).is_ok()
            {
                continue;
            }
            break;
        }
    });
    reader
}

fn receive(
    session: &Session,
    lines: &Receiver<String>,
    deadline: Instant,
) -> Result<String, Status> {
    while !session.cancelled() && Instant::now() < deadline {
        match lines.recv_timeout(TICK) {
            Ok(line) => return Ok(line),
            Err(RecvTimeoutError::Disconnected) => return Err(Status::error(EXITED)),
            Err(RecvTimeoutError::Timeout) => (),
        }
    }
    Err(Status::error("Симулятор не ответил вовремя."))
}

fn serve(session: &Session, mut command: Command, name: &str) -> Result<(), Status> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| Status::error("Не удалось запустить Node.js. Установи Node.js 24."))?;
    let output = lines(child.stdout.take().unwrap());
    let result = exchange(session, &mut child, &output, name);
    // EOF is the launcher's graceful shutdown signal, including when PAcmaHS crashes.
    drop(child.stdin.take());
    drop(output);
    let deadline = Instant::now() + Duration::from_secs(6);
    while child.try_wait().is_ok_and(|status| status.is_none()) && Instant::now() < deadline {
        thread::sleep(TICK);
    }
    terminate(&mut child);
    result
}

fn exchange(
    session: &Session,
    child: &mut Child,
    lines: &Receiver<String>,
    name: &str,
) -> Result<(), Status> {
    let ready = receive(session, lines, Instant::now() + Duration::from_secs(45))?;
    if ready != format!("K1-SIM {name}") {
        return Err(Status::error(
            "Не удалось подтвердить запуск своей сессии K1.",
        ));
    }
    session.publish(Status::new(Phase::Running, None));
    let mut id = 0u32;
    while !session.cancelled() {
        if !matches!(child.try_wait(), Ok(None)) {
            return Err(Status::error(EXITED));
        }
        let call = match session.calls.recv_timeout(TICK) {
            Ok(call) => call,
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => continue,
        };
        if session.cancelled() || call.reply.is_closed() || Instant::now() >= call.expires {
            continue;
        }
        id = id % i32::MAX as u32 + 1;
        let envelope = json!({"id":id, "request":call.request});
        writeln!(child.stdin.as_mut().unwrap(), "{envelope}").map_err(|_| Status::error(EXITED))?;
        let line = receive(session, lines, call.expires)?;
        let reply =
            decode(&line, id).ok_or_else(|| Status::error("Некорректный ответ симулятора."))?;
        let _ = call.reply.send(reply);
    }
    Ok(())
}

fn decode(line: &str, id: u32) -> Option<Result<Value, String>> {
    let mut data: Value = serde_json::from_str(line).ok()?;
    if data["kind"] != "pacmahs-sim-response" || data["id"] != id {
        return None;
    }
    match (data["snapshot"].is_object(), data["error"].as_str()) {
        (true, None) => Some(Ok(data["snapshot"].take())),
        (false, Some(error)) => Some(Err(error.to_owned())),
        _ => None,
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
