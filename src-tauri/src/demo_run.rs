//! RoboCup Demo runs only against an app-owned virtual K1. The native session
//! check and the physics incarnation check are independent.
use crate::k1_sim::{Request, Simulator};
use serde::Deserialize;
use serde_json::Value;
use tauri::{Manager, State, WebviewWindow};

#[derive(Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    session_id: String,
    match_epoch: u64,
    player_id: String,
    generation: u64,
}

fn canonical_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

fn check(window: &WebviewWindow, target: &Target) -> Result<(), String> {
    if window.label() != "main" || !target.valid() {
        return Err("Недопустимая цель RoboCup Demo.".into());
    }
    Ok(())
}

impl Target {
    fn valid(&self) -> bool {
        const JS_MAX_INTEGER: u64 = (1 << 53) - 1;
        canonical_uuid(&self.session_id)
            && self.match_epoch <= JS_MAX_INTEGER
            && (1..=JS_MAX_INTEGER).contains(&self.generation)
            && matches!(
                self.player_id.as_str(),
                "blue-1" | "blue-2" | "blue-3" | "red-1" | "red-2" | "red-3"
            )
    }
}

#[tauri::command]
pub async fn demo_run_status(
    window: WebviewWindow,
    sim: State<'_, Simulator>,
    target: Target,
) -> Result<Value, String> {
    check(&window, &target)?;
    let session = target.session_id.clone();
    sim.demo_request(&session, Request::DemoStatus { target })
        .await
}

#[tauri::command]
pub async fn demo_run_start(
    window: WebviewWindow,
    sim: State<'_, Simulator>,
    url: String,
    sha: String,
    target: Target,
) -> Result<Value, String> {
    check(&window, &target)?;
    let app = window.app_handle().clone();
    let revision = sha.clone();
    let source = tauri::async_runtime::spawn_blocking(move || {
        crate::demo_repo::prepared_source_path(&app, &url, &revision)
    })
    .await
    .map_err(|_| "Не удалось проверить подготовленную версию RoboCup Demo.")??;
    if !std::fs::symlink_metadata(source.join("src")).is_ok_and(|entry| entry.is_dir()) {
        return Err("В подготовленной версии RoboCup Demo нет каталога src.".into());
    }
    let session = target.session_id.clone();
    sim.demo_request(
        &session,
        Request::DemoStart {
            target,
            sha,
            source,
        },
    )
    .await
}

#[tauri::command]
pub async fn demo_run_stop(
    window: WebviewWindow,
    sim: State<'_, Simulator>,
    target: Target,
    run_id: String,
) -> Result<Value, String> {
    check(&window, &target)?;
    if !canonical_uuid(&run_id) {
        return Err("Неизвестный запуск RoboCup Demo.".into());
    }
    let session = target.session_id.clone();
    sim.demo_request(&session, Request::DemoStop { target, run_id })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_current_native_sim_target_can_be_described() {
        let mut target = Target {
            session_id: uuid::Uuid::new_v4().to_string(),
            match_epoch: 0,
            player_id: "blue-1".into(),
            generation: 1,
        };
        assert!(target.valid());
        target.generation = 0;
        assert!(!target.valid());
        target.generation = 1;
        target.player_id = "k1-hardware".into();
        assert!(!target.valid());
        assert!(serde_json::from_value::<Request>(json!({"type": "demoStart"})).is_err());
    }
}
