use super::{CameraFrame, SimulatorPlayer};
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;

// A slow consumer cannot grow memory indefinitely. Gaps are explicitly
// observable; unlike a latest-frame mailbox, an active consumer gets frames
// in order. Stale source frames are never replayed after a source switch.
const CAPACITY: usize = 16;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulatorCameraFrame {
    pub sequence: u64,
    pub player: Option<SimulatorPlayer>,
    #[serde(skip)]
    received_at: Instant,
    #[serde(flatten)]
    pub video: CameraFrame,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraPoll {
    pub active: bool,
    pub frame: Option<SimulatorCameraFrame>,
}

#[derive(Default)]
struct Queue {
    sequence: u64,
    closed: bool,
    frames: VecDeque<Arc<SimulatorCameraFrame>>,
}

pub(super) struct SimulatorCamera {
    pub id: u64,
    queue: Mutex<Queue>,
    wake: Notify,
}

impl SimulatorCamera {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            queue: Mutex::new(Queue::default()),
            wake: Notify::new(),
        })
    }

    pub fn clear(&self) {
        self.queue.lock().unwrap().frames.clear();
        self.wake.notify_waiters();
    }

    pub fn close(&self) {
        let mut queue = self.queue.lock().unwrap();
        queue.closed = true;
        queue.frames.clear();
        self.wake.notify_waiters();
    }

    pub fn push(&self, player: Option<SimulatorPlayer>, video: CameraFrame) {
        let mut queue = self.queue.lock().unwrap();
        if queue.closed {
            return;
        }
        queue.sequence += 1;
        if queue.frames.len() == CAPACITY {
            queue.frames.pop_front();
        }
        let sequence = queue.sequence;
        queue.frames.push_back(Arc::new(SimulatorCameraFrame {
            sequence,
            player,
            received_at: Instant::now(),
            video,
        }));
        self.wake.notify_waiters();
    }

    fn read(&self, after: Option<u64>) -> (bool, Option<Arc<SimulatorCameraFrame>>) {
        let queue = self.queue.lock().unwrap();
        let now = Instant::now();
        let fresh = |frame: &&Arc<SimulatorCameraFrame>| {
            now.saturating_duration_since(frame.received_at) < Duration::from_secs(3)
        };
        let frame = match after {
            None => queue.frames.iter().rev().find(fresh),
            Some(sequence) => queue
                .frames
                .iter()
                .filter(fresh)
                .find(|f| f.sequence > sequence),
        };
        (!queue.closed, frame.cloned())
    }

    pub async fn poll(&self, after: Option<u64>) -> CameraPoll {
        let wait = async {
            loop {
                // Register before reading to avoid losing a notification
                // between checking the queue and registering the waiter.
                let next = self.wake.notified();
                tokio::pin!(next);
                next.as_mut().enable();
                let (active, frame) = self.read(after);
                if frame.is_some() || !active {
                    return (active, frame);
                }
                next.await;
            }
        };
        let (active, frame) = tokio::time::timeout(Duration::from_millis(450), wait)
            .await
            .unwrap_or_else(|_| self.read(after));
        CameraPoll {
            active,
            frame: frame.map(|value| (*value).clone()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image() -> CameraFrame {
        CameraFrame {
            jpeg_base64: "/9j/2Q==".into(),
            fps: Some(5.0),
        }
    }

    #[test]
    fn cursor_resumes_at_the_first_fresh_frame_after_expired_frames() {
        let stream = SimulatorCamera::new();
        stream.push(None, image());
        {
            let mut queue = stream.queue.lock().unwrap();
            Arc::get_mut(queue.frames.back_mut().unwrap())
                .unwrap()
                .received_at = Instant::now() - Duration::from_secs(4);
        }
        stream.push(None, image());
        assert_eq!(stream.read(Some(0)).1.unwrap().sequence, 2);
    }

    #[tokio::test]
    async fn simulator_frames_are_ordered_and_the_bounded_gap_is_visible() {
        let stream = SimulatorCamera::new();
        let clone = stream.clone();
        let pending = tokio::spawn(async move { clone.poll(Some(0)).await });
        stream.push(None, image());
        assert_eq!(pending.await.unwrap().frame.unwrap().sequence, 1);
        for sequence in 2..=4 {
            stream.push(None, image());
            assert_eq!(
                stream
                    .poll(Some(sequence - 1))
                    .await
                    .frame
                    .unwrap()
                    .sequence,
                sequence
            );
        }
        for _ in 0..CAPACITY + 2 {
            stream.push(None, image());
        }
        assert_eq!(stream.poll(Some(4)).await.frame.unwrap().sequence, 7);
        assert!(stream.read(Some(4)).0);
        let old = stream.poll(None).await.frame.unwrap();
        stream.clear();
        let player = SimulatorPlayer {
            id: "red-1".into(),
            epoch: 2,
        };
        stream.push(Some(player.clone()), image());
        let next = stream.poll(Some(old.sequence)).await.frame.unwrap();
        assert_eq!(next.sequence, old.sequence + 1);
        assert_eq!(next.player, Some(player));
        stream.close();
        assert!(!stream.poll(Some(next.sequence)).await.active);
    }
}
