use serde::Serialize;
use std::ffi::OsStr;
use std::fs;
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::Manager;

const SHORT: Duration = Duration::from_secs(30);
const FETCH: Duration = Duration::from_secs(180);
const LFS: Duration = Duration::from_secs(300);
const GIT_LIMIT: u64 = 8 * 1024 * 1024;
const CACHE_ERROR: &str = "Не удалось открыть хранилище версий RoboCup Demo.";
const ACCESS_ERROR: &str =
    "GitHub недоступен. Проверь адрес и настроенный на компьютере доступ Git/SSH.";
const UNKNOWN_SHA: &str = "Этот коммит не получен. Обнови историю ветки или тега.";
const SOURCE_CHANGED: &str = "Подготовленная копия изменена. PAcmaHS не будет затирать её или запускать вместо выбранного коммита.";
static REPO_OPERATION: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, PartialEq, Eq)]
enum Transport {
    Github,
    Local,
}

struct RepoUrl {
    canonical: String,
    remote: String,
    key: String,
    transport: Transport,
}

impl RepoUrl {
    fn parse(value: &str) -> Result<Self, String> {
        const INVALID: &str =
            "Укажи адрес репозитория github.com без логина, токена и дополнительных параметров.";
        let value = value.trim().trim_end_matches('/');
        let (prefix, tail) = if let Some(tail) = value.strip_prefix("https://github.com/") {
            ("https://github.com/", tail)
        } else if let Some(tail) = value
            .strip_prefix("git@github.com:")
            .or_else(|| value.strip_prefix("ssh://git@github.com/"))
        {
            ("ssh://git@github.com/", tail)
        } else {
            return Err(INVALID.into());
        };
        let (owner, name) = tail.split_once('/').ok_or(INVALID)?;
        let name = name.strip_suffix(".git").unwrap_or(name);
        let owner_valid = !owner.is_empty()
            && owner.len() <= 39
            && !owner.starts_with('-')
            && !owner.ends_with('-')
            && !windows_device_name(owner)
            && owner
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-');
        let name_valid = !name.is_empty()
            && name.len() <= 100
            && !matches!(name, "." | "..")
            && !name.ends_with('.')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && !windows_device_name(name);
        if !owner_valid || !name_valid {
            return Err(INVALID.into());
        }
        let key = format!(
            "{}/{}",
            owner.to_ascii_lowercase(),
            name.to_ascii_lowercase()
        );
        let canonical = format!("{prefix}{key}.git");
        Ok(Self {
            remote: canonical.clone(),
            canonical,
            key,
            transport: Transport::Github,
        })
    }

    fn resolved_remote(&self, cwd: &Path) -> Result<String, String> {
        if self.transport == Transport::Local {
            return Ok(self.remote.clone());
        }
        let resolved = git(
            cwd,
            &["ls-remote", "--get-url", "--", &self.remote],
            self.transport,
            SHORT,
            ACCESS_ERROR,
        )?;
        let remote = Self::parse(resolved.trim()).map_err(|_| ACCESS_ERROR)?;
        if remote.key != self.key {
            return Err(ACCESS_ERROR.into());
        }
        // Keep the original argument so Git applies a permitted local rewrite once.
        Ok(remote.canonical)
    }
}

fn windows_device_name(s: &str) -> bool {
    let n = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(n.as_str(), "CON" | "NUL" | "AUX" | "PRN")
        || ((n.starts_with("COM") || n.starts_with("LPT"))
            && n.len() == 4
            && n.as_bytes()[3].is_ascii_digit())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Catalog {
    url: String,
    default_ref: Option<String>,
    refs: Vec<GitRef>,
}

#[derive(Serialize)]
struct GitRef {
    name: String,
    label: String,
    kind: &'static str,
    sha: String,
}

#[derive(Serialize)]
pub(crate) struct Commit {
    sha: String,
    date: String,
    title: String,
}

#[derive(Serialize)]
pub(crate) struct PreparedSource {
    url: String,
    sha: String,
    path: PathBuf,
}

fn sha_valid(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn ref_kind(name: &str) -> Option<(&'static str, &str)> {
    let (kind, label) = if let Some(label) = name.strip_prefix("refs/heads/") {
        ("branch", label)
    } else {
        ("tag", name.strip_prefix("refs/tags/")?)
    };
    if label.is_empty()
        || name.len() > 512
        || name.ends_with('.')
        || name.contains("..")
        || name.contains("@{")
        || label
            .split('/')
            .any(|s| s.is_empty() || s.starts_with('.') || s.ends_with(".lock"))
        || name
            .bytes()
            .any(|b| b <= b' ' || b == 0x7f || b"~^:?*[\\ ".contains(&b))
    {
        return None;
    }
    Some((kind, label))
}

fn parse_catalog(repo: &RepoUrl, output: &str) -> Catalog {
    let mut default_ref = None;
    let mut refs = std::collections::BTreeMap::new();
    let mut peeled = std::collections::BTreeMap::new();
    for line in output.lines() {
        let Some((value, name)) = line.split_once('\t') else {
            continue;
        };
        if name == "HEAD"
            && let Some(target) = value.strip_prefix("ref: ")
            && ref_kind(target).is_some_and(|(kind, _)| kind == "branch")
        {
            default_ref = Some(target.to_owned());
        }
        if !sha_valid(value) {
            continue;
        }
        if let Some(name) = name.strip_suffix("^{}") {
            peeled.insert(name, value);
        } else if let Some((kind, label)) = ref_kind(name) {
            refs.insert(
                name,
                GitRef {
                    name: name.into(),
                    label: label.into(),
                    kind,
                    sha: value.into(),
                },
            );
        }
    }
    for (name, value) in peeled {
        if let Some(git_ref) = refs.get_mut(name)
            && git_ref.kind == "tag"
        {
            git_ref.sha = value.into();
        }
    }
    let mut refs: Vec<_> = refs.into_values().collect();
    default_ref = default_ref.filter(|name| refs.iter().any(|r| r.name == *name));
    if let Some(i) = refs
        .iter()
        .position(|r| Some(&r.name) == default_ref.as_ref())
    {
        refs[..=i].rotate_right(1);
    }
    Catalog {
        url: repo.canonical.clone(),
        default_ref,
        refs,
    }
}

struct Store<'a> {
    repo: &'a RepoUrl,
    dir: PathBuf,
    mirror: PathBuf,
    packages: PathBuf,
}

impl<'a> Store<'a> {
    fn new(root: PathBuf, repo: &'a RepoUrl) -> Self {
        let dir = root.join(&repo.key);
        Self {
            mirror: dir.join("objects.git"),
            packages: dir.join("versions"),
            dir,
            repo,
        }
    }

    fn catalog(&self) -> Result<Catalog, String> {
        fs::create_dir_all(&self.dir).map_err(|_| CACHE_ERROR)?;
        self.repo.resolved_remote(&self.dir)?;
        let output = git(
            &self.dir,
            &[
                "ls-remote",
                "--symref",
                "--",
                &self.repo.remote,
                "HEAD",
                "refs/heads/*",
                "refs/tags/*",
            ],
            self.repo.transport,
            SHORT,
            ACCESS_ERROR,
        )?;
        Ok(parse_catalog(self.repo, &output))
    }

    fn ensure_mirror(&self) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(|_| CACHE_ERROR)?;
        if self.mirror.is_dir() {
            return Ok(());
        }
        let staging = tempfile::Builder::new()
            .prefix("objects-")
            .tempdir_in(&self.dir)
            .map_err(|_| CACHE_ERROR)?;
        git(
            staging.path(),
            &["init", "--bare", "--template="],
            Transport::Local,
            SHORT,
            CACHE_ERROR,
        )?;
        if fs::rename(staging.path(), &self.mirror).is_err() && !self.mirror.is_dir() {
            return Err(CACHE_ERROR.into());
        }
        Ok(())
    }

    fn history(&self, ref_name: &str) -> Result<Vec<Commit>, String> {
        ref_kind(ref_name).ok_or("Недопустимая ветка или тег.")?;
        self.ensure_mirror()?;
        self.repo.resolved_remote(&self.mirror)?;
        let cached_ref = format!("refs/pacmahs/{}", &ref_name["refs/".len()..]);
        let refspec = format!("+{ref_name}:{cached_ref}");
        git(
            &self.mirror,
            &[
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-write-fetch-head",
                "--",
                &self.repo.remote,
                &refspec,
            ],
            self.repo.transport,
            FETCH,
            "Не удалось получить выбранную ветку или тег. Проверь доступ или обнови список.",
        )?;
        let commit_ref = format!("{cached_ref}^{{commit}}");
        let text = git(
            &self.mirror,
            &[
                "log",
                "--no-show-signature",
                "--max-count=10",
                "-z",
                "--format=%H%x00%cI%x00%s",
                &commit_ref,
                "--",
            ],
            Transport::Local,
            SHORT,
            "Не удалось прочитать историю. Выбранная метка должна указывать на коммит.",
        )?;
        let fields: Vec<_> = text
            .strip_suffix('\0')
            .unwrap_or(&text)
            .split('\0')
            .collect();
        if fields.len() % 3 != 0 || !fields.chunks_exact(3).all(|c| sha_valid(c[0])) {
            return Err("Git вернул историю в неизвестном формате.".into());
        }
        Ok(fields
            .chunks_exact(3)
            .map(|fields| Commit {
                sha: fields[0].into(),
                date: fields[1].into(),
                title: fields[2]
                    .chars()
                    .filter(|ch| {
                        !ch.is_control()
                            && !matches!(*ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                    })
                    .take(240)
                    .collect(),
            })
            .collect())
    }

    fn prepare(&self, sha: &str) -> Result<PreparedSource, String> {
        if !sha_valid(sha) {
            return Err(UNKNOWN_SHA.into());
        }
        let path = self.packages.join(sha);
        if path.exists() {
            return self.prepared(sha);
        }
        if !self.mirror.is_dir()
            || git(
                &self.mirror,
                &["cat-file", "-t", sha],
                Transport::Local,
                SHORT,
                UNKNOWN_SHA,
            )?
            .trim()
                != "commit"
        {
            return Err(UNKNOWN_SHA.into());
        }
        let tree = git(
            &self.mirror,
            &["ls-tree", "-r", "-z", sha],
            Transport::Local,
            SHORT,
            UNKNOWN_SHA,
        )?;
        if tree
            .split('\0')
            .any(|record| record.starts_with("160000 ") || record.starts_with("120000 "))
        {
            return Err("Эта версия содержит подмодули или символьные ссылки; подготовка такой версии отключена.".into());
        }
        fs::create_dir_all(&self.packages).map_err(|_| CACHE_ERROR)?;
        let stage = tempfile::Builder::new()
            .prefix("source-")
            .tempdir_in(&self.packages)
            .map_err(|_| CACHE_ERROR)?;
        let mirror = self.mirror.to_str().ok_or(CACHE_ERROR)?;
        git(
            stage.path(),
            &["init", "--template="],
            Transport::Local,
            SHORT,
            CACHE_ERROR,
        )?;
        let lfs_ref = format!("+{sha}:refs/pacmahs/prepared");
        git(
            stage.path(),
            &[
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-write-fetch-head",
                "--",
                mirror,
                &lfs_ref,
            ],
            Transport::Local,
            FETCH,
            UNKNOWN_SHA,
        )?;
        git(
            stage.path(),
            &["checkout", "--detach", sha],
            Transport::Local,
            SHORT,
            CACHE_ERROR,
        )?;
        let has_lfs = tree.split('\0').any(|entry| {
            entry
                .split_once('\t')
                .is_some_and(|(_, p)| p == ".gitattributes" || p.ends_with("/.gitattributes"))
        });
        if has_lfs && contains_lfs_config(stage.path())? {
            self.fetch_lfs(stage.path(), sha)?;
        }
        check_checkout(stage.path(), sha)?;
        if fs::rename(stage.path(), &path).is_err() && !path.is_dir() {
            return Err(CACHE_ERROR.into());
        }
        self.prepared(sha)
    }

    fn prepared(&self, sha: &str) -> Result<PreparedSource, String> {
        if !sha_valid(sha) {
            return Err(UNKNOWN_SHA.into());
        }
        let path = self.packages.join(sha);
        if !path.is_dir() {
            return Err("Сначала подготовь выбранную версию RoboCup Demo.".into());
        }
        if fs::symlink_metadata(&path)
            .map_err(|_| SOURCE_CHANGED)?
            .file_type()
            .is_symlink()
            || fs::symlink_metadata(path.join(".git"))
                .map_err(|_| SOURCE_CHANGED)?
                .file_type()
                .is_symlink()
        {
            return Err(SOURCE_CHANGED.into());
        }
        check_checkout(&path, sha)?;
        Ok(PreparedSource {
            url: self.repo.canonical.clone(),
            sha: sha.into(),
            path,
        })
    }

    fn fetch_lfs(&self, stage: &Path, sha: &str) -> Result<(), String> {
        const LFS_ERROR: &str = "Не удалось проверить или получить файлы Git LFS для этого коммита. Проверь Git LFS и права доступа.";
        git(
            stage,
            &["lfs", "version"],
            Transport::Local,
            SHORT,
            LFS_ERROR,
        )?;
        let remote = self.repo.resolved_remote(stage)?;
        let url = if self.repo.transport == Transport::Local {
            format!("file://{remote}")
        } else if remote.starts_with("https://") {
            format!("{remote}/info/lfs")
        } else {
            remote
        };
        let origin = if self.repo.transport == Transport::Local {
            &url
        } else {
            &self.repo.remote
        };
        git(
            stage,
            &["remote", "add", "origin", origin],
            Transport::Local,
            SHORT,
            LFS_ERROR,
        )?;
        hydrate_lfs(stage, &url, self.repo.transport, sha, LFS_ERROR)?;
        // Pin the allowed endpoint separately from what a repository suggests in .lfsconfig.
        // Never install a checkout hook or run a repository script.
        git(
            stage,
            &[
                "config",
                "--local",
                "filter.lfs.clean",
                "git-lfs clean -- %f",
            ],
            Transport::Local,
            SHORT,
            LFS_ERROR,
        )?;
        Ok(())
    }
}

fn contains_lfs_config(stage: &Path) -> Result<bool, String> {
    let files = git(
        stage,
        &[
            "ls-files",
            "-z",
            "--",
            ".gitattributes",
            ":(glob)**/.gitattributes",
        ],
        Transport::Local,
        SHORT,
        CACHE_ERROR,
    )?;
    for name in files.split('\0').filter(|name| !name.is_empty()) {
        let mut bytes = Vec::new();
        fs::File::open(stage.join(name))
            .map_err(|_| CACHE_ERROR)?
            .take(1024 * 1024)
            .read_to_end(&mut bytes)
            .map_err(|_| CACHE_ERROR)?;
        if bytes
            .split(|c| c.is_ascii_whitespace())
            .any(|field| field == b"filter=lfs")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn hydrate_lfs(
    stage: &Path,
    url: &str,
    transport: Transport,
    sha: &str,
    error: &str,
) -> Result<(), String> {
    let endpoint = format!("lfs.url={url}");
    let flags = [
        "-c",
        &endpoint,
        "-c",
        "lfs.basictransfersonly=true",
        "-c",
        "lfs.fetchinclude=",
        "-c",
        "lfs.fetchexclude=",
        "-c",
        "lfs.skipdownloaderrors=false",
        "-c",
        "filter.lfs.clean=git-lfs clean -- %f",
        "-c",
        "filter.lfs.smudge=git-lfs smudge -- %f",
        "-c",
        "filter.lfs.process=git-lfs filter-process",
        "lfs",
    ];
    git(
        stage,
        &[
            &flags[..],
            &["fetch", "--include=", "--exclude=", "origin", sha],
        ]
        .concat(),
        transport,
        LFS,
        error,
    )?;
    git(
        stage,
        &[&flags[..], &["fsck", "--dry-run", sha]].concat(),
        Transport::Local,
        LFS,
        error,
    )?;
    git(
        stage,
        &[&flags[..], &["checkout"]].concat(),
        Transport::Local,
        LFS,
        error,
    )?;
    let listing = git(
        stage,
        &[&flags[..], &["ls-files", "--json"]].concat(),
        Transport::Local,
        SHORT,
        error,
    )?;
    let files: serde_json::Value = serde_json::from_str(&listing).map_err(|_| error)?;
    if !files
        .get("files")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|files| {
            files
                .iter()
                .all(|file| file.get("checkout").and_then(serde_json::Value::as_bool) == Some(true))
        })
    {
        return Err(error.into());
    }
    Ok(())
}

fn check_checkout(path: &Path, sha: &str) -> Result<(), String> {
    if git(
        path,
        &["rev-parse", "--verify", "HEAD"],
        Transport::Local,
        SHORT,
        SOURCE_CHANGED,
    )?
    .trim()
        != sha
        || !git(
            path,
            &[
                "status",
                "--porcelain=v1",
                "--untracked-files=all",
                "--ignored=matching",
                "-z",
            ],
            Transport::Local,
            SHORT,
            SOURCE_CHANGED,
        )?
        .is_empty()
    {
        return Err(SOURCE_CHANGED.into());
    }
    Ok(())
}

fn command_path(cmd: &mut Command) {
    // Desktop applications do not necessarily inherit Homebrew's PATH from a shell.
    #[cfg(target_os = "macos")]
    {
        let mut paths: Vec<_> = std::env::var_os("PATH")
            .iter()
            .flat_map(std::env::split_paths)
            .collect();
        paths.extend(
            ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
                .into_iter()
                .map(PathBuf::from),
        );
        if let Ok(path) = std::env::join_paths(paths) {
            cmd.env("PATH", path);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = cmd;
}

fn git<S: AsRef<OsStr>>(
    cwd: &Path,
    args: &[S],
    transport: Transport,
    timeout: Duration,
    message: &str,
) -> Result<String, String> {
    let mut command = Command::new("git");
    command_path(&mut command);
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            command.env_remove(name);
        }
    }
    command
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.protectHFS=true",
            "-c",
            "core.protectNTFS=true",
            "-c",
            "submodule.recurse=false",
            "-c",
            "fetch.recurseSubmodules=false",
            "-c",
            "maintenance.auto=false",
            "-c",
            "gc.auto=0",
            "-c",
            "protocol.allow=never",
        ]);
    if transport == Transport::Github {
        command.env("GIT_ALLOW_PROTOCOL", "https:ssh");
        command.env(
            "GIT_SSH_COMMAND",
            "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15",
        );
        command.args([
            "-c",
            "http.followRedirects=false",
            "-c",
            "credential.interactive=false",
        ]);
    } else {
        command
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ALLOW_PROTOCOL", "file")
            .env("GIT_LFS_SKIP_SMUDGE", "1");
    }
    let mut stdout = tempfile::tempfile().map_err(|_| CACHE_ERROR)?;
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout.try_clone().map_err(|_| CACHE_ERROR)?))
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            "Git не найден на компьютере."
        } else {
            message
        }
    })?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err(message.into()),
            Ok(None) if started.elapsed() < timeout => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{message} Истекло время ожидания Git."));
            }
        }
    }
    if stdout.metadata().map_err(|_| message)?.len() > GIT_LIMIT {
        return Err("Git вернул слишком большой ответ.".into());
    }
    stdout.rewind().map_err(|_| message)?;
    let mut bytes = Vec::new();
    stdout
        .take(GIT_LIMIT)
        .read_to_end(&mut bytes)
        .map_err(|_| message)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn repo_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("robocup-demo"))
        .map_err(|_| CACHE_ERROR.into())
}

pub(crate) fn prepared_source_path(
    app: &tauri::AppHandle,
    url: &str,
    sha: &str,
) -> Result<PathBuf, String> {
    let _guard = REPO_OPERATION.lock().map_err(|_| CACHE_ERROR)?;
    let repo = RepoUrl::parse(url)?;
    Ok(Store::new(repo_root(app)?, &repo).prepared(sha)?.path)
}

async fn repo_task<T, F>(app: tauri::AppHandle, url: String, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Store<'_>) -> Result<T, String> + Send + 'static,
{
    let root = repo_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = REPO_OPERATION.lock().map_err(|_| CACHE_ERROR)?;
        let repo = RepoUrl::parse(&url)?;
        work(Store::new(root, &repo))
    })
    .await
    .map_err(|_| CACHE_ERROR)?
}

fn main_window(window: &tauri::WebviewWindow) -> Result<tauri::AppHandle, String> {
    if window.label() != "main" {
        return Err("RoboCup Demo доступен только в главном окне.".into());
    }
    Ok(window.app_handle().clone())
}

#[tauri::command]
pub(crate) async fn demo_repo_catalog(
    window: tauri::WebviewWindow,
    url: String,
) -> Result<Catalog, String> {
    repo_task(main_window(&window)?, url, move |store| store.catalog()).await
}

#[tauri::command]
pub(crate) async fn demo_repo_history(
    window: tauri::WebviewWindow,
    url: String,
    ref_name: String,
) -> Result<Vec<Commit>, String> {
    repo_task(main_window(&window)?, url, move |store| {
        store.history(&ref_name)
    })
    .await
}

#[tauri::command]
pub(crate) async fn demo_repo_prepare(
    window: tauri::WebviewWindow,
    url: String,
    sha: String,
) -> Result<PreparedSource, String> {
    repo_task(main_window(&window)?, url, move |store| store.prepare(&sha)).await
}

#[tauri::command]
pub(crate) async fn demo_repo_open_vscode(
    window: tauri::WebviewWindow,
    url: String,
    sha: String,
) -> Result<(), String> {
    repo_task(main_window(&window)?, url, move |store| {
        open_vscode(&store.prepared(&sha)?.path)
    })
    .await
}

fn open_vscode(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/open");
        command.args(["-b", "com.microsoft.VSCode"]);
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let binary = [
            ("LOCALAPPDATA", "Programs"),
            ("ProgramFiles", ""),
            ("ProgramFiles(x86)", ""),
        ]
        .into_iter()
        .filter_map(|(name, subdir)| {
            std::env::var_os(name).map(|root| {
                PathBuf::from(root)
                    .join(subdir)
                    .join("Microsoft VS Code")
                    .join("Code.exe")
            })
        })
        .find(|path| path.is_file())
        .ok_or("VS Code не найден на компьютере.")?;
        Command::new(binary)
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = Command::new("code");
    let child = command
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "macos")]
    let opened = child.status().is_ok_and(|status| status.success());
    #[cfg(not(target_os = "macos"))]
    let opened = child
        .spawn()
        .map(|mut child| {
            thread::spawn(move || {
                let _ = child.wait();
            });
        })
        .is_ok();
    if opened {
        Ok(())
    } else {
        Err("Не удалось открыть подготовленную копию в VS Code.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_git(path: &Path, args: &[&str]) -> String {
        git(path, args, Transport::Local, SHORT, "test").unwrap()
    }

    fn repository() -> (tempfile::TempDir, PathBuf, String) {
        let temp = tempfile::tempdir().unwrap();
        let remote = temp.path().join("remote");
        fs::create_dir(&remote).unwrap();
        fixture_git(&remote, &["init", "--initial-branch=main", "--template="]);
        fixture_git(&remote, &["config", "user.name", "Fixture"]);
        fixture_git(&remote, &["config", "user.email", "fixture@example.test"]);
        for number in 0..12 {
            fs::write(remote.join("payload"), number.to_string()).unwrap();
            fixture_git(&remote, &["add", "payload"]);
            fixture_git(&remote, &["commit", "-m", &format!("Subject {number}")]);
            if number == 1 {
                fixture_git(&remote, &["tag", "light"]);
            }
            if number == 2 {
                fixture_git(&remote, &["tag", "-am", "version", "annotated"]);
            }
        }
        let head = fixture_git(&remote, &["rev-parse", "HEAD"])
            .trim()
            .to_owned();
        (temp, remote, head)
    }

    fn repo_path(remote: &Path) -> RepoUrl {
        let mut repo = RepoUrl::parse("https://github.com/TestOrg/Demo").unwrap();
        repo.transport = Transport::Local;
        repo.remote = remote.to_str().unwrap().into();
        repo
    }

    #[test]
    fn only_a_github_repository_can_be_selected() {
        let a = RepoUrl::parse("https://github.com/Team/Example.git").unwrap();
        let b = RepoUrl::parse("git@github.com:team/example.git").unwrap();
        assert_eq!(a.canonical, "https://github.com/team/example.git");
        assert_eq!(b.canonical, "ssh://git@github.com/team/example.git");
        assert_eq!(a.key, b.key);
        for bad in [
            "https://token@github.com/team/repo",
            "https://github.com.evil.test/a/b",
            "https://github.com/a/%2e%2e",
            "https://github.com/a/../b",
            "file:///tmp/x",
            "https://github.com/a/b?token=secret",
            "ssh://root@github.com/a/b",
            "-c credential.helper=arbitrary",
            "https://github.com/account/repo#tag",
        ] {
            assert!(RepoUrl::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn local_catalog_peels_tags_limits_history_and_keeps_old_selection() {
        let (temp, remote, main) = repository();
        let repo = repo_path(&remote);
        let store = Store::new(temp.path().join("store"), &repo);
        let catalog = store.catalog().unwrap();
        assert_eq!(catalog.default_ref.as_deref(), Some("refs/heads/main"));
        assert_eq!(catalog.refs.len(), 3);
        assert_eq!(catalog.refs[0].sha, main);
        let annotated = catalog
            .refs
            .iter()
            .find(|r| r.label == "annotated")
            .unwrap();
        let expected = fixture_git(&remote, &["rev-parse", "annotated^{commit}"]);
        assert_eq!(annotated.sha, expected.trim());
        let commits = store.history("refs/heads/main").unwrap();
        assert_eq!(commits.len(), 10);
        assert_eq!(commits[0].sha, main);
        assert_eq!(commits[0].title, "Subject 11");
        assert_eq!(commits[9].title, "Subject 2");
        assert_eq!(
            store.history("refs/tags/annotated").unwrap()[0].sha,
            annotated.sha
        );
        fixture_git(&remote, &["tag", "-f", "annotated", "HEAD"]);
        assert_eq!(store.history("refs/tags/annotated").unwrap()[0].sha, main);
        let prepared = store.prepare(&annotated.sha).unwrap();
        assert_eq!(
            fs::read_to_string(prepared.path.join("payload")).unwrap(),
            "2"
        );
        assert_eq!(store.prepare(&annotated.sha).unwrap().path, prepared.path);
        assert!(
            store
                .history("refs/heads/main:refs/heads/overwrite")
                .is_err()
        );
        assert!(store.prepare("HEAD").is_err());
        fs::write(prepared.path.join("payload"), "user edits").unwrap();
        assert!(store.prepare(&annotated.sha).is_err());
        assert_eq!(
            fs::read_to_string(prepared.path.join("payload")).unwrap(),
            "user edits"
        );
    }

    #[test]
    fn default_branch_without_tags_and_failures_are_distinct() {
        let (temp, remote, _) = repository();
        let repo = repo_path(&remote);
        let store = Store::new(temp.path().join("store"), &repo);
        fixture_git(&remote, &["tag", "-d", "light", "annotated"]);
        assert_eq!(store.catalog().unwrap().refs.len(), 1);
        assert!(store.history("refs/tags/deleted").is_err());
        fs::rename(&remote, temp.path().join("gone")).unwrap();
        let msg = store.catalog().err().unwrap();
        assert!(!msg.contains(&repo.remote));
        assert!(msg.contains("доступ"));
    }

    #[cfg(unix)]
    #[test]
    fn lfs_endpoint_is_pinned_and_failed_refresh_never_publishes_a_tree() {
        let (temp, remote, _) = repository();
        if git(
            &remote,
            &["lfs", "version"],
            Transport::Local,
            SHORT,
            "test",
        )
        .is_err()
        {
            eprintln!("optional local LFS fixture skipped: Git LFS missing");
            return;
        }
        let repo = repo_path(&remote);
        let store = Store::new(temp.path().join("store"), &repo);
        fs::write(
            remote.join(".gitattributes"),
            "*.bin filter=lfs diff=lfs merge=lfs -text\n",
        )
        .unwrap();
        fs::write(
            remote.join(".lfsconfig"),
            "[lfs]\n  url = https://example.invalid/never-use-this-url\n  fetchexclude = *.bin\n",
        )
        .unwrap();
        fs::write(remote.join("payload.bin"), b"verified object fixture").unwrap();
        fixture_git(
            &remote,
            &["-c", "filter.lfs.clean=git-lfs clean -- %f", "add", "."],
        );
        fixture_git(&remote, &["commit", "-m", "LFS object"]);
        let commits = store.history("refs/heads/main").unwrap();
        let package = store.prepare(&commits[0].sha).unwrap();
        assert_eq!(
            fs::read(package.path.join("payload.bin")).unwrap(),
            b"verified object fixture"
        );
        fs::write(remote.join("payload.bin"), b"unavailable LFS object").unwrap();
        fixture_git(
            &remote,
            &["-c", "filter.lfs.clean=git-lfs clean -- %f", "add", "."],
        );
        fixture_git(&remote, &["commit", "-m", "New LFS object"]);
        fs::rename(remote.join(".git/lfs"), temp.path().join("saved-lfs")).unwrap();
        let newer = store.history("refs/heads/main").unwrap();
        assert!(store.prepare(&newer[0].sha).is_err());
        assert!(!store.packages.join(&newer[0].sha).exists());
        assert!(store.prepared(&commits[0].sha).is_ok());
    }

    #[test]
    fn rejects_sources_with_links_before_installing() {
        let (temp, remote, _) = repository();
        let repo = repo_path(&remote);
        let store = Store::new(temp.path().join("store"), &repo);
        fixture_git(
            &remote,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                "160000,0000000000000000000000000000000000000001,side",
            ],
        );
        fixture_git(&remote, &["commit", "-m", "Unpinned component"]);
        let commits = store.history("refs/heads/main").unwrap();
        let error = store.prepare(&commits[0].sha).err().unwrap();
        assert!(error.contains("подмодули"));
        assert!(!store.packages.join(&commits[0].sha).exists());
    }
}
