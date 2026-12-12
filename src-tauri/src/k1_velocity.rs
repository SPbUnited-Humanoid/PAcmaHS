//! Transport-independent velocity interlock for a future K1 motion adapter.
//! Not registered with Tauri: the stock robot's remote write path, identity
//! and firmware watchdog must be verified before an adapter is connected.
use std::time::{Duration, Instant};

const SEND_INTERVAL: Duration = Duration::from_millis(50);
const INPUT_TIMEOUT: Duration = Duration::from_millis(150);
const STATUS_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Velocity {
    pub vx: f32,
    pub vy: f32,
    pub vyaw: f32,
}

impl Velocity {
    fn components(self) -> [f32; 3] {
        [self.vx, self.vy, self.vyaw]
    }

    fn scaled(self, limits: Self) -> Self {
        Self {
            vx: self.vx * limits.vx,
            vy: self.vy * limits.vy,
            vyaw: self.vyaw * limits.vyaw,
        }
    }
}

/// Native session key, not a value from the renderer. Increment generation on
/// target change, reconnect or renderer replacement. The transport must already
/// be pinned to the same verified robot before the controller is constructed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MotionSession(pub u64);

pub struct Input {
    pub sequence: u64,
    pub captured_at: Instant,
    pub held: bool,
    /// Axes normalized by the input source, each in [-1, 1].
    pub axes: Velocity,
}

/// Receives velocity in m/s (body x and y) and rad/s (yaw).
/// A real adapter must have a bounded, non-blocking send path, no motion backlog,
/// and an independent robot-side stop on loss. A local zero is best effort.
pub trait MotionTransport {
    type Error;
    fn send_velocity(&mut self, velocity: Velocity) -> Result<(), Self::Error>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Off,
    Faulted,
    AwaitRelease,
    Ready,
    Held,
}

pub struct MotionInterlock<T: MotionTransport> {
    transport: T,
    session: MotionSession,
    limits: Velocity,
    state: State,
    walk_status_at: Option<Instant>,
    last_status_at: Option<Instant>,
    last_sequence: Option<u64>,
    last_input: Option<Instant>,
    last_send: Option<Instant>,
    desired: Velocity,
}

impl<T: MotionTransport> MotionInterlock<T> {
    pub fn new(transport: T, session: MotionSession, limits: Velocity) -> Option<Self> {
        limits
            .components()
            .into_iter()
            .all(|v| v.is_finite() && v > 0.0)
            .then_some(Self {
                transport,
                session,
                limits,
                state: State::Off,
                walk_status_at: None,
                last_status_at: None,
                last_sequence: None,
                last_input: None,
                last_send: None,
                desired: Velocity::default(),
            })
    }

    /// Feed verified robot status from the native, pinned transport, never IPC.
    pub fn status(
        &mut self,
        session: MotionSession,
        walking: bool,
        observed_at: Instant,
        now: Instant,
    ) -> Result<(), T::Error> {
        let current = session == self.session
            && self.last_status_at.is_none_or(|last| observed_at > last)
            && fresh(Some(observed_at), now, STATUS_TIMEOUT);
        if current {
            self.last_status_at = Some(observed_at);
        }
        self.walk_status_at = (current && walking).then_some(observed_at);
        if self.walk_status_at.is_none() {
            self.disarm()?;
        }
        Ok(())
    }

    /// Call only after explicit operator enable. Requires fresh matching WALK status.
    /// No implicit mode changes. Arming twice cannot erase an outstanding stop.
    pub fn arm(&mut self, session: MotionSession, now: Instant) -> bool {
        if self.state != State::Off
            || session != self.session
            || !fresh(self.walk_status_at, now, STATUS_TIMEOUT)
        {
            return false;
        }
        self.state = State::AwaitRelease;
        self.last_input = Some(now);
        self.last_send = None;
        self.desired = Velocity::default();
        true
    }

    /// Call on focus, owner, mode, session or connection loss before discarding
    /// the transport. If this returns an error, the robot watchdog is the fallback.
    pub fn disarm(&mut self) -> Result<(), T::Error> {
        if self.state == State::Faulted {
            return Ok(());
        }
        let moving = self.state == State::Held;
        self.state = State::Off;
        self.last_input = None;
        self.last_send = None;
        self.desired = Velocity::default();
        if moving {
            self.send(Velocity::default())?;
        }
        Ok(())
    }

    pub fn input(
        &mut self,
        session: MotionSession,
        input: Input,
        now: Instant,
    ) -> Result<(), T::Error> {
        if !self.valid_session(session, now) {
            return self.disarm();
        }
        if self
            .last_sequence
            .is_some_and(|last| input.sequence <= last)
            || self.last_input.is_some_and(|last| input.captured_at < last)
            || !fresh(Some(input.captured_at), now, INPUT_TIMEOUT)
            || !input
                .axes
                .components()
                .into_iter()
                .all(|v| (-1.0..=1.0).contains(&v))
        {
            return self.disarm();
        }
        self.last_sequence = Some(input.sequence);
        self.last_input = Some(input.captured_at);
        let centered = input.axes == Velocity::default();

        if !input.held {
            let must_stop = self.state == State::Held;
            self.state = if centered {
                State::Ready
            } else {
                State::AwaitRelease
            };
            self.desired = Velocity::default();
            self.last_send = None;
            if must_stop {
                self.send(Velocity::default())?;
            }
        } else {
            match self.state {
                State::Ready if centered => self.state = State::Held,
                State::Ready => self.state = State::AwaitRelease,
                _ => {}
            }
            if self.state == State::Held {
                self.desired = input.axes.scaled(self.limits);
                self.poll(session, now)?;
            }
        }
        Ok(())
    }

    /// Call from a dedicated monotonic timer even when renderer input stops.
    pub fn poll(&mut self, session: MotionSession, now: Instant) -> Result<(), T::Error> {
        if !self.valid_session(session, now) {
            return self.disarm();
        }
        if self.state == State::Held
            && self
                .last_send
                .is_none_or(|last| now.saturating_duration_since(last) >= SEND_INTERVAL)
        {
            self.last_send = Some(now);
            self.send(self.desired)?;
        }
        Ok(())
    }

    fn valid_session(&self, session: MotionSession, now: Instant) -> bool {
        !matches!(self.state, State::Off | State::Faulted)
            && session == self.session
            && fresh(self.walk_status_at, now, STATUS_TIMEOUT)
            && fresh(self.last_input, now, INPUT_TIMEOUT)
    }

    fn send(&mut self, output: Velocity) -> Result<(), T::Error> {
        if let Err(error) = self.transport.send_velocity(output) {
            self.state = State::Faulted;
            self.last_input = None;
            self.last_send = None;
            self.desired = Velocity::default();
            if output != Velocity::default() {
                let _ = self.transport.send_velocity(Velocity::default());
            }
            return Err(error);
        }
        Ok(())
    }
}

fn fresh(instant: Option<Instant>, now: Instant, timeout: Duration) -> bool {
    instant
        .and_then(|then| now.checked_duration_since(then))
        .is_some_and(|elapsed| elapsed < timeout)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SESSION: MotionSession = MotionSession(7);
    const ZERO: Velocity = Velocity {
        vx: 0.0,
        vy: 0.0,
        vyaw: 0.0,
    };
    const AXES: Velocity = Velocity {
        vx: 1.0,
        vy: -0.5,
        vyaw: 0.5,
    };
    const LIMITS: Velocity = Velocity {
        vx: 0.2,
        vy: 0.1,
        vyaw: 0.4,
    };
    const SCALED: Velocity = Velocity {
        vx: 0.2,
        vy: -0.05,
        vyaw: 0.2,
    };

    #[derive(Default)]
    struct MockTransport {
        attempts: Vec<Velocity>,
        reject_next: bool,
    }

    impl MotionTransport for MockTransport {
        type Error = &'static str;

        fn send_velocity(&mut self, velocity: Velocity) -> Result<(), Self::Error> {
            self.attempts.push(velocity);
            if std::mem::take(&mut self.reject_next) {
                Err("send failed")
            } else {
                Ok(())
            }
        }
    }

    fn ctrl() -> MotionInterlock<MockTransport> {
        MotionInterlock::new(MockTransport::default(), SESSION, LIMITS).unwrap()
    }

    fn at(start: Instant, ms: u64) -> Instant {
        start + Duration::from_millis(ms)
    }

    fn sample(
        c: &mut MotionInterlock<MockTransport>,
        seq: u64,
        now: Instant,
        held: bool,
        axes: Velocity,
    ) -> Result<(), &'static str> {
        c.input(
            SESSION,
            Input {
                sequence: seq,
                captured_at: now,
                held,
                axes,
            },
            now,
        )
    }

    fn moving() -> (MotionInterlock<MockTransport>, Instant) {
        let start = Instant::now();
        let mut c = ctrl();
        assert!(!c.arm(SESSION, start));
        c.status(SESSION, true, start, start).unwrap();
        assert!(c.arm(SESSION, start));
        sample(&mut c, 1, start, false, ZERO).unwrap();
        sample(&mut c, 2, at(start, 1), true, ZERO).unwrap();
        sample(&mut c, 3, at(start, 51), true, AXES).unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED]);
        (c, start)
    }

    #[test]
    fn only_a_neutral_release_and_new_centered_press_after_explicit_arm_can_send() {
        let start = Instant::now();
        let mut c = ctrl();
        assert!(!c.arm(MotionSession(9), start));
        sample(&mut c, 1, start, true, AXES).unwrap();
        assert!(!c.arm(SESSION, start));
        c.status(SESSION, true, start, start).unwrap();
        assert!(c.arm(SESSION, start));
        sample(&mut c, 1, at(start, 1), true, ZERO).unwrap();
        sample(&mut c, 2, at(start, 2), true, AXES).unwrap();
        sample(&mut c, 3, at(start, 3), false, AXES).unwrap();
        sample(&mut c, 4, at(start, 4), true, ZERO).unwrap();
        sample(&mut c, 5, at(start, 5), false, ZERO).unwrap();
        sample(&mut c, 6, at(start, 6), true, AXES).unwrap();
        sample(&mut c, 7, at(start, 7), true, ZERO).unwrap();
        assert!(c.transport.attempts.is_empty());
        sample(&mut c, 8, at(start, 8), false, ZERO).unwrap();
        sample(&mut c, 9, at(start, 9), true, ZERO).unwrap();
        assert_eq!(c.transport.attempts, [ZERO]);
    }

    #[test]
    fn scales_axes_and_caps_update_rate_but_stop_bypasses_the_rate_limit() {
        let (mut c, start) = moving();
        sample(&mut c, 4, at(start, 52), true, ZERO).unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED]);
        sample(&mut c, 5, at(start, 53), false, AXES).unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
        c.poll(SESSION, at(start, 101)).unwrap();
        assert_eq!(c.transport.attempts.len(), 3);
    }

    #[test]
    fn newest_sample_wins_without_a_backlog() {
        let (mut c, start) = moving();
        sample(&mut c, 4, at(start, 52), true, ZERO).unwrap();
        sample(&mut c, 5, at(start, 53), true, AXES).unwrap();
        sample(&mut c, 6, at(start, 54), true, ZERO).unwrap();
        c.poll(SESSION, at(start, 101)).unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
    }

    #[test]
    fn watchdog_drops_old_input_until_explicit_rearming() {
        let (mut c, start) = moving();
        c.poll(SESSION, at(start, 201)).unwrap();
        sample(&mut c, 4, at(start, 202), true, AXES).unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
        assert!(c.arm(SESSION, at(start, 203)));
    }

    #[test]
    fn new_connection_does_not_inherit_motion() {
        let (mut c, start) = moving();
        c.poll(MotionSession(8), at(start, 52)).unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
        assert!(!c.arm(MotionSession(8), at(start, 53)));
    }

    #[test]
    fn replay_future_sample_and_invalid_axes_stop_motion() {
        for (sequence, ms, axes) in [
            (3, 52, AXES),
            (
                4,
                51,
                Velocity {
                    vx: f32::NAN,
                    ..AXES
                },
            ),
            (4, 53, AXES),
            (4, 52, Velocity { vy: 1.1, ..AXES }),
        ] {
            let (mut c, start) = moving();
            c.input(
                SESSION,
                Input {
                    sequence,
                    captured_at: at(start, ms),
                    held: true,
                    axes,
                },
                at(start, 52),
            )
            .unwrap();
            assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
        }
    }

    #[test]
    fn send_failure_stops_and_recovers_only_on_a_new_transport() {
        let (mut c, start) = moving();
        c.transport.reject_next = true;
        assert_eq!(
            sample(&mut c, 4, at(start, 101), true, AXES),
            Err("send failed")
        );
        assert_eq!(c.transport.attempts, [ZERO, SCALED, SCALED, ZERO]);
        assert!(!c.arm(SESSION, at(start, 102)));
        c.disarm().unwrap();
        assert!(!c.arm(SESSION, at(start, 103)));
    }

    #[test]
    fn failed_stop_latches_the_transport_fault() {
        let (mut c, start) = moving();
        c.transport.reject_next = true;
        assert_eq!(c.disarm(), Err("send failed"));
        assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
        assert!(!c.arm(SESSION, at(start, 52)));
    }

    #[test]
    fn leaving_walk_stops_and_prevents_rearming() {
        let (mut c, start) = moving();
        c.status(SESSION, false, at(start, 53), at(start, 53))
            .unwrap();
        assert_eq!(c.transport.attempts, [ZERO, SCALED, ZERO]);
        assert!(!c.arm(SESSION, at(start, 54)));
        c.status(SESSION, true, at(start, 52), at(start, 54))
            .unwrap();
        assert!(!c.arm(SESSION, at(start, 54)));
    }

    #[test]
    fn freshness_of_input_cannot_replace_freshness_of_walk_status() {
        let (mut c, start) = moving();
        for (sequence, ms) in [(4, 151), (5, 251), (6, 351), (7, 451)] {
            sample(&mut c, sequence, at(start, ms), true, AXES).unwrap();
        }
        c.poll(SESSION, at(start, 500)).unwrap();
        assert_eq!(c.transport.attempts.last(), Some(&ZERO));
        assert!(!c.arm(SESSION, at(start, 501)));
    }

    #[test]
    fn bad_limits_refuse_configuration() {
        assert!(MotionInterlock::new(MockTransport::default(), SESSION, ZERO).is_none());
        assert!(
            MotionInterlock::new(
                MockTransport::default(),
                SESSION,
                Velocity {
                    vx: f32::INFINITY,
                    ..LIMITS
                },
            )
            .is_none()
        );
    }
}
