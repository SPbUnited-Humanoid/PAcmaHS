use super::{
    FieldRequest, MatchConfig, MatchFormat, OFFLINE, REQUEST_TIMEOUT, Request, Simulator, Status,
    WorkingGroup, scene,
};
use crate::automation_api::protocol::{Action, Error, Format};
use serde_json::{Value, json};

impl Simulator {
    pub(crate) fn automation_status(&self) -> Value {
        automation_status(&self.status())
    }

    pub(crate) fn automation_start(&self, format: Format) -> Value {
        let config = match format {
            Format::Solo => MatchConfig::default(),
            Format::Duel => MatchConfig {
                format: MatchFormat::Duel,
                working: WorkingGroup::All,
            },
            Format::Teams => MatchConfig {
                format: MatchFormat::Teams,
                working: WorkingGroup::All,
            },
        };
        // A missing image must be prepared explicitly in the normal UI.
        automation_status(&self.start(false, config))
    }

    pub(crate) fn automation_stop(&self, session_id: &str) -> Result<Value, Error> {
        let mut slot = self.worker.try_write().map_err(|_| Error::BUSY)?;
        scene::check_request("main", Some(session_id), &self.status())
            .map_err(|_| Error::STALE_CONTEXT)?;
        Ok(automation_status(&self.stop_worker(&mut slot)))
    }

    pub(crate) async fn automation_request(
        &self,
        id: &str,
        command: Option<(u64, Action)>,
    ) -> Result<Value, Error> {
        let (action, match_epoch) = match command {
            Some((epoch, Action::Pause {})) => (Request::SetPaused { paused: true }, Some(epoch)),
            Some((epoch, Action::Resume {})) => (Request::SetPaused { paused: false }, Some(epoch)),
            Some((epoch, Action::Step {})) => (Request::Step {}, Some(epoch)),
            Some((epoch, Action::ResetMatch {})) => (Request::ResetMatch {}, Some(epoch)),
            Some((epoch, Action::Speed { percent })) => (
                Request::SetSpeed {
                    speed: f64::from(percent) / 100.,
                },
                Some(epoch),
            ),
            Some((epoch, Action::Preset { id })) => {
                (Request::ApplyPreset { id: id.id().into() }, Some(epoch))
            }
            None => (Request::Snapshot {}, None),
        };
        let request = FieldRequest {
            action,
            match_epoch,
            expected_generation: None,
        };
        scene::check_request("main", Some(id), &self.status()).map_err(|_| Error::STALE_CONTEXT)?;
        // Slot selection is session-guarded; matchEpoch is checked atomically
        // inside the physical simulation, not by inspecting a stale snapshot.
        let result = self.enqueue("main", Some(id), request).map_err(|error| {
            if error == scene::ENDED || error == OFFLINE {
                Error::STALE_CONTEXT
            } else {
                Error::BUSY
            }
        })?;
        let response = tokio::time::timeout(REQUEST_TIMEOUT, result)
            .await
            .map_err(|_| Error::OUTCOME_UNKNOWN)?
            .map_err(|_| Error::OUTCOME_UNKNOWN)?;
        let reply = response.map_err(|error| {
            if error == "Simulation match changed; refresh the scene" {
                Error::STALE_CONTEXT
            } else if error == "Симулятор не ответил вовремя." {
                Error::OUTCOME_UNKNOWN
            } else {
                Error::SIMULATOR_REJECTED
            }
        })?;
        if scene::check_request("main", Some(id), &self.status()).is_err() {
            return Err(Error::OUTCOME_UNKNOWN);
        }
        Ok(reply)
    }
}

fn automation_status(status: &Status) -> Value {
    json!({
        "phase": status.phase,
        "sessionId": status.session_id,
        "needsBuild": status.needs_build,
        "readOnly": status.read_only,
    })
}

#[cfg(test)]
mod tests {
    use super::super::Phase;
    use super::*;

    #[tokio::test]
    async fn stale_session_has_no_route_to_the_worker() {
        let simulator = Simulator::default();
        let id = uuid::Uuid::new_v4().to_string();
        let mut status = simulator.state.lock().unwrap();
        status.phase = Phase::Running;
        status.session_id = Some(id.clone());
        drop(status);

        let other = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            simulator
                .automation_request(&other, Some((8, Action::Step {})))
                .await,
            Err(Error::STALE_CONTEXT)
        );
        assert_eq!(simulator.automation_stop(&other), Err(Error::STALE_CONTEXT));
        assert_eq!(simulator.automation_status()["sessionId"], id);
    }
}
