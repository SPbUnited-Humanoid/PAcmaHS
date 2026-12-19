use serde::Deserialize;
use tauri::{
    App, AppHandle, Emitter, Manager, State, Wry,
    menu::{AboutMetadata, CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
};

const PREFIX: &str = "workspace-layout:";
const EVENT: &str = "workspace-layout-action";
const PANEL_IDS: &[&str] = &[
    "k1control",
    "simulator",
    "behavior",
    "motors",
    "joints",
    "camera",
    "motion",
    "head",
    "battery",
    "temperatures",
    "audio",
    "robocup",
];

pub struct LayoutMenu {
    layouts: Submenu<Wry>,
    demo: CheckMenuItem<Wry>,
}
const DOCS: &str = "https://github.com/SPbUnited-Humanoid/PAcmaHS/tree/main/docs";
const ISSUES: &str = "https://github.com/SPbUnited-Humanoid/PAcmaHS/issues";

#[derive(Deserialize)]
pub struct Entry {
    choice: String,
    label: String,
    selected: bool,
}

#[derive(Deserialize)]
pub struct PanelEntry {
    id: String,
    label: String,
    opened: bool,
    #[serde(default)]
    unavailable: bool,
}

pub fn install(app: &mut App) -> tauri::Result<()> {
    let version = app.package_info().version.to_string();
    let version_line = MenuItem::with_id(
        app,
        "app-version",
        format!("Версия {version}"),
        false,
        None::<&str>,
    )?;
    let about = PredefinedMenuItem::about(
        app,
        Some("О PAcmaHS"),
        Some(AboutMetadata {
            name: Some("PAcmaHS".into()),
            version: Some(version),
            ..Default::default()
        }),
    )?;
    let update = MenuItem::with_id(
        app,
        crate::app_update::CHECK_MENU,
        "Проверить обновления…",
        true,
        None::<&str>,
    )?;
    let appearance = action(app.handle(), "appearance", "Оформление…", true)?;
    let quit = MenuItem::with_id(app, "app-quit", "Выход", true, Some("CmdOrCtrl+Q"))?;
    let separator = PredefinedMenuItem::separator(app)?;
    let product = Submenu::with_items(
        app,
        "PAcmaHS",
        true,
        &[
            &version_line,
            &about,
            &separator,
            &appearance,
            &update,
            &quit,
        ],
    )?;
    let robot = Submenu::new(app, "Робот", true)?;
    robot.append(&action(app.handle(), "connection", "Подключение…", true)?)?;
    let demo = CheckMenuItem::with_id(
        app,
        format!("{PREFIX}demo"),
        "Демо-режим",
        true,
        false,
        None::<&str>,
    )?;
    robot.append(&demo)?;
    let layouts = Submenu::with_id(app, "workspace-layouts", "Раскладки", true)?;
    layouts.append(&MenuItem::new(
        app,
        "Загрузка раскладок…",
        false,
        None::<&str>,
    )?)?;
    let docs = MenuItem::with_id(app, "help-docs", "Документация", true, None::<&str>)?;
    let issues = MenuItem::with_id(
        app,
        "help-issues",
        "Сообщить о проблеме",
        true,
        None::<&str>,
    )?;
    let help = Submenu::with_items(app, "Справка", true, &[&docs, &issues])?;
    app.set_menu(Menu::with_items(app, &[&product, &robot, &layouts, &help])?)?;
    app.manage(LayoutMenu { layouts, demo });
    Ok(())
}

pub fn dispatch(app: &AppHandle, id: &str) {
    if let Some(action) = id.strip_prefix(PREFIX) {
        let _ = app.emit_to("main", EVENT, action);
        return;
    }
    let url = match id {
        "app-quit" => {
            app.exit(0);
            return;
        }
        "help-docs" => DOCS,
        "help-issues" => ISSUES,
        _ => return,
    };
    if tauri_plugin_opener::open_url(url, None::<&str>).is_err() {
        let _ = app.emit_to("main", EVENT, "link-error");
    }
}

fn action(app: &AppHandle, id: &str, title: &str, enabled: bool) -> tauri::Result<MenuItem<Wry>> {
    MenuItem::with_id(app, format!("{PREFIX}{id}"), title, enabled, None::<&str>)
}

fn display_label(label: &str) -> String {
    let text: String = label
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if cfg!(target_os = "windows") {
        text.replace('&', "&&")
    } else {
        text
    }
}

fn validate_layout_menu(entries: &[Entry], panels: &[PanelEntry]) -> Result<(), &'static str> {
    if entries.len() > 80
        || panels.len() > PANEL_IDS.len()
        || entries.iter().any(|e| {
            e.label.len() > 360
                || e.choice.len() > 380
                || !(e.choice == "select:current"
                    || e.choice.starts_with("select:p:")
                    || e.choice.starts_with("select:s:"))
        })
        || panels
            .iter()
            .any(|p| p.label.len() > 120 || !PANEL_IDS.contains(&p.id.as_str()))
    {
        return Err("Invalid workspace layout menu model");
    }
    Ok(())
}

#[tauri::command(async)]
pub fn sync_layout_menu(
    app: AppHandle,
    menu: State<'_, LayoutMenu>,
    entries: Vec<Entry>,
    has_saved_selection: bool,
    panels: Vec<PanelEntry>,
    demo: bool,
    transient: bool,
) -> Result<(), String> {
    validate_layout_menu(&entries, &panels)?;
    let build = || -> tauri::Result<()> {
        let ready = Submenu::new(&app, "Готовые", true)?;
        let saved = Submenu::new(
            &app,
            "Мои",
            entries.iter().any(|e| e.choice.starts_with("select:s:")),
        )?;
        let add = Submenu::new(&app, "Добавить панель", !panels.is_empty())?;
        let backup = Submenu::new(&app, "Импорт и экспорт", true)?;
        let mut current = None;
        for entry in &entries {
            let item = CheckMenuItem::with_id(
                &app,
                format!("{PREFIX}{}", entry.choice),
                display_label(&entry.label),
                true,
                entry.selected,
                None::<&str>,
            )?;
            if entry.choice == "select:current" {
                current = Some(item);
            } else if entry.choice.starts_with("select:p:") {
                ready.append(&item)?;
            } else {
                saved.append(&item)?;
            }
        }
        for panel in &panels {
            if panel.unavailable {
                add.append(&action(
                    &app,
                    &format!("add:{}", panel.id),
                    &format!("× {}", display_label(&panel.label)),
                    false,
                )?)?;
                continue;
            }
            add.append(&CheckMenuItem::with_id(
                &app,
                format!("{PREFIX}add:{}", panel.id),
                display_label(&panel.label),
                !panel.opened,
                panel.opened,
                None::<&str>,
            )?)?;
        }
        backup.append_items(&[
            &action(&app, "import", "Импортировать JSON…", !transient)?,
            &action(&app, "export", "Экспортировать JSON…", true)?,
        ])?;
        let separator = PredefinedMenuItem::separator(&app)?;
        let save = action(&app, "save", "Сохранить как…", !transient)?;
        let update = action(
            &app,
            "update",
            "Обновить текущую",
            has_saved_selection && !transient,
        )?;
        let delete = action(
            &app,
            "delete",
            "Удалить сохранённую…",
            has_saved_selection && !transient,
        )?;
        let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![
            &ready, &saved, &add, &separator, &save, &update, &delete, &backup,
        ];
        if let Some(current) = current.as_ref() {
            items.insert(0, current);
        }
        for old in menu.layouts.items()? {
            menu.layouts.remove(&old)?;
        }
        menu.layouts.append_items(&items)?;
        menu.demo.set_checked(demo)?;
        Ok(())
    };
    build().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_accepts_k1_control_in_the_full_workspace() {
        let entries = [Entry {
            choice: "select:p:0".into(),
            label: "Booster Studio".into(),
            selected: true,
        }];
        let mut panels: Vec<_> = [
            "k1control",
            "behavior",
            "motors",
            "joints",
            "camera",
            "motion",
            "head",
            "battery",
            "temperatures",
            "audio",
        ]
        .into_iter()
        .map(|id| PanelEntry {
            id: id.into(),
            label: id.into(),
            opened: false,
            unavailable: false,
        })
        .collect();
        assert_eq!(validate_layout_menu(&entries, &panels), Ok(()));

        panels.push(PanelEntry {
            id: "simulator".into(),
            label: "Поле симулятора".into(),
            opened: true,
            unavailable: false,
        });
        assert_eq!(validate_layout_menu(&entries, &panels), Ok(()));
    }
}
