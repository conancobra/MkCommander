//! External locale discovery: additional `<name>.json` language files can
//! be dropped into a `locales` folder next to the executable (or into the
//! bundled resources) and are offered in the UI language selector next to
//! the built-in en/de. The shipped en/de files are also embedded into the
//! binary (include_str!), so locale_read always has a working fallback -
//! important in the packaged MSIX/Store build, where neither the working
//! directory nor a writable install folder can be relied on and the
//! frontend fetch of the asset copy may be unavailable. Invalid external
//! files are ignored by the frontend, which falls back to English.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use tauri::{AppHandle, Manager};

/// Built-in locales, compiled into the binary from the canonical copies in
/// src/locales/ (kept in sync with the project-root locales/ copies by
/// scripts/check-locales.mjs).
const EMBEDDED_EN: &str = include_str!("../../src/locales/en.json");
const EMBEDDED_DE: &str = include_str!("../../src/locales/de.json");
const EMBEDDED_LOCALES: [(&str, &str); 2] = [("en", EMBEDDED_EN), ("de", EMBEDDED_DE)];

fn embedded_locale(name: &str) -> Option<&'static str> {
    EMBEDDED_LOCALES
        .iter()
        .find(|(locale, _)| *locale == name)
        .map(|(_, content)| *content)
}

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
        // Bundle resources may also land flattened in the resource root
        // depending on the installer (NSIS/MSI/MSIX), so look there too.
        dirs.push(resource);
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
    let mut names: BTreeSet<String> = EMBEDDED_LOCALES
        .iter()
        .map(|(name, _)| name.to_string())
        .collect();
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
    if !valid_locale_name(&name) {
        return None;
    }
    // English is the fixed shipped base; an external en.json must never
    // override it. Serve the copy embedded in the binary so the frontend
    // fallback chain always ends at real English text, never at raw keys -
    // even when the asset fetch is unavailable (Store/MSIX build).
    if name == "en" {
        return Some(EMBEDDED_EN.to_string());
    }
    // User-supplied files (next to the exe, resources, dev folders) win
    // over the embedded copy so edited translations take effect.
    for dir in locale_dirs(&app) {
        let candidate = dir.join(format!("{name}.json"));
        if let Ok(text) = fs::read_to_string(&candidate) {
            return Some(text);
        }
    }
    embedded_locale(&name).map(|content| content.to_string())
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
            // The frontend may not be able to fetch the asset copy (Store
            // build); the embedded copy is the materialization source then.
            let content = content
                .or_else(|| embedded_locale(&name).map(|embedded| embedded.to_string()))
                .ok_or_else(|| format!("Language file not found: {name}.json"))?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn embedded_locales_cover_en_and_de() {
        let en = embedded_locale("en").expect("embedded en.json");
        let de = embedded_locale("de").expect("embedded de.json");
        assert!(en.contains("\"menu.file\""));
        assert!(de.contains("\"menu.file\""));
        assert!(embedded_locale("fr").is_none());
    }

    #[test]
    fn embedded_locales_have_the_same_keys() {
        let en: HashMap<String, String> =
            serde_json::from_str(EMBEDDED_EN).expect("embedded en.json must be valid JSON");
        let de: HashMap<String, String> =
            serde_json::from_str(EMBEDDED_DE).expect("embedded de.json must be valid JSON");
        assert!(!en.is_empty());
        let en_keys: BTreeSet<&String> = en.keys().collect();
        let de_keys: BTreeSet<&String> = de.keys().collect();
        assert_eq!(en_keys, de_keys);
        // Spot-check the keys that must never degrade to raw key names.
        assert_eq!(en.get("menu.file").map(String::as_str), Some("<u>F</u>ile"));
        assert_eq!(de.get("menu.file").map(String::as_str), Some("<u>D</u>atei"));
    }
}
