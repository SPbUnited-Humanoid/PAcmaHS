//! Versioned, data-only deployments. Installing a version never starts a process.
//! The caller resolves the current robot/slot before using this internal API.
#![allow(dead_code)]

pub mod remote;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_FILES: usize = 8192;
const MAX_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_TARGETS: usize = 32;
const MAX_GENERATION: u64 = (1 << 53) - 1;
const BAD_ARTIFACT: &str = "Состав сборки RoboCup Demo не подтверждён.";
const STALE: &str = "Установленная версия изменилась. Обнови состояние цели.";
const IO: &str = "Не удалось записать или прочитать версию RoboCup Demo.";
const NO_PREVIOUS: &str = "Предыдущей проверенной версии RoboCup Demo нет.";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Target {
    Simulator {
        match_epoch: u64,
        player: String,
        generation: u64,
    },
    Physical {
        profile_id: String,
        // Resolved from a verified profile, never supplied by a frontend or repository.
        robot_serial: String,
    },
}

impl Target {
    fn validate(&self) -> Result<()> {
        fn token(s: &str) -> bool {
            (1..=128).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        }

        let valid = match self {
            Self::Simulator {
                match_epoch,
                player,
                generation,
            } => {
                *match_epoch <= MAX_GENERATION
                    && (1..=MAX_GENERATION).contains(generation)
                    && token(player)
            }
            Self::Physical {
                profile_id,
                robot_serial,
            } => token(profile_id) && token(robot_serial),
        };
        valid
            .then_some(())
            .ok_or("Недействительная цель RoboCup Demo.")
    }

    fn platform(&self) -> Platform {
        match self {
            Self::Simulator { .. } => Platform::Sim,
            Self::Physical { .. } => Platform::K1,
        }
    }

    fn local_key(&self) -> Result<String> {
        self.validate()?;
        match self {
            Self::Simulator { .. } => {
                let key = serde_json::to_vec(self).map_err(|_| IO)?;
                Ok(hex_digest(&Sha256::digest(key)))
            }
            Self::Physical { .. } => Err("Для физического K1 нужен подтверждённый SSH-сеанс."),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Sim,
    K1,
}

impl Platform {
    fn as_bytes(self) -> &'static [u8] {
        match self {
            Self::Sim => b"sim",
            Self::K1 => b"k1",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Version {
    pub artifact_id: String,
    pub commit: String,
    pub platform: Platform,
    pub build_fingerprint: String,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Versions {
    pub current: Option<Version>,
    pub previous: Option<Version>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    path: String,
    size: u64,
    sha256: String,
    executable: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: Version,
    files: Vec<Entry>,
}

// Private fields keep an arbitrary path or claimed digest out of IPC.
pub struct Artifact {
    root: PathBuf,
    manifest: Manifest,
}

impl Artifact {
    /// Scan a build output directory controlled by the app. A raw checkout is not
    /// a build output; do not pass it here. Platform/ABI comes from the build.
    pub fn scan(
        root: PathBuf,
        commit: String,
        platform: Platform,
        build_fingerprint: String,
    ) -> Result<Self> {
        if !is_hex(&commit, 40) || !is_hex(&build_fingerprint, 64) {
            return Err(BAD_ARTIFACT);
        }
        let mut files = Vec::new();
        let mut bytes = 0u64;
        scan_tree(&root, &root, 0, &mut files, &mut bytes)?;
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let mut manifest = Manifest {
            version: Version {
                artifact_id: "".into(),
                commit,
                platform,
                build_fingerprint,
            },
            files,
        };
        manifest.version.artifact_id = manifest.calculate_id()?;
        Ok(Self { root, manifest })
    }

    pub fn id(&self) -> &str {
        &self.manifest.version.artifact_id
    }

    pub fn version(&self) -> Version {
        self.manifest.version.clone()
    }
}

pub struct LocalRequest {
    pub target: Target,
    pub expected_current: Option<String>,
}

#[derive(Serialize)]
pub struct Outcome {
    pub target: Target,
    pub result: Result<Versions>,
}

pub struct DemoDeploy {
    root: PathBuf,
    busy: Mutex<HashSet<Target>>,
}

impl DemoDeploy {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            busy: Mutex::new(HashSet::new()),
        }
    }

    fn lock(&self, target: &Target) -> Result<TargetLock<'_>> {
        target.validate()?;
        let mut busy = self.busy.lock().map_err(|_| IO)?;
        if !busy.insert(target.clone()) {
            return Err("Для этой цели уже готовится другая версия RoboCup Demo.");
        }
        Ok(TargetLock {
            deploy: self,
            target: target.clone(),
        })
    }

    fn store(&self, target: &Target) -> Result<PathBuf> {
        Ok(self.root.join(target.local_key()?))
    }

    pub fn status_local(&self, target: &Target) -> Result<Versions> {
        let store = self.store(target)?;
        if !checked_dir_if_exists(&self.root)? || !checked_dir_if_exists(&store)? {
            return Ok(Versions::default());
        }
        read_state(&store)
    }

    pub fn install_local(
        &self,
        target: &Target,
        expected: Option<&str>,
        artifact: &Artifact,
    ) -> Result<Versions> {
        let _lock = self.lock(target)?;
        let store = self.store(target)?;
        checked_dir(&self.root)?;
        checked_dir(&store)?;
        let _file = lock_directory(&store)?;
        let mut state = self.status_local(target)?;
        check_current(&state, expected)?;
        if target.platform() != artifact.manifest.version.platform {
            return Err(BAD_ARTIFACT);
        }

        let versions = store.join("versions");
        checked_dir(&versions)?;
        let destination = versions.join(artifact.id());
        if checked_dir_if_exists(&destination)? {
            verify_version(&destination, &artifact.manifest.version)?;
        } else {
            let stage = tempfile::Builder::new()
                .prefix("staging-")
                .tempdir_in(&store)
                .map_err(|_| IO)?;
            let payload = stage.path().join("payload");
            fs::create_dir(&payload).map_err(|_| IO)?;
            for item in &artifact.manifest.files {
                let src = checked_payload_file(&artifact.root, &item.path)?;
                let dst = payload.join(&item.path);
                fs::create_dir_all(dst.parent().ok_or(IO)?).map_err(|_| IO)?;
                let mut out = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&dst)
                    .map_err(|_| IO)?;
                transfer_verified(&src, item, &mut out)?;
                set_executable(&dst, item.executable)?;
                out.sync_all().map_err(|_| IO)?;
            }
            let metadata = serde_json::to_vec(&artifact.manifest).map_err(|_| IO)?;
            let mut out = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(stage.path().join("manifest.json"))
                .map_err(|_| IO)?;
            out.write_all(&metadata).map_err(|_| IO)?;
            out.sync_all().map_err(|_| IO)?;
            drop(out);
            sync_tree_dirs(stage.path())?;
            fs::rename(stage.path(), &destination).map_err(|_| IO)?;
            sync_directory(&versions)?;
        }
        let version = artifact.version();
        if state.current.as_ref() != Some(&version) {
            state.previous = state.current.replace(version);
            write_state(&store, &state)?;
        }
        Ok(state)
    }

    pub fn rollback_local(&self, target: &Target, expected: &str) -> Result<Versions> {
        let _lock = self.lock(target)?;
        let store = self.store(target)?;
        if !checked_dir_if_exists(&self.root)? || !checked_dir_if_exists(&store)? {
            return Err(NO_PREVIOUS);
        }
        let _file = lock_directory(&store)?;
        let mut state = self.status_local(target)?;
        check_current(&state, Some(expected))?;
        let previous = state.previous.as_ref().ok_or(NO_PREVIOUS)?;
        self.version_path_local(target, &previous.artifact_id)?;
        std::mem::swap(&mut state.current, &mut state.previous);
        write_state(&self.store(target)?, &state)?;
        Ok(state)
    }

    /// Hold on to this explicit immutable path from start until stop. Kept on
    /// disk when the installed pointer changes for a subsequent run.
    pub fn version_path_local(&self, target: &Target, artifact_id: &str) -> Result<PathBuf> {
        if !is_hex(artifact_id, 64) {
            return Err(BAD_ARTIFACT);
        }
        let store = self.store(target)?;
        let versions = store.join("versions");
        for dir in [&self.root, &store, &versions] {
            if !checked_dir_if_exists(dir)? {
                return Err(BAD_ARTIFACT);
            }
        }
        let dir = versions.join(artifact_id);
        let manifest = read_manifest(&dir)?;
        if manifest.version.artifact_id != artifact_id
            || manifest.version.platform != target.platform()
        {
            return Err(BAD_ARTIFACT);
        }
        verify_version(&dir, &manifest.version)?;
        Ok(dir.join("payload"))
    }

    /// Sequential is intentionally bounded; a slow transfer cannot create an
    /// unbounded worker fanout. All results, including mixed success, are kept.
    pub fn install_local_batch(
        &self,
        artifact: &Artifact,
        requests: Vec<LocalRequest>,
    ) -> Result<Vec<Outcome>> {
        validate_targets(requests.iter().map(|r| &r.target))?;
        Ok(requests
            .into_iter()
            .map(|r| {
                let result = self.install_local(&r.target, r.expected_current.as_deref(), artifact);
                Outcome {
                    target: r.target,
                    result,
                }
            })
            .collect())
    }
}

fn validate_targets<'a>(targets: impl Iterator<Item = &'a Target>) -> Result<()> {
    let mut seen = HashSet::new();
    for target in targets {
        target.validate()?;
        if seen.len() == MAX_TARGETS || !seen.insert(target) {
            return Err("Передай явный неповторяющийся список целей RoboCup Demo.");
        }
    }
    if seen.is_empty() {
        return Err("Не выбрана цель RoboCup Demo.");
    }
    Ok(())
}

struct TargetLock<'a> {
    deploy: &'a DemoDeploy,
    target: Target,
}
impl Drop for TargetLock<'_> {
    fn drop(&mut self) {
        if let Ok(mut busy) = self.deploy.busy.lock() {
            busy.remove(&self.target);
        }
    }
}

fn check_current(state: &Versions, expected: Option<&str>) -> Result<()> {
    if state.current.as_ref().map(|v| v.artifact_id.as_str()) != expected {
        return Err(STALE);
    }
    Ok(())
}

fn hex_digest(digest: &[u8]) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 15)]));
    }
    out
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn portable_path(path: &str) -> bool {
    (1..=512).contains(&path.len())
        && path.split('/').all(|segment| {
            if !(1..=100).contains(&segment.len())
                || segment == "."
                || segment == ".."
                || segment.ends_with('.')
                || !segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
            {
                return false;
            }
            let base = segment.split('.').next().unwrap_or("").to_ascii_uppercase();
            !(matches!(
                segment.to_ascii_lowercase().as_str(),
                ".git" | ".ssh" | ".env"
            ) || matches!(base.as_str(), "CON" | "NUL" | "PRN" | "AUX")
                || ((base.starts_with("COM") || base.starts_with("LPT"))
                    && base.len() == 4
                    && base.as_bytes()[3].is_ascii_digit()))
        })
}

impl Manifest {
    fn calculate_id(&self) -> Result<String> {
        let v = &self.version;
        if !is_hex(&v.commit, 40)
            || !is_hex(&v.build_fingerprint, 64)
            || self.files.is_empty()
            || self.files.len() > MAX_FILES
        {
            return Err(BAD_ARTIFACT);
        }
        let mut hash = Sha256::new();
        for part in [
            b"PAcmaHS RoboCup artifact v1".as_slice(),
            v.commit.as_bytes(),
            v.platform.as_bytes(),
            v.build_fingerprint.as_bytes(),
        ] {
            hash.update(part);
            hash.update([0]);
        }
        let mut previous = "";
        let mut portable = BTreeSet::new();
        let mut directory_names = HashMap::new();
        let mut total = 0u64;
        for item in &self.files {
            if item.path.as_str() <= previous
                || !portable_path(&item.path)
                || !is_hex(&item.sha256, 64)
                || !portable.insert(item.path.to_ascii_lowercase())
            {
                return Err(BAD_ARTIFACT);
            }
            total = total
                .checked_add(item.size)
                .filter(|n| *n <= MAX_BYTES)
                .ok_or(BAD_ARTIFACT)?;
            for (i, _) in item.path.match_indices('/') {
                let name = &item.path[..i];
                if directory_names
                    .insert(name.to_ascii_lowercase(), name)
                    .is_some_and(|earlier| earlier != name)
                {
                    return Err(BAD_ARTIFACT);
                }
            }
            previous = &item.path;
            hash.update(item.path.as_bytes());
            hash.update([0]);
            hash.update(item.size.to_be_bytes());
            hash.update(item.sha256.as_bytes());
            hash.update([u8::from(item.executable)]);
        }
        if portable.iter().any(|path| {
            path.match_indices('/')
                .any(|(i, _)| portable.contains(&path[..i]))
        }) {
            return Err(BAD_ARTIFACT);
        }
        Ok(hex_digest(&hash.finalize()))
    }
}

fn scan_tree(
    root: &Path,
    dir: &Path,
    depth: usize,
    files: &mut Vec<Entry>,
    bytes: &mut u64,
) -> Result<()> {
    if depth > 24 || !checked_dir_if_exists(dir)? {
        return Err(BAD_ARTIFACT);
    }
    for entry in fs::read_dir(dir).map_err(|_| IO)? {
        let entry = entry.map_err(|_| IO)?;
        let path = entry.path();
        let ty = entry.file_type().map_err(|_| IO)?;
        if ty.is_dir() {
            scan_tree(root, &path, depth + 1, files, bytes)?;
            continue;
        }
        if !ty.is_file() || files.len() == MAX_FILES {
            return Err(BAD_ARTIFACT);
        }
        let relative = path.strip_prefix(root).map_err(|_| BAD_ARTIFACT)?;
        let path_name = relative
            .components()
            .map(|c| c.as_os_str().to_str().ok_or(BAD_ARTIFACT))
            .collect::<Result<Vec<_>>>()?
            .join("/");
        if !portable_path(&path_name) {
            return Err(BAD_ARTIFACT);
        }
        let metadata = entry.metadata().map_err(|_| IO)?;
        *bytes = bytes
            .checked_add(metadata.len())
            .filter(|n| *n <= MAX_BYTES)
            .ok_or(BAD_ARTIFACT)?;
        let mut file = BufReader::new(File::open(&path).map_err(|_| IO)?);
        if file
            .by_ref()
            .take(64)
            .bytes()
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|_| IO)?
            .starts_with(b"version https://git-lfs.github.com/spec/v1")
        {
            return Err("Сборка содержит указатель Git LFS вместо файла.");
        }
        let mut item = Entry {
            path: path_name,
            size: metadata.len(),
            sha256: String::new(),
            executable: executable(&metadata),
        };
        let sha = hash_transfer(&path, item.size, &mut std::io::sink())?;
        item.sha256 = sha;
        files.push(item);
    }
    Ok(())
}

fn hash_transfer(src: &Path, size: u64, out: &mut impl Write) -> Result<String> {
    let mut file = BufReader::new(File::open(src).map_err(|_| IO)?);
    let mut hash = Sha256::new();
    let mut written = 0u64;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| IO)?;
        if n == 0 {
            break;
        }
        written += n as u64;
        if written > size {
            return Err(BAD_ARTIFACT);
        }
        hash.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(|_| IO)?;
    }
    if written != size {
        return Err(BAD_ARTIFACT);
    }
    Ok(hex_digest(&hash.finalize()))
}

fn transfer_verified(src: &Path, entry: &Entry, out: &mut impl Write) -> Result<()> {
    (hash_transfer(src, entry.size, out)? == entry.sha256)
        .then_some(())
        .ok_or(BAD_ARTIFACT)
}

fn checked_payload_file(root: &Path, key: &str) -> Result<PathBuf> {
    if !portable_path(key) || !checked_dir_if_exists(root)? {
        return Err(BAD_ARTIFACT);
    }
    let mut path = root.to_path_buf();
    let mut parts = key.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let metadata = fs::symlink_metadata(&path).map_err(|_| BAD_ARTIFACT)?;
        if (parts.peek().is_some() && !metadata.is_dir())
            || (parts.peek().is_none() && !metadata.is_file())
        {
            return Err(BAD_ARTIFACT);
        }
    }
    Ok(path)
}

#[cfg(unix)]
fn executable(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}
#[cfg(not(unix))]
fn executable(_: &fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn set_executable(path: &Path, on: bool) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(
        path,
        fs::Permissions::from_mode(if on { 0o755 } else { 0o644 }),
    )
    .map_err(|_| IO)
}
#[cfg(not(unix))]
fn set_executable(_: &Path, _: bool) -> Result<()> {
    Ok(())
}

fn checked_dir_if_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => Ok(true),
        Ok(_) => Err(IO),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(IO),
    }
}
fn checked_dir(path: &Path) -> Result<()> {
    if !checked_dir_if_exists(path)? {
        match fs::create_dir(path) {
            Ok(()) => {}
            Err(e)
                if e.kind() == std::io::ErrorKind::AlreadyExists
                    && checked_dir_if_exists(path)? => {}
            Err(_) => return Err(IO),
        }
    }
    Ok(())
}

fn lock_directory(store: &Path) -> Result<File> {
    let path = store.join("lock");
    let file = match OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(&path).map_err(|_| IO)?.is_file() {
                return Err(IO);
            }
            OpenOptions::new()
                .read(true)
                .write(true)
                .open(&path)
                .map_err(|_| IO)?
        }
        Err(_) => return Err(IO),
    };
    file.try_lock()
        .map_err(|_| "Эта цель RoboCup Demo занята другой установкой.")?;
    Ok(file)
}

fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)
        .and_then(|d| d.sync_all())
        .map_err(|_| IO)?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn sync_tree_dirs(path: &Path) -> Result<()> {
    for entry in fs::read_dir(path).map_err(|_| IO)? {
        let entry = entry.map_err(|_| IO)?;
        if entry.file_type().map_err(|_| IO)?.is_dir() {
            sync_tree_dirs(&entry.path())?;
        }
    }
    sync_directory(path)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path, limit: u64) -> Result<T> {
    let meta = fs::symlink_metadata(path).map_err(|_| IO)?;
    if !meta.is_file() || meta.len() > limit {
        return Err(IO);
    }
    let file = File::open(path).map_err(|_| IO)?;
    serde_json::from_reader(file.take(limit + 1)).map_err(|_| IO)
}
fn read_state(store: &Path) -> Result<Versions> {
    let path = store.join("active.json");
    match fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Versions::default()),
        _ => {
            let state: Versions = read_json(&path, 2048)?;
            if [&state.current, &state.previous]
                .into_iter()
                .flatten()
                .any(|v| {
                    v.platform != Platform::Sim
                        || !is_hex(&v.artifact_id, 64)
                        || !is_hex(&v.commit, 40)
                        || !is_hex(&v.build_fingerprint, 64)
                })
                || (state.previous.is_some() && state.current == state.previous)
            {
                return Err(IO);
            }
            Ok(state)
        }
    }
}
fn write_state(store: &Path, state: &Versions) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(store).map_err(|_| IO)?;
    serde_json::to_writer(&mut file, state).map_err(|_| IO)?;
    file.as_file().sync_all().map_err(|_| IO)?;
    file.persist(store.join("active.json")).map_err(|_| IO)?;
    sync_directory(store)
}
fn read_manifest(dir: &Path) -> Result<Manifest> {
    if !checked_dir_if_exists(dir)? {
        return Err(BAD_ARTIFACT);
    }
    let manifest: Manifest = read_json(&dir.join("manifest.json"), 8 * 1024 * 1024)?;
    if manifest.calculate_id()? != manifest.version.artifact_id {
        return Err(BAD_ARTIFACT);
    }
    Ok(manifest)
}
fn verify_version(dir: &Path, expected: &Version) -> Result<()> {
    let manifest = read_manifest(dir)?;
    if &manifest.version != expected {
        return Err(BAD_ARTIFACT);
    }
    // Scan the full tree, not only listed files. Extra files can influence a
    // loader at runtime (for example via Python module resolution).
    let payload = Artifact::scan(
        dir.join("payload"),
        expected.commit.clone(),
        expected.platform,
        expected.build_fingerprint.clone(),
    )?;
    if &payload.manifest.version != expected {
        return Err(BAD_ARTIFACT);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
