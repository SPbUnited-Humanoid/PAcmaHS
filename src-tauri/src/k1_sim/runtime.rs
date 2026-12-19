use super::{Call, MatchConfig, Phase, Status, build_progress, lock};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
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
const IMAGE: &str = "pacmahs-k1:desktop-control-v12";
const TICK: Duration = Duration::from_millis(40);
const DOCKER_ERROR: &str =
    "Не удалось связаться с локальным Docker. Запусти Docker в режиме Linux-контейнеров.";
const EXITED: &str = "Симулятор остановился. Проверь Docker и доступность 127.0.0.1:8765.";
// The scene can contain every MuJoCo body pose for all six players.
const MAX_LINE: u64 = 256 * 1024;
const MAX_CONSECUTIVE_TIMEOUTS: usize = 3;
const MAX_LATE_REPLIES: usize = 32;
const REPLY_TIMEOUT: &str = "Симулятор не ответил вовремя.";

pub(super) struct Session {
    pub id: Uuid,
    pub state: Arc<Mutex<Status>>,
    pub cancel: Arc<AtomicBool>,
    pub calls: Receiver<Call>,
    pub cleanup: Arc<Cleanup>,
    pub read_only: bool,
}

impl Session {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn publish(&self, mut status: Status) {
        status.read_only = self.read_only;
        if status.phase == Phase::Running && !self.read_only {
            status.session_id = Some(self.id.to_string());
        }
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

#[derive(Clone)]
struct Runtime {
    docker: PathBuf,
    node: PathBuf,
    path: OsString,
    host: OsString,
}

impl Runtime {
    fn discover() -> Result<Self, Status> {
        Self::discover_in(runtime_paths())
    }

    fn discover_in(paths: Vec<PathBuf>) -> Result<Self, Status> {
        let docker = paths
            .iter()
            .map(|dir| dir.join(format!("docker{}", env::consts::EXE_SUFFIX)))
            .find(|candidate| candidate.is_file())
            .ok_or_else(|| {
                Status::error("Установи Docker Desktop или Docker Engine и запусти Docker.")
            })?;
        let mut runtime = Self {
            docker,
            node: PathBuf::new(),
            path: env::join_paths(&paths).map_err(|_| Status::error("Некорректный PATH."))?,
            host: local_daemon(),
        };
        let mut checked = Vec::new();
        for dir in paths {
            let candidate = dir.join(format!("node{}", env::consts::EXE_SUFFIX));
            if !candidate.is_file() || checked.contains(&candidate) {
                continue;
            }
            if runtime.supports_node(&candidate) {
                runtime.node = candidate;
                return Ok(runtime);
            }
            checked.push(candidate);
        }
        let message = if checked.is_empty() {
            "Для симулятора нужен Node.js 24 или новее в PATH."
        } else {
            "Найденный Node.js нельзя запустить с параметрами симулятора. Установи Node.js 24 или новее."
        };
        Err(Status::error(message))
    }

    fn supports_node(&self, candidate: &Path) -> bool {
        let mut command = self.command(candidate);
        command.stderr(Stdio::null()).args([
            "--permission",
            "--disallow-code-generation-from-strings",
            "--max-old-space-size=32",
            "-e",
            "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)",
        ]);
        let Ok(mut child) = command.spawn() else {
            return false;
        };
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) if Instant::now() < deadline => thread::sleep(TICK),
                _ => {
                    terminate(&mut child);
                    return false;
                }
            }
        }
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
            command.current_dir(dir).stderr(Stdio::piped());
        } else {
            command.stdout(Stdio::piped());
        }
        let mut child = command.spawn().map_err(|_| Status::error(DOCKER_ERROR))?;
        let output = child.stderr.take().map(build_progress::read);
        let mut progress = build_progress::Tracker::default();
        let deadline = Instant::now() + timeout;
        loop {
            if let (Some(output), Some(session)) = (&output, session) {
                let changed = output
                    .try_iter()
                    .take(64)
                    .fold(false, |changed, line| progress.ingest(&line) || changed);
                if changed {
                    let mut status = Status::new(Phase::Starting, None);
                    status.build_progress = progress.current();
                    session.publish(status);
                }
            }
            match child.try_wait() {
                Ok(Some(code)) if code.success() => {
                    if building && let Some(session) = session {
                        let mut status = Status::new(Phase::Starting, None);
                        status.build_progress =
                            progress.current().map(build_progress::Progress::launching);
                        session.publish(status);
                    }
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
        let mut status = Status::new(Phase::Starting, None);
        status.build_progress = Some(build_progress::Progress::initial());
        session.publish(status);
        self.docker(
            &["build", "--progress=rawjson", "-t", IMAGE, "."],
            Duration::from_secs(1800),
            Some(session),
            Some(context),
        )?;
        Ok(())
    }
}

// The private --cidfile pins the immutable ID. A crash before it is written
// may leave only the launcher's random session label. Never resolve a mutable
// container name on its own: a later, unrelated container can reuse it.
struct OwnedContainer {
    runtime: Runtime,
    name: String,
    id: Option<String>,
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

impl OwnedContainer {
    fn lookup(&self) -> Result<Option<String>, Status> {
        let filter = match &self.id {
            Some(id) => format!("id={id}"),
            None => format!("label=io.pacmahs.sim-session={}", self.name),
        };
        let found = self.runtime.docker(
            &["container", "ls", "-aq", "--no-trunc", "--filter", &filter],
            Duration::from_secs(4),
            None,
            None,
        )?;
        if found.is_empty() {
            return Ok(None);
        }
        if !valid_id(&found) || self.id.as_ref().is_some_and(|id| id != &found) {
            return Err(Status::error(
                "Docker не подтвердил идентификатор симулятора.",
            ));
        }
        Ok(Some(found))
    }

    fn remove(&mut self) -> Result<(), Status> {
        let Some(id) = self.lookup()? else {
            return Ok(());
        };
        self.id = Some(id.clone());
        // A concurrent --rm may win. Only an authoritative absence check,
        // never the rm exit status, can release ownership.
        let _ = self
            .runtime
            .docker(&["rm", "-f", &id], Duration::from_secs(5), None, None);
        if self.lookup()?.is_some() {
            return Err(Status::error("Контейнер симулятора ещё работает."));
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Cleanup(Mutex<Vec<OwnedContainer>>);

impl Cleanup {
    pub(super) fn pending(&self) -> bool {
        // Never block the update gate on Docker I/O.
        !self.0.try_lock().is_ok_and(|owned| owned.is_empty())
    }

    #[cfg(test)]
    fn track(&self, runtime: Runtime, name: String) -> Result<(), Status> {
        self.track_all(runtime, vec![name])
    }

    fn track_all(&self, runtime: Runtime, names: Vec<String>) -> Result<(), Status> {
        let mut ticket = lock(&self.0);
        if !ticket.is_empty() {
            return Err(Status::error(
                "Остановка прошлого симулятора не подтверждена.",
            ));
        }
        ticket.extend(names.into_iter().map(|name| OwnedContainer {
            runtime: runtime.clone(),
            name,
            id: None,
        }));
        Ok(())
    }

    fn pin(&self, id: &str) {
        if let Some(owned) = lock(&self.0).first_mut()
            && valid_id(id)
            && owned.id.is_none()
        {
            owned.id = Some(id.to_owned());
        }
    }

    pub(super) fn verify(&self) -> Result<(), Status> {
        let mut ticket = lock(&self.0);
        while let Some(owned) = ticket.last_mut() {
            owned.remove().map_err(|error| {
                Status::error(format!(
                    "{} Остановка {} не подтверждена. Повтори выключение.",
                    error.message.unwrap_or_default(),
                    owned.name
                ))
            })?;
            ticket.pop();
        }
        Ok(())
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

pub(super) fn run(
    mut session: Session,
    prepare: bool,
    config: MatchConfig,
    snapshot: bool,
) -> Result<(), Status> {
    session.read_only = snapshot;
    let runtime = Runtime::discover()?;
    let dir = unpack().map_err(|_| Status::error("Не удалось подготовить временную папку K1."))?;
    let context = dir.path().join("sim/k1");
    let snapshot_image = if snapshot {
        let id = runtime.docker(
            &["image", "inspect", "--format", "{{.Id}}", "pacmahs-k1:robot-snapshot"],
            Duration::from_secs(8), Some(&session), None,
        ).map_err(|_| Status::error("Образ с кодом K1 не найден. Собери его из офлайн-снимка: make sim-robot-build K1_SNAPSHOT=…"))?;
        if !id.strip_prefix("sha256:").is_some_and(valid_id) {
            return Err(Status::error("Docker не подтвердил образ с кодом K1."));
        }
        Some(id)
    } else {
        None
    };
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
    let name = format!("pacmahs-sim-{}", session.id);
    let cid_file = dir.path().join("session.cid");
    let mut command = runtime.command(&runtime.node);
    command
        .current_dir(&context)
        .env("PACMAHS_SIM_NAME", &name)
        .env("PACMAHS_SIM_CID_FILE", &cid_file)
        .env("PACMAHS_SIM_IMAGE", IMAGE)
        .env(
            "PACMAHS_SIM_MATCH",
            serde_json::to_string(&config).expect("fixed match configuration"),
        );
    if let Some(image) = snapshot_image {
        command
            .env("PACMAHS_ROBOT_IMAGE_ID", image)
            .arg("run-snapshot.mjs");
        session
            .cleanup
            .track_all(runtime, vec![name.clone(), format!("{name}-soccer")])?;
    } else {
        command.args(["run.mjs", "--camera", "--scenario", "--control"]);
        let mut names = vec![name.clone()];
        for team in ["blue", "red"] {
            for player in 1..=3 {
                names.push(format!("{name}-demo-{team}-{player}"));
            }
        }
        session.cleanup.track_all(runtime, names)?;
    }
    let result = serve(&session, command, &name);
    if let Ok(file) = fs::symlink_metadata(&cid_file)
        && file.is_file()
        && (64..=66).contains(&file.len())
        && let Ok(id) = fs::read_to_string(cid_file)
    {
        session.cleanup.pin(id.trim());
    }
    session.cleanup.verify()?;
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
) -> Result<Option<String>, Status> {
    while !session.cancelled() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match lines.recv_timeout(TICK.min(remaining)) {
            Ok(line) => return Ok(Some(line)),
            Err(RecvTimeoutError::Disconnected) => return Err(Status::error(EXITED)),
            Err(RecvTimeoutError::Timeout) => (),
        }
    }
    Ok(None)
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
    let ready = receive(session, lines, Instant::now() + Duration::from_secs(45))?
        .ok_or_else(|| Status::error(REPLY_TIMEOUT))?;
    if ready != format!("K1-SIM {name}") {
        return Err(Status::error(
            "Не удалось подтвердить запуск своей сессии K1.",
        ));
    }
    session.publish(Status::new(Phase::Running, None));
    let mut id = 0u32;
    let mut late = VecDeque::new();
    let mut consecutive_timeouts = 0;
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
        id = id % 1_000_000_000 + 1;
        let envelope = json!({"id":id, "request":call.request});
        writeln!(child.stdin.as_mut().unwrap(), "{envelope}").map_err(|_| Status::error(EXITED))?;
        let reply = loop {
            let Some(line) = receive(session, lines, call.expires)? else {
                if session.cancelled() {
                    return Ok(());
                }
                if late.len() == MAX_LATE_REPLIES {
                    late.pop_front();
                }
                late.push_back(id);
                consecutive_timeouts += 1;
                // The caller sees the failure. In particular, never replay a
                // mutating request whose acknowledgement may have been lost.
                break Err(REPLY_TIMEOUT.to_owned());
            };
            let (response_id, response) = decode_reply(&line)
                .ok_or_else(|| Status::error("Некорректный ответ симулятора."))?;
            if response_id == id {
                consecutive_timeouts = 0;
                break response;
            }
            if let Some(position) = late.iter().position(|&old| old == response_id) {
                late.remove(position);
                continue;
            }
            return Err(Status::error("Неизвестный ответ симулятора."));
        };
        let _ = call.reply.send(reply);
        if consecutive_timeouts >= MAX_CONSECUTIVE_TIMEOUTS {
            return Err(Status::error("Симулятор не ответил на три запроса подряд."));
        }
    }
    Ok(())
}

fn decode_reply(line: &str) -> Option<(u32, Result<Value, String>)> {
    let mut data: Value = serde_json::from_str(line).ok()?;
    if data["kind"] != "pacmahs-sim-response" {
        return None;
    }
    let id = u32::try_from(data["id"].as_u64()?).ok()?;
    if !(1..=i32::MAX as u32).contains(&id) {
        return None;
    }
    let reply = match (data["snapshot"].is_object(), data["error"].as_str()) {
        (true, None) => Ok(data["snapshot"].take()),
        (false, Some(error)) => Err(error.to_owned()),
        _ => return None,
    };
    Some((id, reply))
}

#[cfg(test)]
fn decode(line: &str, id: u32) -> Option<Result<Value, String>> {
    let (observed, reply) = decode_reply(line)?;
    (observed == id).then_some(reply)
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
