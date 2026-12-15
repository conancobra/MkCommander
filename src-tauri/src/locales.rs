//! External locale discovery: additional `<name>.json` language files can
//! be dropped into a `locales` folder next to the executable (or into the
//! bundled resources) and are offered in the UI language selector next to
//! the built-in en/de shipped in the frontend assets. Invalid files are
//! ignored by the frontend, which falls back to English.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use tauri::{AppHandle, Manager};

fn valid_locale_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_')
}

fn locale_dirs(app: &AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(resource) = app.path().resource_dir() {
        dirs.push(resource.join("locales"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            dirs.push(parent.join("locales"));
        }
    }
    // Development: project-root locales/ (and src/locales as fallback when
    // the working directory is src-tauri).
    dirs.push(PathBuf::from("locales"));
    dirs.push(PathBuf::from("src").join("locales"));
    dirs
}

#[tauri::command]
pub fn locale_list(app: AppHandle) -> Vec<String> {
    let mut names = BTreeSet::new();
    for dir in locale_dirs(&app) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) {
                if valid_locale_name(stem) {
                    names.insert(stem.to_string());
                }
            }
        }
    }
    names.into_iter().collect()
}

#[tauri::command]
pub fn locale_read(app: AppHandle, name: String) -> Option<String> {
    // English is the fixed shipped base; an external en.json must never
    // override it.
    if !valid_locale_name(&name) || name == "en" {
        return None;
    }
    for dir in locale_dirs(&app) {
        let candidate = dir.join(format!("{name}.json"));
        if let Ok(text) = fs::read_to_string(&candidate) {
            return Some(text);
        }
    }
    None
}

/// Opens the given language file in the user's default editor so it can be
/// translated/edited directly. English (the fixed base language) is
/// protected and refused. If no external copy exists yet, the embedded
/// content sent by the frontend is materialized into the locales folder
/// next to the executable first (so the user edits a real file).
#[tauri::command]
pub fn open_locale_editor(app: AppHandle, name: String, content: Option<String>) -> Result<(), String> {
    if name == "en" {
        return Err("English is the fixed base language and cannot be edited.".to_string());
    }
    if !valid_locale_name(&name) {
        return Err(format!("Invalid language file name: {name}"));
    }
    let dirs = locale_dirs(&app);
    let mut target: Option<PathBuf> = None;
    for dir in &dirs {
        let candidate = dir.join(format!("{name}.json"));
        if candidate.is_file() {
            target = Some(candidate);
            break;
        }
    }
    let path = match target {
        Some(found) => found,
        None => {
            let content = content.ok_or_else(|| format!("Language file not found: {name}.json"))?;
            let dir = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|parent| parent.join("locales")))
                .unwrap_or_else(|| PathBuf::from("locales"));
            fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
            let created = dir.join(format!("{name}.json"));
            fs::write(&created, content).map_err(|error| error.to_string())?;
            created
        }
    };
    crate::shell::open_default(path.to_string_lossy().into_owned())
}
