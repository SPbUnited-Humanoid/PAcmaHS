//! BuildKit's machine-readable stream. Counts are for the current stage, not
//! the whole build: cache hits and apt metadata can change its total.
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
}

impl Progress {
    pub(super) fn initial() -> Self {
        Self::default()
    }

    pub(super) fn launching() -> Self {
        Self {
            stage: Stage::Launching,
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
        before != self.progress
    }

    fn bytes(&mut self, current: u64, total: u64) {
        self.progress.downloaded_bytes = Some(current);
        self.progress.total_bytes = (total > 0 && current <= total).then_some(total);
        self.progress.percent = None;
    }

    fn log(&mut self, line: &str) {
        if matches!(self.stage, Stage::SystemPackages | Stage::BuildPackages) {
            if let Some(percent) = line
                .strip_prefix("dlstatus:")
                .and_then(|line| line.split(':').nth(1))
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|value| (0.0..=100.0).contains(value))
            {
                self.progress.percent = Some(percent);
            } else if line.starts_with("pmstatus:") || line.starts_with("Fetched ") {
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
            self.bytes(current, total);
        }
    }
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
