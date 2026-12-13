//! BuildKit's machine-readable stream. The total download forecast shrinks
//! as cached jobs are skipped and per-stage sizes become known.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read},
    sync::mpsc::{self, Receiver},
    thread,
};

const MAX_RECORD: u64 = 256 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
enum Stage {
    #[default]
    Docker,
    BaseImage,
    SystemPackages,
    BuildPackages,
    Engine,
    Model,
    Weights,
    Compiling,
    Saving,
    Launching,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Progress {
    stage: Stage,
    downloaded_bytes: Option<u64>,
    total_bytes: Option<u64>,
    percent: Option<f64>,
    overall_downloaded_bytes: u64,
    overall_total_bytes: u64,
}

// Cold ARM64 build was about 210 MB of payload: base layers, two APT
// stages, the MuJoCo wheel, the K1 archive and the controller weights.
// Initial forecast only; architecture, mirrors and the cache can differ.
const DOWNLOAD_BUDGETS: [(Stage, u64); 6] = [
    (Stage::BaseImage, 46_000_000),
    (Stage::SystemPackages, 57_000_000),
    (Stage::BuildPackages, 74_000_000),
    (Stage::Engine, 21_000_000),
    (Stage::Model, 11_000_000),
    (Stage::Weights, 2_500_000),
];

impl Progress {
    pub(super) fn initial() -> Self {
        Self {
            overall_total_bytes: DOWNLOAD_BUDGETS.iter().map(|(_, size)| size).sum(),
            ..Self::default()
        }
    }

    pub(super) fn launching(self) -> Self {
        Self {
            stage: Stage::Launching,
            overall_downloaded_bytes: self.overall_downloaded_bytes,
            overall_total_bytes: self.overall_downloaded_bytes,
            ..Self::default()
        }
    }
}

#[derive(Default)]
pub(super) struct Tracker {
    stage: Stage,
    progress: Progress,
    vertices: HashMap<String, Stage>,
    layers: HashMap<String, (u64, u64)>,
    pending: HashMap<(String, u64), Vec<u8>>,
    completed_bytes: u64,
    stage_completed_bytes: u64,
    transfer_current: u64,
    transfer_total: Option<u64>,
    apt_planned_bytes: Option<u64>,
}

fn stage(name: &str) -> Option<Stage> {
    if name.contains(" FROM ") {
        Some(Stage::BaseImage)
    } else if name.contains(" RUN apt-get ") && name.starts_with("[base ") {
        Some(Stage::SystemPackages)
    } else if name.contains(" RUN apt-get ") && name.starts_with("[build ") {
        Some(Stage::BuildPackages)
    } else if name.contains(" RUN pip install ") {
        Some(Stage::Engine)
    } else if name.contains(" RUN python sources.py") {
        Some(Stage::Model)
    } else if name.contains(" RUN python walk_weights.py") {
        Some(Stage::Weights)
    } else if name.contains(" RUN g++ ") {
        Some(Stage::Compiling)
    } else if name.starts_with("exporting to ") {
        Some(Stage::Saving)
    } else {
        None
    }
}

impl Tracker {
    pub(super) fn current(&self) -> Option<Progress> {
        Some(self.progress)
    }

    pub(super) fn ingest(&mut self, line: &[u8]) -> bool {
        let before = self.progress;
        let Ok(record) = serde_json::from_slice::<Value>(line) else {
            return false;
        };
        if let Some(vertices) = record["vertexes"].as_array() {
            for vertex in vertices {
                let (Some(id), Some(stage)) = (
                    vertex["digest"].as_str(),
                    vertex["name"].as_str().and_then(stage),
                ) else {
                    continue;
                };
                self.vertices.insert(id.into(), stage);
                if vertex["started"].is_string()
                    && vertex["completed"].is_null()
                    && stage > self.stage
                {
                    self.completed_bytes = self.stage_bytes();
                    self.stage_completed_bytes = 0;
                    self.transfer_current = 0;
                    self.transfer_total = None;
                    self.apt_planned_bytes = None;
                    self.stage = stage;
                    self.progress = Progress {
                        stage,
                        ..Progress::default()
                    };
                }
            }
        }
        if self.stage == Stage::BaseImage
            && let Some(statuses) = record["statuses"].as_array()
        {
            for status in statuses {
                if status["name"] != "downloading"
                    || !status["vertex"]
                        .as_str()
                        .is_some_and(|id| self.vertices.get(id) == Some(&Stage::BaseImage))
                {
                    continue;
                }
                if let (Some(id), Some(current), Some(total)) = (
                    status["id"].as_str(),
                    status["current"].as_u64(),
                    status["total"].as_u64(),
                ) && total > 0
                    && current <= total
                {
                    self.layers.insert(id.into(), (current, total));
                }
            }
            if !self.layers.is_empty() {
                let (current, total) = self.layers.values().fold((0u64, 0u64), |(c, t), (a, b)| {
                    (c.saturating_add(*a), t.saturating_add(*b))
                });
                self.transfer_current = current;
                self.transfer_total = Some(total);
                self.bytes(current, total);
            }
        }
        if let Some(logs) = record["logs"].as_array() {
            for log in logs {
                let (Some(id), Some(data)) = (log["vertex"].as_str(), log["data"].as_str()) else {
                    continue;
                };
                if self.vertices.get(id) != Some(&self.stage) {
                    continue;
                }
                let Ok(bytes) = STANDARD.decode(data) else {
                    continue;
                };
                let key = (id.to_owned(), log["stream"].as_u64().unwrap_or(0));
                let mut pending = self.pending.remove(&key).unwrap_or_default();
                for part in bytes.split_inclusive(|byte| matches!(byte, b'\r' | b'\n')) {
                    pending.extend_from_slice(part);
                    if part.ends_with(b"\n") || part.ends_with(b"\r") {
                        if let Ok(line) = std::str::from_utf8(&pending) {
                            self.log(line.trim());
                        }
                        pending.clear();
                    } else if pending.len() > MAX_RECORD as usize {
                        pending.clear();
                    }
                }
                if !pending.is_empty() {
                    self.pending.insert(key, pending);
                }
            }
        }
        self.update_totals();
        before != self.progress
    }

    fn stage_bytes(&self) -> u64 {
        self.completed_bytes
            .saturating_add(self.stage_completed_bytes)
            .saturating_add(self.transfer_current)
    }

    fn update_totals(&mut self) {
        let downloaded = self.stage_bytes();
        let remaining: u64 = DOWNLOAD_BUDGETS
            .iter()
            .filter(|(stage, _)| *stage > self.stage)
            .map(|(_, bytes)| bytes)
            .sum();
        let budget = DOWNLOAD_BUDGETS
            .iter()
            .find_map(|(stage, bytes)| (*stage == self.stage).then_some(*bytes))
            .unwrap_or(0);
        // A stage may have several downloads (e.g. apt metadata and debs).
        // Keep its budget until completed; the observed size can exceed it.
        let current_stage_total = budget.max(
            self.stage_completed_bytes.saturating_add(
                self.transfer_total
                    .unwrap_or(self.transfer_current)
                    .max(self.transfer_current),
            ),
        );
        self.progress.overall_downloaded_bytes = downloaded;
        self.progress.overall_total_bytes = self
            .completed_bytes
            .saturating_add(current_stage_total)
            .saturating_add(remaining)
            .max(downloaded);
    }

    fn bytes(&mut self, current: u64, total: u64) {
        self.progress.downloaded_bytes = Some(current);
        self.progress.total_bytes = (total > 0 && current <= total).then_some(total);
        self.progress.percent = None;
    }

    fn log(&mut self, line: &str) {
        if matches!(self.stage, Stage::SystemPackages | Stage::BuildPackages) {
            if let Some(size) = line.strip_prefix("Need to get ").and_then(apt_size) {
                self.apt_planned_bytes = Some(size);
                self.transfer_total = Some(size);
            } else if let Some(size) = line.strip_prefix("Fetched ").and_then(apt_size) {
                // Apt rounds sizes. Use its confirmed payload instead of
                // counting retries, package notices or previously cached debs.
                self.stage_completed_bytes = self.stage_completed_bytes.saturating_add(size);
                self.transfer_current = 0;
                self.transfer_total = None;
                self.apt_planned_bytes = None;
                self.progress.percent = None;
            } else if let Some(percent) = line
                .strip_prefix("dlstatus:")
                .and_then(|line| line.split(':').nth(1))
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|value| (0.0..=100.0).contains(value))
            {
                self.progress.percent = Some(percent);
                if let Some(total) = self.apt_planned_bytes {
                    let bytes = (total as f64 * percent / 100.0).round() as u64;
                    self.transfer_current = self.transfer_current.max(bytes);
                }
            } else if line.starts_with("pmstatus:") {
                self.progress.percent = None;
            }
            return;
        }
        let mut words = line.split_whitespace();
        let counts = match (self.stage, words.next()) {
            (Stage::Engine, Some("Progress")) => {
                let current = words.next();
                if words.next() != Some("of") {
                    return;
                }
                current.zip(words.next())
            }
            (Stage::Model | Stage::Weights, Some("PACMAHS_DOWNLOAD")) => {
                words.next().zip(words.next())
            }
            _ => None,
        };
        if let Some((current, total)) = counts
            && let (Ok(current), Ok(total)) = (current.parse(), total.parse())
        {
            // The Python reporter starts each HTTP response with a zero
            // count. A new asset must not erase the bytes of its predecessor.
            if current == 0 && matches!(self.stage, Stage::Model | Stage::Weights) {
                self.stage_completed_bytes = self
                    .stage_completed_bytes
                    .saturating_add(self.transfer_current);
            }
            self.transfer_current = current;
            self.transfer_total = (total > 0).then_some(total);
            self.bytes(current, total);
        }
    }
}

fn apt_size(text: &str) -> Option<u64> {
    let mut parts = text.split_whitespace();
    let number: f64 = parts.next()?.split('/').next()?.parse().ok()?;
    let scale = match parts.next()? {
        "B" => 1.0,
        "kB" => 1_000.0,
        "MB" => 1_000_000.0,
        "GB" => 1_000_000_000.0,
        _ => return None,
    };
    (number.is_finite() && number >= 0.0).then_some((number * scale).round() as u64)
}

pub(super) fn read(stderr: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (writer, reader) = mpsc::sync_channel(64);
    thread::spawn(move || {
        let mut stderr = BufReader::new(stderr);
        loop {
            let mut record = Vec::new();
            match (&mut stderr)
                .take(MAX_RECORD)
                .read_until(b'\n', &mut record)
            {
                Ok(0) | Err(_) => break,
                Ok(_) if !record.ends_with(b"\n") => {
                    // Drain oversized records without keeping their contents.
                    if stderr.skip_until(b'\n').is_err() {
                        break;
                    }
                }
                Ok(_) => {
                    if writer.send(record).is_err() {
                        break;
                    }
                }
            }
        }
    });
    reader
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn start(tracker: &mut Tracker, name: &str, id: &str) {
        tracker.ingest(
            json!({"vertexes":[{"digest":id,"name":name,"started":"t"}]})
                .to_string()
                .as_bytes(),
        );
    }

    fn log(tracker: &mut Tracker, id: &str, text: &str) {
        tracker.ingest(
            json!({"logs":[{"vertex":id,"data":STANDARD.encode(text)}]})
                .to_string()
                .as_bytes(),
        );
    }

    #[test]
    fn shows_actual_layers_then_apt_and_discards_old_counters() {
        let mut tracker = Tracker::default();
        start(
            &mut tracker,
            "[base 1/3] FROM docker.io/library/python",
            "base",
        );
        tracker.ingest(br#"{"statuses":[{"id":"layer_a","vertex":"base","name":"downloading","current":100,"total":200},{"id":"layer_b","vertex":"base","name":"downloading","current":50,"total":200},{"id":"layer_a","vertex":"base","name":"downloading","current":120,"total":200},{"id":"something","vertex":"base","name":"extracting","current":1000,"total":1000}]}"#);
        assert_eq!(tracker.progress.downloaded_bytes, Some(170));
        assert_eq!(tracker.progress.total_bytes, Some(400));
        start(&mut tracker, "[base 3/3] RUN apt-get update", "apt");
        log(&mut tracker, "apt", "dlstatus:1:42.5:Retrieving\n");
        assert_eq!(tracker.progress.percent, Some(42.5));
        assert_eq!(tracker.progress.downloaded_bytes, None);
        log(&mut tracker, "apt", "pmstatus:abc:1.0:Unpacking\n");
        assert_eq!(tracker.progress.percent, None);
        start(&mut tracker, "[build 9/9] RUN g++ -o k1", "compile");
        log(&mut tracker, "apt", "dlstatus:1:99:Retrieving\n");
        assert_eq!(tracker.progress.stage, Stage::Compiling);
        assert_eq!(tracker.progress.percent, None);
    }

    #[test]
    fn sums_downloads_across_stages_and_omits_skipped_layers_from_forecast() {
        let mut tracker = Tracker::default();
        assert_eq!(Progress::initial().overall_total_bytes, 211_500_000);
        // Existing base layers: no download statuses and no extra network bytes.
        start(&mut tracker, "[base 3/3] RUN apt-get update", "apt");
        assert_eq!(tracker.progress.overall_total_bytes, 165_500_000);
        log(&mut tracker, "apt", "Fetched 3000 kB in 2s\n");
        log(&mut tracker, "apt", "Need to get 12/24 MB of archives.\n");
        log(&mut tracker, "apt", "dlstatus:1:50:Retrieving\n");
        assert_eq!(tracker.progress.overall_downloaded_bytes, 9_000_000);
        log(&mut tracker, "apt", "Fetched 12 MB in 5s\n");
        start(
            &mut tracker,
            "[build 3/9] RUN pip install --progress-bar raw",
            "pip",
        );
        // The build-dependencies step was also cached.
        assert_eq!(tracker.progress.overall_downloaded_bytes, 15_000_000);
        assert!(tracker.progress.overall_total_bytes < 55_000_000);
        log(&mut tracker, "pip", "Progress 5000000 of 5000000\n");
        start(&mut tracker, "[build 5/9] RUN python sources.py", "model");
        log(&mut tracker, "model", "PACMAHS_DOWNLOAD 8000000 0\n");
        log(&mut tracker, "model", "PACMAHS_DOWNLOAD 0 1000000\n");
        log(&mut tracker, "model", "PACMAHS_DOWNLOAD 500000 1000000\n");
        assert_eq!(tracker.progress.overall_downloaded_bytes, 28_500_000);
        log(&mut tracker, "model", "PACMAHS_DOWNLOAD 1000000 1000000\n");
        start(&mut tracker, "[build 9/9] RUN g++ -o k1", "compile");
        assert_eq!(tracker.progress.overall_downloaded_bytes, 29_000_000);
        assert_eq!(tracker.progress.overall_total_bytes, 29_000_000);
        let launching = tracker.progress.launching();
        assert_eq!(
            launching.overall_total_bytes,
            launching.overall_downloaded_bytes
        );
    }

    #[test]
    fn decodes_fragmented_python_log_and_handles_missing_length() {
        let mut tracker = Tracker::default();
        start(
            &mut tracker,
            "[build 3/9] RUN pip install --progress-bar raw",
            "pip",
        );
        log(&mut tracker, "pip", "Progress 500 of 800\n");
        assert_eq!(tracker.progress.total_bytes, Some(800));
        start(&mut tracker, "[build 5/9] RUN python sources.py", "model");
        log(&mut tracker, "model", "PACMAHS_DOWN");
        log(&mut tracker, "model", "LOAD 1000 0\n");
        assert_eq!(tracker.progress.downloaded_bytes, Some(1000));
        assert_eq!(tracker.progress.total_bytes, None);
    }
}
