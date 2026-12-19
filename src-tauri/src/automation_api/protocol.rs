use serde::Deserialize;
use serde_json::{Value, json};

pub const VERSION: u32 = 1;
pub const MAX_REQUEST_BYTES: usize = 8192;
pub const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    version: u32,
    token: String,
    operation: Operation,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Operation {
    #[serde(rename = "app.info")]
    Info {},
    #[serde(rename = "app.snapshot")]
    Snapshot {},
    #[serde(rename = "app.focus")]
    Focus {},
    #[serde(rename = "sim.start")]
    Start { format: Format },
    #[serde(rename = "sim.stop")]
    Stop { session_id: String },
    #[serde(rename = "sim.match")]
    Match { session_id: String },
    #[serde(rename = "sim.open3d")]
    Open3d { session_id: String },
    #[serde(rename = "sim.action")]
    SimAction {
        session_id: String,
        match_epoch: u64,
        action: Action,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Format {
    Solo,
    Duel,
    Teams,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Pause {},
    Resume {},
    Step {},
    ResetMatch {},
    Speed { percent: u16 },
    Preset { id: Preset },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Preset {
    Attack,
    Defense,
    Kickoff,
    BlueAttack,
}

impl Preset {
    pub fn id(&self) -> &'static str {
        match self {
            Self::Attack => "attack",
            Self::Defense => "defense",
            Self::Kickoff => "kickoff",
            Self::BlueAttack => "blue-attack",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Error(&'static str);

impl Error {
    pub const INVALID_REQUEST: Self = Self("invalid_request");
    pub const UNAUTHORIZED: Self = Self("unauthorized");
    pub const UNSUPPORTED_VERSION: Self = Self("unsupported_version");
    pub const STALE_CONTEXT: Self = Self("stale_context");
    pub const UNAVAILABLE: Self = Self("unavailable");
    pub const SIMULATOR_REJECTED: Self = Self("simulator_rejected");
    pub const TOO_LARGE: Self = Self("too_large");
    pub const BUSY: Self = Self("busy");
    pub const OUTCOME_UNKNOWN: Self = Self("outcome_unknown");

    pub fn reply(self) -> Value {
        json!({"version": VERSION, "ok": false, "error": {"code": self.0}})
    }
}

fn secrets_match(presented: &str, expected: &str) -> bool {
    if presented.len() != expected.len() {
        return false;
    }
    // The local filesystem is the first authorization boundary. Compare the
    // full fixed-length, per-launch bearer as a second boundary.
    presented
        .bytes()
        .zip(expected.bytes())
        .fold(0, |diff, (a, b)| diff | std::hint::black_box(a ^ b))
        == 0
}

pub fn dispatch(
    input: &[u8],
    token: &str,
    run: impl FnOnce(Operation) -> Result<Value, Error>,
) -> Value {
    // Authenticate before exposing whether a route or version exists.
    #[derive(Deserialize)]
    struct Credentials {
        token: String,
    }
    if !serde_json::from_slice::<Credentials>(input)
        .is_ok_and(|auth| secrets_match(&auth.token, token))
    {
        return Error::UNAUTHORIZED.reply();
    }
    let request = match serde_json::from_slice::<Envelope>(input) {
        Ok(request) => request,
        Err(_) => return Error::INVALID_REQUEST.reply(),
    };
    if request.version != VERSION {
        return Error::UNSUPPORTED_VERSION.reply();
    }
    if !secrets_match(&request.token, token) {
        return Error::UNAUTHORIZED.reply();
    }
    let validate_session =
        |session: &str| uuid::Uuid::parse_str(session).is_ok_and(|id| id.to_string() == session);
    match &request.operation {
        Operation::Match { session_id }
        | Operation::Open3d { session_id }
        | Operation::Stop { session_id } => {
            if !validate_session(session_id) {
                return Error::INVALID_REQUEST.reply();
            }
        }
        Operation::SimAction {
            session_id,
            match_epoch,
            action,
        } => {
            let speed_valid = !matches!(
                action, Action::Speed { percent } if !matches!(percent, 25 | 50 | 100 | 150 | 200)
            );
            if !validate_session(session_id) || *match_epoch > (1 << 53) - 1 || !speed_valid {
                return Error::INVALID_REQUEST.reply();
            }
        }
        _ => {}
    }
    match run(request.operation) {
        Ok(result) => json!({"version": VERSION, "ok": true, "result": result}),
        Err(error) => error.reply(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const TOKEN: &str = "per-launch";
    const SESSION: &str = "3b091ebc-5f37-4f2e-9f4f-464696572c69";

    #[test]
    fn only_a_current_bearer_dispatches_a_strict_application_operation() {
        let called = Cell::new(0);
        let run = |op| {
            assert!(matches!(op, Operation::Info {}));
            called.set(called.get() + 1);
            Ok(json!({}))
        };
        let request = br#"{"version":1,"token":"per-launch","operation":{"op":"app.info"}}"#;
        assert_eq!(dispatch(request, TOKEN, run)["ok"], true);
        let unauthorized = [
            r#"{"version":1,"token":"old-launch","operation":{"op":"app.info"}}"#,
            r#"{"version":1,"operation":{"op":"app.info"}}"#,
            r#"{"version":1,"token":"per-launch","token":"old-launch","operation":{"op":"app.info"}}"#,
        ];
        for request in unauthorized {
            assert_eq!(
                dispatch(request.as_bytes(), TOKEN, run)["error"]["code"],
                "unauthorized"
            );
        }
        let invalid = [
            r#"{"version":1,"token":"per-launch","operation":{"op":"app.info","extra":false}}"#,
            r#"{"version":1,"token":"per-launch","operation":{"op":"robot.move"}}"#,
            r#"{"version":1,"token":"per-launch","operation":{"op":"app.shell","args":["ls"]}}"#,
        ];
        for request in invalid {
            assert_eq!(
                dispatch(request.as_bytes(), TOKEN, run)["error"]["code"],
                "invalid_request"
            );
        }
        assert_eq!(called.get(), 1);
    }

    #[test]
    fn simulator_edits_require_session_and_epoch_and_reject_raw_commands() {
        let run = |op| match op {
            Operation::SimAction {
                session_id,
                match_epoch: 7,
                action: Action::Step {},
            } => {
                assert_eq!(session_id, SESSION);
                Err(Error::STALE_CONTEXT)
            }
            _ => panic!("unexpected dispatch"),
        };
        let valid = json!({
            "version": 1, "token": TOKEN, "operation": {"op": "sim.action",
            "sessionId": SESSION, "matchEpoch": 7, "action": {"type": "step"}}
        });
        assert_eq!(
            dispatch(&serde_json::to_vec(&valid).unwrap(), TOKEN, run)["error"]["code"],
            "stale_context"
        );
        let bad = [
            ("sessionId", json!("")),
            ("matchEpoch", Value::Null),
            ("matchEpoch", json!(1_u64 << 53)),
            ("action", json!({"type": "speed", "percent": 300})),
            ("action", json!({"type": "step", "force": true})),
            ("action", json!({"type": "preset", "id": "other"})),
            ("action", json!({"type": "execute", "args": "raw"})),
        ];
        for (field, value) in bad {
            let mut input = valid.clone();
            input["operation"][field] = value;
            assert_eq!(
                dispatch(&serde_json::to_vec(&input).unwrap(), TOKEN, run)["error"]["code"],
                "invalid_request"
            );
        }
    }
}
