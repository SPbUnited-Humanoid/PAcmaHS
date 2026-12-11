use serde::Deserialize;
use tauri::{
    App, AppHandle, Emitter, Manager, State, Wry,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
};

const PREFIX: &str = "workspace-layout:";
const EVENT: &str = "workspace-layout-action";

pub struct LayoutMenu(Submenu<Wry>);

#[derive(Deserialize)]
pub struct Entry {
    choice: String,
    label: String,
    selected: bool,
}

pub fn install(app: &mut App) -> tauri::Result<()> {
    let menu = Menu::default(app.handle())?;
    let layouts = Submenu::with_id(app, "workspace-layouts", "Раскладки", true)?;
    layouts.append(&MenuItem::new(
        app,
        "Загрузка раскладок…",
        false,
        None::<&str>,
    )?)?;
    menu.insert(&layouts, usize::from(cfg!(target_os = "macos")))?;
    app.set_menu(menu)?;
    app.manage(LayoutMenu(layouts));
    Ok(())
}

pub fn dispatch(app: &AppHandle, id: &str) {
    if let Some(action) = id.strip_prefix(PREFIX) {
        let _ = app.emit_to("main", EVENT, action);
    }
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

#[tauri::command(async)]
pub fn sync_layout_menu(
    app: AppHandle,
    menu: State<'_, LayoutMenu>,
    entries: Vec<Entry>,
    has_saved_selection: bool,
) -> Result<(), String> {
    if entries.len() > 80
        || entries.iter().any(|e| {
            e.label.len() > 360 || e.choice.len() > 380 || !e.choice.starts_with("select:")
        })
    {
        return Err("Invalid workspace layout menu model".to_owned());
    }
    let menu = &menu.0;
    let build = || -> tauri::Result<()> {
        // Prepare new items before touching the visible menu.
        let items: Vec<_> = entries
            .iter()
            .map(|entry| {
                let label = format!(
                    "{}{}",
                    if entry.selected { "✓ " } else { "" },
                    display_label(&entry.label),
                );
                MenuItem::with_id(
                    &app,
                    format!("{PREFIX}{}", entry.choice),
                    label,
                    true,
                    None::<&str>,
                )
            })
            .collect::<tauri::Result<_>>()?;
        let separator = PredefinedMenuItem::separator(&app)?;
        let save = MenuItem::with_id(
            &app,
            format!("{PREFIX}save"),
            "Сохранить как…",
            true,
            None::<&str>,
        )?;
        let update = MenuItem::with_id(
            &app,
            format!("{PREFIX}update"),
            "Обновить раскладку",
            has_saved_selection,
            None::<&str>,
        )?;
        let delete = MenuItem::with_id(
            &app,
            format!("{PREFIX}delete"),
            "Удалить раскладку…",
            has_saved_selection,
            None::<&str>,
        )?;

        for old in menu.items()? {
            menu.remove(&old)?;
        }
        let choices: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = items
            .iter()
            .map(|item| item as &dyn tauri::menu::IsMenuItem<Wry>)
            .collect();
        menu.append_items(&choices)?;
        menu.append_items(&[&separator, &save, &update, &delete])?;
        Ok(())
    };
    build().map_err(|e| e.to_string())
}
