//! Local file listing and file operations.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{Local, TimeZone};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::util;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EntryDto {
    pub path: Option<String>,
    pub name: String,
    pub directory: bool,
    pub size: u64,
    pub modified_ms: i64,
    pub modified: String,
    pub extension: String,
    pub base_name: String,
    pub hidden: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveDto {
    pub root: String,
    pub label: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PropertiesDto {
    pub name: String,
    pub path: String,
    pub directory: bool,
    pub size: u64,
    pub modified: String,
    pub readonly: bool,
    pub hidden: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub current: String,
    pub index: usize,
    pub total: usize,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub finished: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferResult {
    pub completed: usize,
    pub errors: Vec<String>,
}

fn format_timestamp(millis: i64) -> String {
    match Local.timestamp_millis_opt(millis) {
        chrono::LocalResult::Single(time) => time.format("%Y-%m-%d %H:%M").to_string(),
        _ => "—".to_string(),
    }
}

pub fn entry_from_path(path: &Path) -> Option<EntryDto> {
    let metadata = fs::metadata(path).ok()?;
    let name = util::file_name(path);
    let directory = metadata.is_dir();
    let modified_ms = util::modified_millis(&metadata);
    Some(EntryDto {
        path: Some(path.to_string_lossy().to_string()),
        name: name.clone(),
        directory,
        size: if directory { 0 } else { metadata.len() },
        modified_ms,
        modified: if modified_ms > 0 {
            format_timestamp(modified_ms)
        } else {
            "—".to_string()
        },
        extension: if directory {
            String::new()
        } else {
            util::extension(&name)
        },
        base_name: if directory {
            name
        } else {
            util::base_name(&name)
        },
        hidden: util::is_hidden(path),
    })
}

#[tauri::command]
pub fn list_local(path: String, show_hidden: bool) -> Result<Vec<EntryDto>, String> {
    let directory = PathBuf::from(&path);
    if !directory.is_dir() {
        return Err(format!("Directory does not exist: {path}"));
    }
    let mut entries = Vec::new();
    let read = fs::read_dir(&directory).map_err(|error| error.to_string())?;
    for item in read.flatten() {
        let item_path = item.path();
        if !show_hidden && util::is_hidden(&item_path) {
            continue;
        }
        if let Some(entry) = entry_from_path(&item_path) {
            entries.push(entry);
        }
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

#[cfg(windows)]
fn volume_label(root: &str) -> String {
    use windows_sys::Win32::Storage::FileSystem::GetVolumeInformationW;
    let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let mut label = [0u16; 256];
    let mut serial = 0u32;
    let mut max_component = 0u32;
    let mut flags = 0u32;
    let mut file_system = [0u16; 64];
    let ok = unsafe {
        GetVolumeInformationW(
            wide.as_ptr(),
            label.as_mut_ptr(),
            label.len() as u32,
            &mut serial,
            &mut max_component,
            &mut flags,
            file_system.as_mut_ptr(),
            file_system.len() as u32,
        )
    };
    if ok == 0 {
        return String::new();
    }
    let end = label.iter().position(|value| *value == 0).unwrap_or(label.len());
    String::from_utf16_lossy(&label[..end]).trim().to_string()
}

#[cfg(not(windows))]
fn volume_label(_root: &str) -> String {
    String::new()
}

#[tauri::command]
pub fn list_drives() -> Vec<DriveDto> {
    let mut drives = Vec::new();
    #[cfg(windows)]
    {
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if Path::new(&root).exists() {
                let label = volume_label(&root);
                let display = if label.is_empty() {
                    root.clone()
                } else {
                    format!("{root} — {label}")
                };
                drives.push(DriveDto { root, label: display });
            }
        }
    }
    #[cfg(not(windows))]
    {
        drives.push(DriveDto {
            root: "/".into(),
            label: "/".into(),
        });
    }
    drives
}

fn validate_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("The name cannot be empty.".into());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("The name is not valid.".into());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("The name contains an invalid path separator.".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub fn create_folder(parent: String, name: String) -> Result<String, String> {
    let name = validate_name(&name)?;
    let target = Path::new(&parent).join(&name);
    fs::create_dir(&target).map_err(|error| error.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub fn rename_path(path: String, new_name: String) -> Result<String, String> {
    let name = validate_name(&new_name)?;
    let source = PathBuf::from(&path);
    let parent = source
        .parent()
        .ok_or_else(|| "The item has no parent directory.".to_string())?;
    let target = parent.join(&name);
    if target.exists() {
        return Err(format!("The target already exists: {name}"));
    }
    fs::rename(&source, &target).map_err(|error| error.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

fn prepare_transfer(
    app: &AppHandle,
    sources: &[String],
    target_dir: &Path,
    overwrite: bool,
    total_bytes: u64,
    total: usize,
) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    if !target_dir.is_dir() {
        return Err(format!("Destination does not exist: {}", target_dir.display()));
    }
    let mut jobs = Vec::new();
    let mut done_bytes = 0u64;
    for (index, source) in sources.iter().enumerate() {
        let source_path = PathBuf::from(source);
        let name = source_path
            .file_name()
            .ok_or_else(|| format!("Invalid source path: {source}"))?
            .to_os_string();
        let target = target_dir.join(name);
        if target.exists() {
            if !overwrite {
                return Err(format!("The target already exists: {}", target.display()));
            }
        }
        let bytes = if source_path.is_dir() {
            util::directory_size(&source_path)
        } else {
            fs::metadata(&source_path).map(|meta| meta.len()).unwrap_or(0)
        };
        let _ = app.emit(
            "transfer-progress",
            TransferProgress {
                current: source.clone(),
                index,
                total,
                done_bytes,
                total_bytes,
                finished: false,
            },
        );
        done_bytes += bytes;
        jobs.push((source_path, target));
    }
    Ok(jobs)
}

#[tauri::command]
pub fn copy_entries(
    app: AppHandle,
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
) -> Result<TransferResult, String> {
    let target = PathBuf::from(&target_dir);
    let total = sources.len();
    let total_bytes: u64 = sources
        .iter()
        .map(|source| {
            let path = Path::new(source);
            if path.is_dir() {
                util::directory_size(path)
            } else {
                fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
            }
        })
        .sum();
    let jobs = prepare_transfer(&app, &sources, &target, overwrite, total_bytes, total)?;
    let mut completed = 0usize;
    let mut errors = Vec::new();
    let mut done_bytes = 0u64;
    for (index, (source, destination)) in jobs.iter().enumerate() {
        let _ = app.emit(
            "transfer-progress",
            TransferProgress {
                current: source.to_string_lossy().to_string(),
                index,
                total,
                done_bytes,
                total_bytes,
                finished: false,
            },
        );
        match util::copy_path(source, destination) {
            Ok(()) => completed += 1,
            Err(error) => errors.push(format!("{}: {error}", source.display())),
        }
        if source.is_dir() {
            done_bytes += util::directory_size(source);
        } else {
            done_bytes += fs::metadata(source).map(|meta| meta.len()).unwrap_or(0);
        }
        let _ = app.emit(
            "transfer-progress",
            TransferProgress {
                current: source.to_string_lossy().to_string(),
                index: index + 1,
                total,
                done_bytes,
                total_bytes,
                finished: index + 1 == total,
            },
        );
    }
    Ok(TransferResult { completed, errors })
}

#[tauri::command]
pub fn move_entries(
    app: AppHandle,
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
) -> Result<TransferResult, String> {
    let target = PathBuf::from(&target_dir);
    let total = sources.len();
    let total_bytes: u64 = sources
        .iter()
        .map(|source| {
            let path = Path::new(source);
            if path.is_dir() {
                util::directory_size(path)
            } else {
                fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
            }
        })
        .sum();
    let jobs = prepare_transfer(&app, &sources, &target, overwrite, total_bytes, total)?;
    let mut completed = 0usize;
    let mut errors = Vec::new();
    let mut done_bytes = 0u64;
    for (index, (source, destination)) in jobs.iter().enumerate() {
        let _ = app.emit(
            "transfer-progress",
            TransferProgress {
                current: source.to_string_lossy().to_string(),
                index,
                total,
                done_bytes,
                total_bytes,
                finished: false,
            },
        );
        match util::move_path(source, destination) {
            Ok(()) => completed += 1,
            Err(error) => errors.push(format!("{}: {error}", source.display())),
        }
        if source.is_dir() {
            done_bytes += util::directory_size(source);
        } else {
            done_bytes += fs::metadata(source).map(|meta| meta.len()).unwrap_or(0);
        }
        let _ = app.emit(
            "transfer-progress",
            TransferProgress {
                current: source.to_string_lossy().to_string(),
                index: index + 1,
                total,
                done_bytes,
                total_bytes,
                finished: index + 1 == total,
            },
        );
    }
    Ok(TransferResult { completed, errors })
}

#[tauri::command]
pub fn delete_to_trash(paths: Vec<String>) -> Result<usize, String> {
    let mut removed = 0usize;
    for path in paths {
        trash::delete(&path).map_err(|error| error.to_string())?;
        removed += 1;
    }
    Ok(removed)
}

#[tauri::command]
pub fn delete_permanent(paths: Vec<String>) -> Result<usize, String> {
    let mut removed = 0usize;
    for path in paths {
        util::delete_path(Path::new(&path)).map_err(|error| error.to_string())?;
        removed += 1;
    }
    Ok(removed)
}

#[tauri::command]
pub fn properties(path: String) -> Result<PropertiesDto, String> {
    let item = PathBuf::from(&path);
    let metadata = fs::metadata(&item).map_err(|error| error.to_string())?;
    let modified_ms = util::modified_millis(&metadata);
    Ok(PropertiesDto {
        name: util::file_name(&item),
        path: item.to_string_lossy().to_string(),
        directory: metadata.is_dir(),
        size: if metadata.is_dir() {
            util::directory_size(&item)
        } else {
            metadata.len()
        },
        modified: format_timestamp(modified_ms),
        readonly: metadata.permissions().readonly(),
        hidden: util::is_hidden(&item),
    })
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

#[tauri::command]
pub fn is_directory(path: String) -> bool {
    Path::new(&path).is_dir()
}

#[tauri::command]
pub fn parent_path(path: String) -> Option<String> {
    Path::new(&path)
        .parent()
        .map(|parent| parent.to_string_lossy().to_string())
}

#[tauri::command]
pub fn directory_size(path: String) -> u64 {
    util::directory_size(Path::new(&path))
}

#[tauri::command]
pub fn files_equal(left: String, right: String) -> Result<bool, String> {
    util::files_equal(Path::new(&left), Path::new(&right)).map_err(|error| error.to_string())
}
