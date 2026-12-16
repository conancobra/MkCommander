//! Persisted settings and connection profiles.
//!
//! Settings live in the user's application config directory as JSON. Passwords
//! are encrypted with the Windows Data Protection API (DPAPI) before they are
//! written, which is a deliberate improvement over the Java version that kept
//! them in plain text.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::PathBuf;

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::state::AppState;

fn default_show_hidden() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct DirectorySettings {
    pub left: String,
    pub right: String,
    pub drives: BTreeMap<String, String>,
    pub sort_column: String,
    pub sort_direction: String,
    /// Whether hidden files are shown. Existing settings files without the
    /// field keep the historical default (shown) via `default_show_hidden`.
    #[serde(default = "default_show_hidden")]
    pub show_hidden: bool,
}

impl Default for DirectorySettings {
    fn default() -> Self {
        Self {
            left: String::new(),
            right: String::new(),
            drives: BTreeMap::new(),
            sort_column: String::new(),
            sort_direction: String::new(),
            show_hidden: true,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct WindowSettings {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

impl Default for WindowSettings {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 780.0,
            maximized: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct ConnectionProfile {
    pub name: String,
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub directory: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct LastConnection {
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub directory: String,
    pub pane: String,
}

/// A user-added favorite (local file or folder path) shown by the
/// Favorites dialog (Tools menu / context menu "Add to favorites").
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct FavoriteEntry {
    pub name: String,
    pub path: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Settings {
    pub directories: DirectorySettings,
    pub window: WindowSettings,
    pub profiles: Vec<ConnectionProfile>,
    pub last_connection: Option<LastConnection>,
    /// Selected UI language (locale file stem, e.g. "en"/"de"); empty
    /// means the default "en". Missing in older settings files.
    pub language: String,
    /// Context-menu favorites (local paths). Missing in older settings
    /// files defaults to an empty list.
    pub favorites: Vec<FavoriteEntry>,
}

pub fn settings_path() -> PathBuf {
    let base = dirs::config_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("MkCommander").join("settings.json")
}

pub fn load() -> Settings {
    let path = settings_path();
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return Settings::default(),
    };
    let mut value: serde_json::Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => return Settings::default(),
    };
    decrypt_passwords(&mut value);
    serde_json::from_value(value).unwrap_or_default()
}

pub fn save(settings: &Settings) -> io::Result<()> {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut value = serde_json::to_value(settings).map_err(io::Error::other)?;
    encrypt_passwords(&mut value);
    let text = serde_json::to_string_pretty(&value).map_err(io::Error::other)?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, text)?;
    fs::rename(&temporary, &path)?;
    Ok(())
}

fn array_field_mut<'a>(
    value: &'a mut serde_json::Value,
    key: &str,
) -> Option<&'a mut Vec<serde_json::Value>> {
    value.get_mut(key).and_then(|item| item.as_array_mut())
}

fn for_each_password_mut(value: &mut serde_json::Value, mut action: impl FnMut(&mut String)) {
    if let Some(profiles) = array_field_mut(value, "profiles") {
        for profile in profiles {
            if let Some(password) = profile.get_mut("password").and_then(|item| item.as_str().map(str::to_string)) {
                let mut owned = password;
                action(&mut owned);
                profile["password"] = serde_json::Value::String(owned);
            }
        }
    }
    if let Some(connection) = value.get_mut("last_connection") {
        if !connection.is_null() {
            if let Some(password) = connection.get_mut("password").and_then(|item| item.as_str().map(str::to_string)) {
                let mut owned = password;
                action(&mut owned);
                connection["password"] = serde_json::Value::String(owned);
            }
        }
    }
}

fn encrypt_passwords(value: &mut serde_json::Value) {
    for_each_password_mut(value, |password| {
        if !password.is_empty() {
            *password = protect(password);
        }
    });
}

fn decrypt_passwords(value: &mut serde_json::Value) {
    for_each_password_mut(value, |password| {
        if !password.is_empty() {
            *password = unprotect(password);
        }
    });
}

const DPAPI_PREFIX: &str = "dpapi:";
const PLAIN_PREFIX: &str = "plain:";

fn protect(plain: &str) -> String {
    match dpapi_protect(plain.as_bytes()) {
        Some(bytes) => format!(
            "{DPAPI_PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ),
        None => format!("{PLAIN_PREFIX}{plain}"),
    }
}

fn unprotect(stored: &str) -> String {
    if let Some(encoded) = stored.strip_prefix(DPAPI_PREFIX) {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) {
            if let Some(plain) = dpapi_unprotect(&bytes) {
                return String::from_utf8_lossy(&plain).to_string();
            }
        }
        return String::new();
    }
    stored
        .strip_prefix(PLAIN_PREFIX)
        .unwrap_or(stored)
        .to_string()
}

#[cfg(windows)]
fn dpapi_protect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows_sys::Win32::Foundation::LocalFree;

    unsafe {
        let mut input = data.to_vec();
        let input_blob = CRYPT_INTEGER_BLOB {
            cbData: input.len() as u32,
            pbData: input.as_mut_ptr(),
        };
        let mut output_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = CryptProtectData(
            &input_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output_blob,
        );
        if ok == 0 || output_blob.pbData.is_null() {
            return None;
        }
        let result =
            std::slice::from_raw_parts(output_blob.pbData, output_blob.cbData as usize).to_vec();
        LocalFree(output_blob.pbData as *mut core::ffi::c_void);
        Some(result)
    }
}

#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows_sys::Win32::Foundation::LocalFree;

    unsafe {
        let mut input = data.to_vec();
        let input_blob = CRYPT_INTEGER_BLOB {
            cbData: input.len() as u32,
            pbData: input.as_mut_ptr(),
        };
        let mut output_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = CryptUnprotectData(
            &input_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output_blob,
        );
        if ok == 0 || output_blob.pbData.is_null() {
            return None;
        }
        let result =
            std::slice::from_raw_parts(output_blob.pbData, output_blob.cbData as usize).to_vec();
        LocalFree(output_blob.pbData as *mut core::ffi::c_void);
        Some(result)
    }
}

#[cfg(not(windows))]
fn dpapi_protect(_data: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
fn dpapi_unprotect(_data: &[u8]) -> Option<Vec<u8>> {
    None
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn language_save(state: State<'_, AppState>, language: String) -> Result<(), String> {
    let mut guard = state.settings.lock().unwrap();
    guard.language = language;
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn settings_set(state: State<'_, AppState>, settings: Settings) -> Result<(), String> {
    let mut guard = state.settings.lock().unwrap();
    *guard = settings.clone();
    drop(guard);
    save(&settings).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn profile_save(state: State<'_, AppState>, profile: ConnectionProfile) -> Result<(), String> {
    let mut guard = state.settings.lock().unwrap();
    match guard
        .profiles
        .iter_mut()
        .find(|item| item.name.eq_ignore_ascii_case(&profile.name))
    {
        Some(existing) => *existing = profile,
        None => guard.profiles.push(profile),
    }
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn profile_delete(state: State<'_, AppState>, name: String) -> Result<(), String> {
    let mut guard = state.settings.lock().unwrap();
    guard.profiles.retain(|item| !item.name.eq_ignore_ascii_case(&name));
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())
}

/// Adds a favorite (deduplicated by path, case-insensitive) and returns
/// the updated list.
#[tauri::command]
pub fn favorite_add(
    state: State<'_, AppState>,
    path: String,
    name: String,
) -> Result<Vec<FavoriteEntry>, String> {
    let mut guard = state.settings.lock().unwrap();
    if !guard.favorites.iter().any(|favorite| favorite.path.eq_ignore_ascii_case(&path)) {
        guard.favorites.push(FavoriteEntry { name, path });
    }
    let result = guard.favorites.clone();
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())?;
    Ok(result)
}

/// Removes a favorite by path and returns the updated list.
#[tauri::command]
pub fn favorite_remove(state: State<'_, AppState>, path: String) -> Result<Vec<FavoriteEntry>, String> {
    let mut guard = state.settings.lock().unwrap();
    guard
        .favorites
        .retain(|favorite| !favorite.path.eq_ignore_ascii_case(&path));
    let result = guard.favorites.clone();
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())?;
    Ok(result)
}

#[tauri::command]
pub fn last_connection_get(state: State<'_, AppState>) -> Option<LastConnection> {
    state.settings.lock().unwrap().last_connection.clone()
}

#[tauri::command]
pub fn last_connection_save(
    state: State<'_, AppState>,
    connection: LastConnection,
) -> Result<(), String> {
    let mut guard = state.settings.lock().unwrap();
    guard.last_connection = Some(connection);
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn directories_save(
    state: State<'_, AppState>,
    left: String,
    right: String,
    drives: BTreeMap<String, String>,
    sort_column: String,
    sort_direction: String,
    show_hidden: bool,
) -> Result<(), String> {
    let mut guard = state.settings.lock().unwrap();
    guard.directories = DirectorySettings {
        left,
        right,
        drives,
        sort_column,
        sort_direction,
        show_hidden,
    };
    let snapshot = guard.clone();
    drop(guard);
    save(&snapshot).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_settings_json() {
        let mut settings = Settings::default();
        settings.profiles.push(ConnectionProfile {
            name: "Test".into(),
            protocol: "SFTP".into(),
            host: "example.test".into(),
            port: 22,
            username: "user".into(),
            password: "secret".into(),
            directory: "/".into(),
        });
        let mut value = serde_json::to_value(&settings).unwrap();
        encrypt_passwords(&mut value);
        let text = serde_json::to_string(&value).unwrap();
        assert!(!text.contains("secret"));
        let mut decoded: serde_json::Value = serde_json::from_str(&text).unwrap();
        decrypt_passwords(&mut decoded);
        let decoded: Settings = serde_json::from_value(decoded).unwrap();
        assert_eq!(decoded.profiles[0].password, "secret");
    }

    #[test]
    fn show_hidden_defaults_to_true_and_round_trips() {
        // Settings files written before the field existed must not suddenly
        // hide files: a missing field deserializes to the historical default.
        let legacy: DirectorySettings = serde_json::from_str("{}").unwrap();
        assert!(legacy.show_hidden);
        assert!(DirectorySettings::default().show_hidden);

        let mut settings = Settings::default();
        settings.directories.show_hidden = false;
        let decoded: Settings =
            serde_json::from_value(serde_json::to_value(&settings).unwrap()).unwrap();
        assert!(!decoded.directories.show_hidden);
    }

    #[test]
    fn favorites_default_to_empty_and_round_trip() {
        let legacy: Settings = serde_json::from_str("{}").unwrap();
        assert!(legacy.favorites.is_empty());
        let mut settings = Settings::default();
        settings.favorites.push(FavoriteEntry {
            name: "Docs".into(),
            path: "C:\\Docs".into(),
        });
        let decoded: Settings =
            serde_json::from_value(serde_json::to_value(&settings).unwrap()).unwrap();
        assert_eq!(decoded.favorites.len(), 1);
        assert_eq!(decoded.favorites[0].path, "C:\\Docs");
    }
}
