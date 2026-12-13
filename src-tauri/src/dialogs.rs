//! Native folder/file pickers and small environment helpers.

use std::path::PathBuf;

use tauri_plugin_dialog::DialogExt;

fn to_string(path: tauri_plugin_dialog::FilePath) -> Option<String> {
    path.into_path()
        .ok()
        .map(|value| value.to_string_lossy().to_string())
}

#[tauri::command]
pub fn pick_folder(
    app: tauri::AppHandle,
    title: String,
    default_path: Option<String>,
) -> Option<String> {
    let mut builder = app.dialog().file().set_title(title);
    if let Some(path) = default_path {
        builder = builder.set_directory(path);
    }
    builder.blocking_pick_folder().and_then(to_string)
}

#[tauri::command]
pub fn pick_file(app: tauri::AppHandle, title: String, default_path: Option<String>) -> Option<String> {
    let mut builder = app.dialog().file().set_title(title);
    if let Some(path) = default_path {
        builder = builder.set_directory(path);
    }
    builder.blocking_pick_file().and_then(to_string)
}

#[tauri::command]
pub fn save_file(
    app: tauri::AppHandle,
    title: String,
    file_name: String,
    default_path: Option<String>,
) -> Option<String> {
    let mut builder = app.dialog().file().set_title(title).set_file_name(file_name);
    if let Some(path) = default_path {
        builder = builder.set_directory(path);
    }
    builder.blocking_save_file().and_then(to_string)
}

#[tauri::command]
pub fn home_directory() -> String {
    dirs::home_dir()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("C:\\"))
        .to_string_lossy()
        .to_string()
}

/// Returns an existing `intro.mp4` next to the executable or in the working
/// directory, matching the original application's look-up order.
#[tauri::command]
pub fn intro_video_path() -> Option<String> {
    let mut candidates = Vec::new();
    if let Ok(current) = std::env::current_dir() {
        candidates.push(current.join("intro.mp4"));
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.join("intro.mp4"));
        }
    }
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn file_stamp(path: String) -> Result<(i64, u64), String> {
    let metadata = std::fs::metadata(&path).map_err(|error| error.to_string())?;
    Ok((crate::util::modified_millis(&metadata), metadata.len()))
}
