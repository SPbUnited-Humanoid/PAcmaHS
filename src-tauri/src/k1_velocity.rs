//! Transport-independent velocity interlock for a future K1 motion adapter.
//! Not registered with Tauri. No adapter is connected to physical hardware.
//! Neither this state machine nor a successful request proves a robot-side stop.

use std::{
    num::NonZeroU64,
    time::{Duration, Instant},
};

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

/// Native session key, never deserialized from the renderer. The caller must
/// independently verify the serial on the same transport it will use to send.
/// Construct a fresh, never-reused generation on target change, reconnect or
/// renderer replacement. An old sample keeps its original session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MotionSession {
    serial: [u8; 14],
    generation: NonZeroU64,
}

impl MotionSession {
    /// Validates the shape of an already verified identity, not its authenticity.
    pub fn from_verified_robot(serial: &str, generation: u64) -> Result<Self, MotionDenial> {
        let serial = <[u8; 14]>::try_from(serial.as_bytes())
            .ok()
            .filter(|serial| serial.iter().all(u8::is_ascii_digit))
            .ok_or(MotionDenial::UnverifiedRobot)?;
        let generation = NonZeroU64::new(generation).ok_or(MotionDenial::InvalidGeneration)?;
        Ok(Self { serial, generation })
    }

    fn mismatch(self, actual: Self) -> Option<MotionDenial> {
        if actual.serial != self.serial {
            Some(MotionDenial::RobotChanged)
        } else if actual.generation != self.generation {
            Some(MotionDenial::GenerationChanged)
        } else {
            None
        }
    }

    fn binding_denial(self, actual: Option<Self>) -> Option<MotionDenial> {
        actual.map_or(Some(MotionDenial::TransportUnbound), |key| {
            self.mismatch(key)
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MotionConnection {
    Connecting,
    Connected,
    Disconnected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MotionAuthority {
    /// Verified exclusive right to send for this session, not a local UI flag.
    PacmahsExclusive,
    Studio,
    Remote,
    Agent,
    Conflicting,
    Unknown,
}

impl MotionAuthority {
    fn denial(self) -> Option<MotionDenial> {
        match self {
            Self::PacmahsExclusive => None,
            Self::Studio => Some(MotionDenial::StudioOwnsControl),
            Self::Remote => Some(MotionDenial::RemoteOwnsControl),
            Self::Agent => Some(MotionDenial::AgentOwnsControl),
            Self::Conflicting => Some(MotionDenial::AuthorityConflict),
            Self::Unknown => Some(MotionDenial::AuthorityUnknown),
        }
    }
}

/// Verified robot/authority feedback from native code, not IPC. If the facts
/// come from different streams, observed_at is the oldest observation time.
/// Cached, missing or inconclusive authority is Unknown, never exclusive.
#[derive(Clone, Copy, Debug)]
pub struct MotionStatus {
    pub session: MotionSession,
    pub connection: MotionConnection,
    pub authority: MotionAuthority,
    /// None means the physical robot's mode is not verified.
    pub walking: Option<bool>,
    pub observed_at: Instant,
}

pub struct Input {
    pub sequence: u64,
    pub captured_at: Instant,
    pub held: bool,
    /// Axes normalized by the input source, each in [-1, 1].
    pub axes: Velocity,
}

/// Closed set of denials a native caller can present or record without
/// interpreting a transport error string. These codes are not IPC commands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MotionDenial {
    UnverifiedRobot,
    InvalidGeneration,
    InvalidLimits,
    RobotChanged,
    GenerationChanged,
    TransportUnbound,
    ReconnectRequired,
    Connecting,
    Disconnected,
    StatusMissing,
    StatusStale,
    StatusOutOfOrder,
    ModeUnknown,
    NotWalking,
    StudioOwnsControl,
    RemoteOwnsControl,
    AgentOwnsControl,
    AuthorityConflict,
    AuthorityUnknown,
    NotArmed,
    AlreadyArmed,
    NeutralReleaseRequired,
    InputStale,
    InputOutOfOrder,
    InvalidAxes,
    TransportFault,
}

impl MotionDenial {
    pub const fn code(self) -> &'static str {
        match self {
            Self::UnverifiedRobot => "unverified_robot",
            Self::InvalidGeneration => "invalid_generation",
            Self::InvalidLimits => "invalid_limits",
            Self::RobotChanged => "robot_changed",
            Self::GenerationChanged => "generation_changed",
            Self::TransportUnbound => "transport_unbound",
            Self::ReconnectRequired => "reconnect_required",
            Self::Connecting => "connecting",
            Self::Disconnected => "disconnected",
            Self::StatusMissing => "status_missing",
            Self::StatusStale => "status_stale",
            Self::StatusOutOfOrder => "status_out_of_order",
            Self::ModeUnknown => "mode_unknown",
            Self::NotWalking => "not_walking",
            Self::StudioOwnsControl => "studio_owns_control",
            Self::RemoteOwnsControl => "remote_owns_control",
            Self::AgentOwnsControl => "agent_owns_control",
            Self::AuthorityConflict => "authority_conflict",
            Self::AuthorityUnknown => "authority_unknown",
            Self::NotArmed => "not_armed",
            Self::AlreadyArmed => "already_armed",
            Self::NeutralReleaseRequired => "neutral_release_required",
            Self::InputStale => "input_stale",
            Self::InputOutOfOrder => "input_out_of_order",
            Self::InvalidAxes => "invalid_axes",
            Self::TransportFault => "transport_fault",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum MotionError<E> {
    Denied(MotionDenial),
    /// Preserve why permission was withdrawn even if scoped cancellation failed.
    Transport {
        reason: MotionDenial,
        error: E,
    },
}

impl<E> MotionError<E> {
    pub const fn denial(&self) -> MotionDenial {
        match self {
            Self::Denied(reason) | Self::Transport { reason, .. } => *reason,
        }
    }
}

/// A real adapter would need a bounded, non-blocking send path, no motion
/// backlog, and an independent robot-side stop on loss. Each operation must
/// atomically check the session and its ownership; the pre-check is not enough.
pub trait MotionTransport {
    type Error;

    /// None if the physical target/session is not currently bound and verified.
    fn pinned_session(&self) -> Option<MotionSession>;

    /// Velocity in m/s (body x and y) and rad/s (yaw).
    fn send_velocity(
        &mut self,
        session: MotionSession,
        velocity: Velocity,
    ) -> Result<(), Self::Error>;

    /// Best-effort cancellation of this session's own stream. Never send a
    /// general zero Move through another session or after losing ownership.
    fn stop_owned(&mut self, session: MotionSession) -> Result<(), Self::Error>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Off,
    Invalidated,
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
    status: Option<MotionStatus>,
    last_status_at: Option<Instant>,
    last_sequence: Option<u64>,
    last_input: Option<Instant>,
    last_send: Option<Instant>,
    desired: Velocity,
}

impl<T: MotionTransport> MotionInterlock<T> {
    pub fn new(
        transport: T,
        session: MotionSession,
        limits: Velocity,
    ) -> Result<Self, MotionDenial> {
        if !limits
            .components()
            .into_iter()
            .all(|v| v.is_finite() && v > 0.0)
        {
            return Err(MotionDenial::InvalidLimits);
        }
        if let Some(reason) = session.binding_denial(transport.pinned_session()) {
            return Err(reason);
        }
        Ok(Self {
            transport,
            session,
            limits,
            state: State::Off,
            status: None,
            last_status_at: None,
            last_sequence: None,
            last_input: None,
            last_send: None,
            desired: Velocity::default(),
        })
    }

    pub fn status(
        &mut self,
        sample: MotionStatus,
        now: Instant,
    ) -> Result<(), MotionError<T::Error>> {
        self.check_binding(sample.session)?;
        match sample.connection {
            MotionConnection::Connecting => {
                return self.reject(MotionDenial::Connecting, State::Invalidated);
            }
            MotionConnection::Disconnected => {
                return self.reject(MotionDenial::Disconnected, State::Invalidated);
            }
            MotionConnection::Connected => {}
        }
        if !fresh(Some(sample.observed_at), now, STATUS_TIMEOUT) {
            self.status = None;
            return self.reject(MotionDenial::StatusStale, State::Off);
        }
        if self
            .last_status_at
            .is_some_and(|last| sample.observed_at <= last)
        {
            self.status = None;
            return self.reject(MotionDenial::StatusOutOfOrder, State::Off);
        }

        self.last_status_at = Some(sample.observed_at);
        self.status = Some(sample);
        self.check_status(now)
    }

    /// Requires explicit operator enable plus fresh exclusive authority and WALK.
    /// No implicit mode changes. Repeating arm while enabled does not clear a stop.
    pub fn arm(
        &mut self,
        session: MotionSession,
        now: Instant,
    ) -> Result<(), MotionError<T::Error>> {
        self.check_binding(session)?;
        self.check_status(now)?;
        if self.state != State::Off {
            return Err(MotionError::Denied(MotionDenial::AlreadyArmed));
        }
        self.state = State::AwaitRelease;
        self.last_input = Some(now);
        Ok(())
    }

    /// Call on focus, owner, mode, session or connection loss before discarding
    /// the transport. If scoped cancellation fails, only the robot watchdog can
    /// bound the consequences. Disarm does not revalidate a faulted session.
    pub fn disarm(&mut self) -> Result<(), MotionError<T::Error>> {
        if matches!(self.state, State::Invalidated | State::Faulted) {
            return Ok(());
        }
        self.check_binding(self.session)?;
        if self.reset_motion(State::Off) {
            self.cancel_owned(MotionDenial::TransportFault)?;
        }
        Ok(())
    }

    pub fn input(
        &mut self,
        session: MotionSession,
        input: Input,
        now: Instant,
    ) -> Result<(), MotionError<T::Error>> {
        self.check_binding(session)?;
        self.check_status(now)?;
        if self.state == State::Off {
            return Err(MotionError::Denied(MotionDenial::NotArmed));
        }
        if !fresh(Some(input.captured_at), now, INPUT_TIMEOUT) {
            return self.reject(MotionDenial::InputStale, State::Off);
        }
        if self
            .last_sequence
            .is_some_and(|last| input.sequence <= last)
            || self.last_input.is_some_and(|last| input.captured_at < last)
        {
            return self.reject(MotionDenial::InputOutOfOrder, State::Off);
        }
        if !input
            .axes
            .components()
            .into_iter()
            .all(|v| (-1.0..=1.0).contains(&v))
        {
            return self.reject(MotionDenial::InvalidAxes, State::Off);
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
                self.cancel_owned(MotionDenial::TransportFault)?;
            }
            return Ok(());
        }

        match self.state {
            State::Ready if centered => self.state = State::Held,
            State::Held => {}
            _ => {
                self.state = State::AwaitRelease;
                return Err(MotionError::Denied(MotionDenial::NeutralReleaseRequired));
            }
        }
        self.desired = input.axes.scaled(self.limits);
        self.poll(session, now)
    }

    /// Call from a dedicated monotonic timer even when renderer input stops.
    pub fn poll(
        &mut self,
        session: MotionSession,
        now: Instant,
    ) -> Result<(), MotionError<T::Error>> {
        self.check_binding(session)?;
        self.check_status(now)?;
        if self.state == State::Held
            && self
                .last_send
                .is_none_or(|last| now.saturating_duration_since(last) >= SEND_INTERVAL)
        {
            self.last_send = Some(now);
            if let Err(error) = self.transport.send_velocity(self.session, self.desired) {
                self.reset_motion(State::Faulted);
                if self.transport.pinned_session() == Some(self.session) {
                    let _ = self.transport.stop_owned(self.session);
                }
                return Err(MotionError::Transport {
                    reason: MotionDenial::TransportFault,
                    error,
                });
            }
        }
        Ok(())
    }

    fn check_binding(&mut self, session: MotionSession) -> Result<(), MotionError<T::Error>> {
        match self.state {
            State::Invalidated => return Err(MotionError::Denied(MotionDenial::ReconnectRequired)),
            State::Faulted => return Err(MotionError::Denied(MotionDenial::TransportFault)),
            _ => {}
        }
        if let Some(reason) = self
            .session
            .binding_denial(self.transport.pinned_session())
            .or_else(|| self.session.mismatch(session))
        {
            // Even a delayed event from another generation must not allow the
            // old confirmation, input history or authority to be re-used.
            return self.reject(reason, State::Invalidated);
        }
        Ok(())
    }

    fn check_status(&mut self, now: Instant) -> Result<(), MotionError<T::Error>> {
        let Some(status) = self.status else {
            return self.reject(MotionDenial::StatusMissing, State::Off);
        };
        if !fresh(Some(status.observed_at), now, STATUS_TIMEOUT) {
            return self.reject(MotionDenial::StatusStale, State::Off);
        }
        if let Some(reason) = status.authority.denial() {
            return self.reject(reason, State::Off);
        }
        match status.walking {
            None => return self.reject(MotionDenial::ModeUnknown, State::Off),
            Some(false) => return self.reject(MotionDenial::NotWalking, State::Off),
            Some(true) => {}
        }
        if self.state != State::Off && !fresh(self.last_input, now, INPUT_TIMEOUT) {
            return self.reject(MotionDenial::InputStale, State::Off);
        }
        Ok(())
    }

    fn reset_motion(&mut self, next: State) -> bool {
        let was_held = self.state == State::Held;
        self.state = next;
        self.last_input = None;
        self.last_send = None;
        self.desired = Velocity::default();
        if matches!(next, State::Faulted | State::Invalidated) {
            self.status = None;
            self.last_status_at = None;
            self.last_sequence = None;
        }
        was_held
    }

    fn reject(&mut self, reason: MotionDenial, next: State) -> Result<(), MotionError<T::Error>> {
        if self.reset_motion(next) && self.transport.pinned_session() == Some(self.session) {
            self.cancel_owned(reason)?;
        }
        Err(MotionError::Denied(reason))
    }

    fn cancel_owned(&mut self, reason: MotionDenial) -> Result<(), MotionError<T::Error>> {
        if let Some(reason) = self.session.binding_denial(self.transport.pinned_session()) {
            self.reset_motion(State::Invalidated);
            return Err(MotionError::Denied(reason));
        }
        if let Err(error) = self.transport.stop_owned(self.session) {
            self.reset_motion(State::Faulted);
            return Err(MotionError::Transport { reason, error });
        }
        Ok(())
    }
}

impl<T: MotionTransport> Drop for MotionInterlock<T> {
    fn drop(&mut self) {
        if self.state == State::Held && self.transport.pinned_session() == Some(self.session) {
            let _ = self.transport.stop_owned(self.session);
        }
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
    use std::{cell::RefCell, rc::Rc};

    const SESSION: MotionSession = MotionSession {
        serial: *b"12345678901234",
        generation: NonZeroU64::new(7).unwrap(),
    };
    const RECONNECT: MotionSession = MotionSession {
        generation: NonZeroU64::new(8).unwrap(),
        ..SESSION
    };
    const OTHER_ROBOT: MotionSession = MotionSession {
        serial: *b"23456789012345",
        ..SESSION
    };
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

    #[derive(Debug, PartialEq)]
    enum Attempt {
        Move(MotionSession, Velocity),
        StopOwned(MotionSession),
    }
    const START: Attempt = Attempt::Move(SESSION, ZERO);
    const MOVE: Attempt = Attempt::Move(SESSION, SCALED);
    const STOP: Attempt = Attempt::StopOwned(SESSION);

    struct MockTransport {
        bound: Option<MotionSession>,
        owns_stream: bool,
        attempts: Rc<RefCell<Vec<Attempt>>>,
        cancel_calls: usize,
        reject_next: bool,
    }

    impl MockTransport {
        fn bound(session: MotionSession) -> Self {
            Self {
                bound: Some(session),
                owns_stream: true,
                attempts: Rc::default(),
                cancel_calls: 0,
                reject_next: false,
            }
        }

        fn record(&mut self, attempt: Attempt) -> Result<(), &'static str> {
            self.attempts.borrow_mut().push(attempt);
            if std::mem::take(&mut self.reject_next) {
                Err("send failed")
            } else {
                Ok(())
            }
        }
    }

    impl MotionTransport for MockTransport {
        type Error = &'static str;

        fn pinned_session(&self) -> Option<MotionSession> {
            self.bound
        }

        fn send_velocity(
            &mut self,
            session: MotionSession,
            v: Velocity,
        ) -> Result<(), Self::Error> {
            assert_eq!(self.bound, Some(session));
            assert!(self.owns_stream);
            self.record(Attempt::Move(session, v))
        }

        fn stop_owned(&mut self, session: MotionSession) -> Result<(), Self::Error> {
            assert_eq!(self.bound, Some(session));
            self.cancel_calls += 1;
            if self.owns_stream {
                self.record(Attempt::StopOwned(session))?;
            }
            Ok(())
        }
    }

    type Controller = MotionInterlock<MockTransport>;
    fn ctrl_for(session: MotionSession) -> Controller {
        MotionInterlock::new(MockTransport::bound(session), session, LIMITS).unwrap()
    }
    fn at(start: Instant, ms: u64) -> Instant {
        start + Duration::from_millis(ms)
    }
    fn verified(session: MotionSession, observed_at: Instant) -> MotionStatus {
        MotionStatus {
            session,
            connection: MotionConnection::Connected,
            authority: MotionAuthority::PacmahsExclusive,
            walking: Some(true),
            observed_at,
        }
    }
    fn sample(
        c: &mut Controller,
        seq: u64,
        now: Instant,
        held: bool,
        axes: Velocity,
    ) -> Result<(), MotionError<&'static str>> {
        c.input(
            c.session,
            Input {
                sequence: seq,
                captured_at: now,
                held,
                axes,
            },
            now,
        )
    }
    fn denied(r: Result<(), MotionError<&'static str>>, reason: MotionDenial) {
        assert_eq!(r, Err(MotionError::Denied(reason)));
    }
    fn attempts(c: &Controller, want: &[Attempt]) {
        assert_eq!(&**c.transport.attempts.borrow(), want);
    }

    fn moving() -> (Controller, Instant) {
        let start = Instant::now();
        let mut c = ctrl_for(SESSION);
        denied(c.arm(SESSION, start), MotionDenial::StatusMissing);
        c.status(verified(SESSION, start), start).unwrap();
        c.arm(SESSION, start).unwrap();
        sample(&mut c, 1, start, false, ZERO).unwrap();
        sample(&mut c, 2, at(start, 1), true, ZERO).unwrap();
        sample(&mut c, 3, at(start, 51), true, AXES).unwrap();
        attempts(&c, &[START, MOVE]);
        (c, start)
    }

    #[test]
    fn only_a_neutral_release_and_new_centered_press_after_explicit_arm_can_send() {
        let t = Instant::now();
        let mut c = ctrl_for(SESSION);
        c.status(verified(SESSION, t), t).unwrap();
        denied(sample(&mut c, 1, t, true, AXES), MotionDenial::NotArmed);
        c.arm(SESSION, t).unwrap();
        for (seq, held, axes, notice) in [
            (1, true, ZERO, true),
            (2, true, AXES, true),
            (3, false, AXES, false),
            (4, true, ZERO, true),
            (5, false, ZERO, false),
            (6, true, AXES, true),
            (7, true, ZERO, true),
        ] {
            let r = sample(&mut c, seq, at(t, seq), held, axes);
            if notice {
                denied(r, MotionDenial::NeutralReleaseRequired);
            } else {
                r.unwrap();
            }
        }
        attempts(&c, &[]);
        sample(&mut c, 8, at(t, 8), false, ZERO).unwrap();
        sample(&mut c, 9, at(t, 9), true, ZERO).unwrap();
        attempts(&c, &[START]);
    }

    #[test]
    fn scales_axes_and_caps_update_rate_but_stop_bypasses_the_rate_limit() {
        let (mut c, t) = moving();
        sample(&mut c, 4, at(t, 52), true, ZERO).unwrap();
        attempts(&c, &[START, MOVE]);
        sample(&mut c, 5, at(t, 53), false, AXES).unwrap();
        c.poll(SESSION, at(t, 101)).unwrap();
        attempts(&c, &[START, MOVE, STOP]);
    }

    #[test]
    fn newest_sample_wins_without_a_backlog() {
        let (mut c, t) = moving();
        sample(&mut c, 4, at(t, 52), true, ZERO).unwrap();
        sample(&mut c, 5, at(t, 53), true, AXES).unwrap();
        sample(&mut c, 6, at(t, 54), true, ZERO).unwrap();
        c.poll(SESSION, at(t, 101)).unwrap();
        attempts(&c, &[START, MOVE, START]);
    }

    #[test]
    fn watchdog_drops_old_input_until_explicit_rearming() {
        let (mut c, t) = moving();
        denied(c.poll(SESSION, at(t, 201)), MotionDenial::InputStale);
        denied(
            sample(&mut c, 4, at(t, 202), true, AXES),
            MotionDenial::NotArmed,
        );
        attempts(&c, &[START, MOVE, STOP]);
        c.arm(SESSION, at(t, 203)).unwrap();
    }

    #[test]
    fn new_connection_does_not_inherit_motion() {
        let (mut c, t) = moving();
        denied(
            c.poll(RECONNECT, at(t, 52)),
            MotionDenial::GenerationChanged,
        );
        attempts(&c, &[START, MOVE, STOP]);
        denied(c.arm(SESSION, at(t, 53)), MotionDenial::ReconnectRequired);
        assert!(c.status.is_none());
        assert!(c.last_sequence.is_none());
        assert_eq!(c.desired, ZERO);
    }

    #[test]
    fn replay_future_sample_and_invalid_axes_stop_motion() {
        for (seq, ms, axes, reason) in [
            (3, 52, AXES, MotionDenial::InputOutOfOrder),
            (
                4,
                51,
                Velocity {
                    vx: f32::NAN,
                    ..AXES
                },
                MotionDenial::InvalidAxes,
            ),
            (4, 53, AXES, MotionDenial::InputStale),
            (
                4,
                52,
                Velocity { vy: 1.1, ..AXES },
                MotionDenial::InvalidAxes,
            ),
            (
                4,
                52,
                Velocity {
                    vyaw: f32::INFINITY,
                    ..AXES
                },
                MotionDenial::InvalidAxes,
            ),
        ] {
            let (mut c, t) = moving();
            let input = Input {
                sequence: seq,
                captured_at: at(t, ms),
                held: true,
                axes,
            };
            denied(c.input(SESSION, input, at(t, 52)), reason);
            attempts(&c, &[START, MOVE, STOP]);
        }
    }

    #[test]
    fn send_failure_stops_and_recovers_only_on_a_new_transport() {
        let (mut c, t) = moving();
        c.transport.reject_next = true;
        assert_eq!(
            sample(&mut c, 4, at(t, 101), true, AXES),
            Err(MotionError::Transport {
                reason: MotionDenial::TransportFault,
                error: "send failed"
            })
        );
        attempts(&c, &[START, MOVE, MOVE, STOP]);
        denied(c.arm(SESSION, at(t, 102)), MotionDenial::TransportFault);
        c.disarm().unwrap();
        denied(c.arm(SESSION, at(t, 103)), MotionDenial::TransportFault);
    }

    #[test]
    fn failed_stop_latches_the_transport_fault() {
        let (mut c, t) = moving();
        c.transport.reject_next = true;
        assert_eq!(
            c.disarm(),
            Err(MotionError::Transport {
                reason: MotionDenial::TransportFault,
                error: "send failed"
            })
        );
        attempts(&c, &[START, MOVE, STOP]);
        denied(c.arm(SESSION, at(t, 52)), MotionDenial::TransportFault);
    }

    #[test]
    fn leaving_walk_stops_and_prevents_rearming() {
        let (mut c, t) = moving();
        let not_walking = MotionStatus {
            walking: Some(false),
            ..verified(SESSION, at(t, 53))
        };
        denied(c.status(not_walking, at(t, 53)), MotionDenial::NotWalking);
        attempts(&c, &[START, MOVE, STOP]);
        denied(c.arm(SESSION, at(t, 54)), MotionDenial::NotWalking);
        denied(
            c.status(verified(SESSION, at(t, 52)), at(t, 54)),
            MotionDenial::StatusOutOfOrder,
        );
        denied(c.arm(SESSION, at(t, 54)), MotionDenial::StatusMissing);
    }

    #[test]
    fn freshness_of_input_cannot_replace_freshness_of_walk_status() {
        let (mut c, t) = moving();
        for (seq, ms) in [(4, 151), (5, 251), (6, 351), (7, 451)] {
            sample(&mut c, seq, at(t, ms), true, AXES).unwrap();
        }
        denied(c.poll(SESSION, at(t, 500)), MotionDenial::StatusStale);
        assert_eq!(c.transport.attempts.borrow().last(), Some(&STOP));
        denied(c.arm(SESSION, at(t, 501)), MotionDenial::StatusStale);
    }

    #[test]
    fn bad_limits_refuse_configuration() {
        for limits in [
            ZERO,
            Velocity {
                vx: f32::INFINITY,
                ..LIMITS
            },
        ] {
            assert_eq!(
                MotionInterlock::new(MockTransport::bound(SESSION), SESSION, limits).err(),
                Some(MotionDenial::InvalidLimits)
            );
        }
    }

    #[test]
    fn motion_session_requires_verified_identity_and_nonzero_generation() {
        assert_eq!(
            MotionSession::from_verified_robot("12345678901234", 7),
            Ok(SESSION)
        );
        assert_eq!(
            MotionSession::from_verified_robot("not-a-serial", 7),
            Err(MotionDenial::UnverifiedRobot)
        );
        assert_eq!(
            MotionSession::from_verified_robot("12345678901234", 0),
            Err(MotionDenial::InvalidGeneration)
        );
        assert_eq!(
            MotionInterlock::new(MockTransport::bound(OTHER_ROBOT), SESSION, LIMITS).err(),
            Some(MotionDenial::RobotChanged)
        );
        assert_eq!(
            MotionInterlock::new(MockTransport::bound(RECONNECT), SESSION, LIMITS).err(),
            Some(MotionDenial::GenerationChanged)
        );
    }

    #[test]
    fn a_changed_or_unbound_transport_never_gets_a_delayed_move_or_stop() {
        for (bound, reason) in [
            (Some(OTHER_ROBOT), MotionDenial::RobotChanged),
            (Some(RECONNECT), MotionDenial::GenerationChanged),
            (None, MotionDenial::TransportUnbound),
        ] {
            let (mut c, t) = moving();
            c.transport.bound = bound;
            denied(c.poll(SESSION, at(t, 101)), reason);
            c.transport.bound = Some(SESSION);
            denied(
                c.status(verified(SESSION, at(t, 102)), at(t, 102)),
                MotionDenial::ReconnectRequired,
            );
            denied(c.arm(SESSION, at(t, 103)), MotionDenial::ReconnectRequired);
            attempts(&c, &[START, MOVE]);
            assert_eq!(c.transport.cancel_calls, 0);
        }
    }

    #[test]
    fn connecting_and_disconnected_feedback_invalidate_the_generation() {
        for (connection, reason) in [
            (MotionConnection::Connecting, MotionDenial::Connecting),
            (MotionConnection::Disconnected, MotionDenial::Disconnected),
        ] {
            let (mut c, t) = moving();
            let status = MotionStatus {
                connection,
                ..verified(SESSION, at(t, 52))
            };
            denied(c.status(status, at(t, 52)), reason);
            denied(
                c.status(verified(SESSION, at(t, 53)), at(t, 53)),
                MotionDenial::ReconnectRequired,
            );
            denied(
                sample(&mut c, 4, at(t, 54), true, AXES),
                MotionDenial::ReconnectRequired,
            );
            attempts(&c, &[START, MOVE, STOP]);
        }
    }

    #[test]
    fn newly_bound_generation_requires_new_status_arm_and_neutral_release() {
        let t = Instant::now();
        let mut c = ctrl_for(RECONNECT);
        denied(
            c.status(verified(SESSION, t), t),
            MotionDenial::GenerationChanged,
        );
        denied(c.arm(RECONNECT, t), MotionDenial::ReconnectRequired);
        attempts(&c, &[]);

        let mut c = ctrl_for(RECONNECT);
        c.status(verified(RECONNECT, t), t).unwrap();
        denied(sample(&mut c, 1, t, true, AXES), MotionDenial::NotArmed);
        c.arm(RECONNECT, at(t, 1)).unwrap();
        denied(
            sample(&mut c, 2, at(t, 2), true, AXES),
            MotionDenial::NeutralReleaseRequired,
        );
        attempts(&c, &[]);
        sample(&mut c, 3, at(t, 3), false, ZERO).unwrap();
        sample(&mut c, 4, at(t, 4), true, ZERO).unwrap();
        attempts(&c, &[Attempt::Move(RECONNECT, ZERO)]);
    }

    #[test]
    fn authority_conflict_cancels_only_our_stream_without_sending_other_input() {
        for (authority, reason) in [
            (MotionAuthority::Studio, MotionDenial::StudioOwnsControl),
            (MotionAuthority::Remote, MotionDenial::RemoteOwnsControl),
            (MotionAuthority::Agent, MotionDenial::AgentOwnsControl),
            (
                MotionAuthority::Conflicting,
                MotionDenial::AuthorityConflict,
            ),
            (MotionAuthority::Unknown, MotionDenial::AuthorityUnknown),
        ] {
            let (mut c, t) = moving();
            c.transport.owns_stream = false;
            let lost = MotionStatus {
                authority,
                ..verified(SESSION, at(t, 52))
            };
            denied(c.status(lost, at(t, 52)), reason);
            denied(c.arm(SESSION, at(t, 53)), reason);
            denied(sample(&mut c, 4, at(t, 54), true, AXES), reason);
            attempts(&c, &[START, MOVE]);
            assert_eq!(c.transport.cancel_calls, 1);
            c.transport.owns_stream = true;
            c.status(verified(SESSION, at(t, 55)), at(t, 55)).unwrap();
            denied(
                sample(&mut c, 5, at(t, 56), true, AXES),
                MotionDenial::NotArmed,
            );
            attempts(&c, &[START, MOVE]);
        }
    }

    #[test]
    fn authority_conflict_uses_scoped_cancel_and_secondary_error_keeps_the_reason() {
        let (mut c, t) = moving();
        let lost = MotionStatus {
            authority: MotionAuthority::Studio,
            ..verified(SESSION, at(t, 52))
        };
        c.transport.reject_next = true;
        let error = c.status(lost, at(t, 52)).unwrap_err();
        assert_eq!(error.denial().code(), "studio_owns_control");
        assert!(matches!(
            error,
            MotionError::Transport {
                error: "send failed",
                ..
            }
        ));
        attempts(&c, &[START, MOVE, STOP]);
        denied(c.arm(SESSION, at(t, 53)), MotionDenial::TransportFault);
    }

    #[test]
    fn missing_mode_or_old_authority_cannot_be_armed() {
        let t = Instant::now();
        let mut c = ctrl_for(SESSION);
        let missing = MotionStatus {
            walking: None,
            ..verified(SESSION, t)
        };
        denied(c.status(missing, t), MotionDenial::ModeUnknown);
        denied(c.arm(SESSION, t), MotionDenial::ModeUnknown);
        denied(
            c.status(verified(SESSION, t), at(t, 501)),
            MotionDenial::StatusStale,
        );
        attempts(&c, &[]);
    }

    #[test]
    fn status_updates_do_not_hide_expired_input() {
        let (mut c, t) = moving();
        denied(
            c.status(verified(SESSION, at(t, 201)), at(t, 201)),
            MotionDenial::InputStale,
        );
        attempts(&c, &[START, MOVE, STOP]);
    }

    #[test]
    fn dropping_the_interlock_attempts_only_a_scoped_stop() {
        let (c, _) = moving();
        let log = c.transport.attempts.clone();
        drop(c);
        assert_eq!(&**log.borrow(), &[START, MOVE, STOP]);
    }
}
