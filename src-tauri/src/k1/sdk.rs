use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use super::bindings::Participant;
use super::dto::{Reason, SdkTarget, SimulatorPlayer};
use super::telemetry::{Telemetry, parse_frame, read_frame};

const READER_ENV: &str = "PACMAHS_K1_SDK_READER";

#[derive(Default)]
pub(super) struct ReaderState {
    pub telemetry: Telemetry,
    pub simulator_player: Option<(SimulatorPlayer, Instant)>,
    pub stopped: Option<Reason>,
}

pub(super) struct SdkReader {
    child: Child,
    worker: Option<JoinHandle<()>>,
    state: Arc<Mutex<ReaderState>>,
}

impl SdkReader {
    pub fn start(target: SdkTarget) -> Result<Self, Reason> {
        if !cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            return Err(Reason::UnsupportedHost);
        }

        let exe = std::env::var_os(READER_ENV)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or(Reason::SdkReaderNotConfigured)?;

        let mut command = Command::new(exe);
        command
            .arg(target.host_ipv4.to_string())
            .arg(target.domain_id.to_string());
        Self::spawn(&mut command).map_err(|_| Reason::SdkReaderStartFailed)
    }

    pub(super) fn start_pinned(
        exe: &Path,
        target: SdkTarget,
        low: &Participant,
        battery: Option<&Participant>,
    ) -> Result<Self, Reason> {
        if !exe.is_absolute() || !exe.is_file() {
            return Err(Reason::SdkReaderNotConfigured);
        }
        let mut command = Command::new(exe);
        command
            .arg(target.host_ipv4.to_string())
            .arg(target.domain_id.to_string())
            .arg(low.as_str());
        if let Some(battery) = battery {
            command.arg(battery.as_str());
        }
        Self::spawn(&mut command).map_err(|_| Reason::SdkReaderStartFailed)
    }

    fn spawn(command: &mut Command) -> io::Result<Self> {
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut reader = Self {
            child,
            worker: None,
            state: Arc::new(Mutex::new(ReaderState::default())),
        };
        let stdout = reader.child.stdout.take().expect("piped SDK reader stdout");
        let state = Arc::clone(&reader.state);
        reader.worker = Some(
            thread::Builder::new()
                .name("k1-sdk-reader".into())
                .spawn(move || consume(BufReader::new(stdout), &state))?,
        );
        Ok(reader)
    }

    pub fn state(&self) -> MutexGuard<'_, ReaderState> {
        self.state.lock().expect("K1 SDK reader lock poisoned")
    }
}

impl Drop for SdkReader {
    fn drop(&mut self) {
        // The helper also exits on stdin EOF if the application dies without cleanup.
        drop(self.child.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn consume(mut input: impl BufRead, state: &Mutex<ReaderState>) {
    let mut line = Vec::new();

    let reason = loop {
        match read_frame(&mut input, &mut line) {
            Ok(true) => {
                if let Some(frame) = parse_frame(&line) {
                    state
                        .lock()
                        .expect("K1 SDK reader lock poisoned")
                        .telemetry
                        .receive(frame, Instant::now());
                }
            }
            Ok(false) => break Reason::SdkReaderExited,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                break Reason::SdkReaderOutputInvalid;
            }
            Err(_) => break Reason::SdkReaderExited,
        }
    };

    state.lock().expect("K1 SDK reader lock poisoned").stopped = Some(reason);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::k1::telemetry::DEMO_FIXTURE;

    #[test]
    fn reader_skips_bad_records_and_reports_eof() {
        let protocol = format!("garbage\n{DEMO_FIXTURE}");
        let state = Mutex::new(ReaderState::default());
        consume(protocol.as_bytes(), &state);
        let state = state.into_inner().unwrap();
        assert!(state.telemetry.low_state.is_some());
        assert!(state.telemetry.battery.is_some());
        assert_eq!(state.stopped, Some(Reason::SdkReaderExited));
    }

    #[test]
    fn reader_reports_invalid_framing() {
        let state = Mutex::new(ReaderState::default());
        consume(b"{\"kind\":\"low_state\"}".as_slice(), &state);
        let state = state.into_inner().unwrap();
        assert!(state.telemetry.low_state.is_none());
        assert_eq!(state.stopped, Some(Reason::SdkReaderOutputInvalid));
    }

    #[cfg(unix)]
    #[test]
    fn dropping_the_reader_reaps_its_child() {
        // A local process with no sockets stays alive while its stdin is open.
        let mut reader = SdkReader::spawn(&mut Command::new("/bin/cat")).unwrap();
        assert!(reader.child.try_wait().unwrap().is_none());
        let state = Arc::clone(&reader.state);
        drop(reader);
        assert_eq!(state.lock().unwrap().stopped, Some(Reason::SdkReaderExited));
    }
}
