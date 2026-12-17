//! Local file listing and file operations.

use std::cmp::Reverse;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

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
    /// "fixed" | "removable" | "network" | "cdrom" | "ramdisk" | "unknown"
    pub kind: String,
    pub free_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
}

/// Maps a raw GetDriveTypeW result to the frontend kind key.
fn drive_kind_name(raw: u32) -> &'static str {
    match raw {
        2 => "removable",
        3 => "fixed",
        4 => "network",
        5 => "cdrom",
        6 => "ramdisk",
        _ => "unknown",
    }
}

#[cfg(windows)]
fn drive_details(root: &str) -> (String, Option<u64>, Option<u64>) {
    use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW};

    let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let kind = drive_kind_name(unsafe { GetDriveTypeW(wide.as_ptr()) }).to_string();
    let (mut free_available, mut total, mut total_free) = (0u64, 0u64, 0u64);
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_available,
            &mut total,
            &mut total_free,
        )
    };
    if ok != 0 && total > 0 {
        (kind, Some(total_free.min(total)), Some(total))
    } else {
        (kind, None, None)
    }
}

#[cfg(not(windows))]
fn drive_details(_root: &str) -> (String, Option<u64>, Option<u64>) {
    ("fixed".to_string(), None, None)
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
    pub skipped: usize,
    /// Entries whose destination name was auto-renumbered (`name - 1.ext`)
    /// instead of overwriting (paste with renameConflicts).
    pub renamed: usize,
    pub errors: Vec<String>,
}

fn format_timestamp(millis: i64) -> String {
    match Local.timestamp_millis_opt(millis) {
        chrono::LocalResult::Single(time) => time.format("%Y-%m-%d %H:%M").to_string(),
        _ => "—".to_string(),
    }
}

/// Ob Profil-Zeitmessungen (Startup-Analyse) auf stderr geschrieben werden.
/// Aktivierung: Umgebung `MKCOMMANDER_PROFILE=1` beim Start setzen.
fn profile_enabled() -> bool {
    std::env::var_os("MKCOMMANDER_PROFILE").is_some()
}

fn hidden_from_metadata(metadata: &fs::Metadata, name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        return metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0;
    }
    #[allow(unreachable_code)]
    false
}

/// Baut einen Eintrag aus einem `DirEntry` mit genau einem Metadata-Zugriff.
///
/// Anders als `fs::metadata(path)` nutzt `DirEntry::metadata()` auf Windows
/// die zwischengespeicherten `WIN32_FIND_DATA`-Werte aus dem `read_dir`-Scan
/// (kein zusätzlicher Stat-Syscall pro Eintrag). Nur für Symlinks wird das
/// Ziel wie bisher aufgelöst, damit verlinkte Ordner als Ordner erkannt werden.
fn entry_from_dir_entry(item: &fs::DirEntry) -> Option<EntryDto> {
    let path = item.path();
    let name = util::file_name(&path);
    let link_metadata = item.metadata().ok()?;
    let is_link = item.file_type().map(|kind| kind.is_symlink()).unwrap_or(false);
    let metadata = if is_link {
        fs::metadata(&path).ok()?
    } else {
        link_metadata.clone()
    };
    let directory = metadata.is_dir();
    let modified_ms = util::modified_millis(&metadata);
    let hidden = hidden_from_metadata(&metadata, &name);
    let extension = if directory {
        String::new()
    } else {
        util::extension(&name)
    };
    let base_name = if directory {
        name.clone()
    } else {
        util::base_name(&name)
    };
    Some(EntryDto {
        path: Some(path.to_string_lossy().to_string()),
        name,
        directory,
        size: if directory { 0 } else { metadata.len() },
        modified_ms,
        modified: if modified_ms > 0 {
            format_timestamp(modified_ms)
        } else {
            "—".to_string()
        },
        extension,
        base_name,
        hidden,
    })
}

fn list_local_inner(path: String, show_hidden: bool) -> Result<Vec<EntryDto>, String> {
    let total_start = Instant::now();
    let directory = PathBuf::from(&path);
    if !directory.is_dir() {
        return Err(format!("Directory does not exist: {path}"));
    }
    let mut entries = Vec::new();
    let read_start = Instant::now();
    let read = fs::read_dir(&directory).map_err(|error| error.to_string())?;
    for item in read.flatten() {
        let Some(entry) = entry_from_dir_entry(&item) else {
            continue;
        };
        if !show_hidden && entry.hidden {
            continue;
        }
        entries.push(entry);
    }
    let read_elapsed = read_start.elapsed();
    let sort_start = Instant::now();
    // Schlüssel werden einmal pro Eintrag berechnet statt bei jedem Vergleich.
    entries.sort_by_cached_key(|entry| (Reverse(entry.directory), entry.name.to_lowercase()));
    if profile_enabled() {
        eprintln!(
            "[profile] list_local {path:?} entries={} read+metadata={:?} sort={:?} total={:?}",
            entries.len(),
            read_elapsed,
            sort_start.elapsed(),
            total_start.elapsed()
        );
    }
    Ok(entries)
}

#[tauri::command]
pub async fn list_local(path: String, show_hidden: bool) -> Result<Vec<EntryDto>, String> {
    // Async + spawn_blocking: Der (ggf. langsame) Scan blockiert weder den
    // UI-Thread noch die andere Pane - beide Seiten koennen parallel laden.
    tauri::async_runtime::spawn_blocking(move || list_local_inner(path, show_hidden))
        .await
        .map_err(|error| format!("list_local task failed: {error}"))?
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

fn list_drives_inner() -> Vec<DriveDto> {
    let total_start = Instant::now();
    let mut drives = Vec::new();
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::GetLogicalDrives;
        // Bitmaske statt Path::exists() pro Buchstabe: exists() waere ein
        // Stat-Syscall fuer A: bis Z: und kann an nicht verbundenen
        // (Netzwerk-/USB-)Laufwerken sekundenlang haengen.
        let mask = unsafe { GetLogicalDrives() };
        let letters: Vec<u8> = (0..26u32)
            .filter(|bit| mask & (1u32 << bit) != 0)
            .map(|bit| b'A' + bit as u8)
            .collect();
        let label_start = Instant::now();
        // Volume-Labels parallel ermitteln, aber mit Zeitbudget: Ein nicht
        // verbundenes Netzwerk-/USB-Laufwerk kann in GetVolumeInformationW
        // sekundenlang haengen. Nach 200 ms wird das Label weggelassen statt
        // den gesamten App-Start zu blockieren; der Worker-Thread endet
        // von selbst, sobald der OS-Aufruf zurueckkehrt.
        let (sender, receiver) = std::sync::mpsc::channel();
        for (index, letter) in letters.iter().enumerate() {
            let root = format!("{}:\\", *letter as char);
            let sender = sender.clone();
            std::thread::spawn(move || {
                let label = volume_label(&root);
                let (kind, free_bytes, total_bytes) = drive_details(&root);
                let _ = sender.send((index, label, kind, free_bytes, total_bytes));
            });
        }
        drop(sender);
        let mut details: Vec<(String, String, Option<u64>, Option<u64>)> =
            (0..letters.len()).map(|_| (String::new(), "unknown".to_string(), None, None)).collect();
        let mut received = 0usize;
        let deadline = Instant::now() + std::time::Duration::from_millis(200);
        while received < letters.len() {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if remaining.is_zero() {
                break;
            }
            match receiver.recv_timeout(remaining) {
                Ok((index, label, kind, free_bytes, total_bytes)) => {
                    details[index] = (label, kind, free_bytes, total_bytes);
                    received += 1;
                }
                Err(_) => break,
            }
        }
        if profile_enabled() {
            eprintln!(
                "[profile] list_drives candidates={} labels_received={} labels(parallel,timeout=200ms)={:?} total={:?}",
                letters.len(),
                received,
                label_start.elapsed(),
                total_start.elapsed()
            );
        }
        for (letter, (label, kind, free_bytes, total_bytes)) in letters.iter().zip(details) {
            let root = format!("{}:\\", *letter as char);
            let display = if label.is_empty() {
                root.clone()
            } else {
                format!("{root} ({label})")
            };
            drives.push(DriveDto {
                root,
                label: display,
                kind,
                free_bytes,
                total_bytes,
            });
        }
    }
    #[cfg(not(windows))]
    {
        drives.push(DriveDto {
            root: "/".into(),
            label: "/".into(),
            kind: "fixed".into(),
            free_bytes: None,
            total_bytes: None,
        });
    }
    drives
}

#[tauri::command]
pub async fn list_drives() -> Result<Vec<DriveDto>, String> {
    let drives = tauri::async_runtime::spawn_blocking(list_drives_inner)
        .await
        .map_err(|error| format!("list_drives task failed: {error}"))?;
    Ok(drives)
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

/// Creates a new empty file in `parent` (fails instead of overwriting
/// when the name is already taken - create_new is race-safe).
#[tauri::command]
pub fn create_empty_file(parent: String, name: String) -> Result<String, String> {
    let name = validate_name(&name)?;
    let parent_path = Path::new(&parent);
    if !parent_path.is_dir() {
        return Err(format!("The directory does not exist: {parent}"));
    }
    let target = parent_path.join(&name);
    match fs::OpenOptions::new().write(true).create_new(true).open(&target) {
        Ok(_file) => Ok(target.to_string_lossy().to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(format!("ALREADY_EXISTS: {name}"))
        }
        Err(error) => Err(error.to_string()),
    }
}

/// Creates a new empty file in `parent` without ever overwriting: when the
/// name is taken (file, folder or broken link), `1`, `2`, ... is appended to
/// the stem before the extension until a free name is found. Returns the
/// created path. Used for the "New file" dialog's default name.
#[tauri::command]
pub fn create_empty_file_unique(parent: String, name: String) -> Result<String, String> {
    let name = validate_name(&name)?;
    let parent_path = Path::new(&parent);
    if !parent_path.is_dir() {
        return Err(format!("The directory does not exist: {parent}"));
    }
    let (stem, extension) = split_entry_name(&name, false);
    for number in 0.. {
        let candidate = if number == 0 {
            name.clone()
        } else if extension.is_empty() {
            format!("{stem}{number}")
        } else {
            format!("{stem}{number}.{extension}")
        };
        let target = parent_path.join(&candidate);
        if target.exists() || target.symlink_metadata().is_ok() {
            continue;
        }
        match fs::OpenOptions::new().write(true).create_new(true).open(&target) {
            Ok(_file) => return Ok(target.to_string_lossy().to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    unreachable!()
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

/// Source paths whose top-level target already exists in `target_dir`.
/// Used by the frontend to ask per conflict (Overwrite/Skip/…) before a
/// transfer starts.
fn conflicting_sources(sources: &[String], target_dir: &Path) -> Vec<String> {
    sources
        .iter()
        .filter(|source| {
            let Some(name) = Path::new(source).file_name() else {
                return false;
            };
            let target = target_dir.join(name);
            target.exists() || target.symlink_metadata().is_ok()
        })
        .cloned()
        .collect()
}

#[tauri::command]
pub fn transfer_conflicts(sources: Vec<String>, target_dir: String) -> Vec<String> {
    conflicting_sources(&sources, Path::new(&target_dir))
}

/// Splits a destination name for renumbering: folders keep their full
/// name, files split at the last dot (`Datei - 1.txt`); dotfiles without
/// a stem before the dot count as extension-less.
fn split_entry_name(file_name: &str, is_dir: bool) -> (String, String) {
    if is_dir {
        return (file_name.to_string(), String::new());
    }
    match file_name.rfind('.') {
        Some(index) if index > 0 => (
            file_name[..index].to_string(),
            file_name[index + 1..].to_string(),
        ),
        _ => (file_name.to_string(), String::new()),
    }
}

fn dest_key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

/// Next free destination name in `dir`: the original name is taken, so
/// try `<stem> - 1`, `<stem> - 2`, ... (extension preserved for files)
/// until neither the filesystem nor this batch's reserved names collide.
fn next_free_name(dir: &Path, file_name: &str, is_dir: bool, reserved: &HashSet<String>) -> String {
    let (stem, extension) = split_entry_name(file_name, is_dir);
    for number in 1.. {
        let candidate = if extension.is_empty() {
            format!("{stem} - {number}")
        } else {
            format!("{stem} - {number}.{extension}")
        };
        let path = dir.join(&candidate);
        if !path.exists() && path.symlink_metadata().is_err() && !reserved.contains(&dest_key(&path)) {
            return candidate;
        }
    }
    unreachable!()
}

#[allow(clippy::too_many_arguments)]
fn prepare_transfer(
    app: &AppHandle,
    sources: &[String],
    target_dir: &Path,
    overwrite: bool,
    overwrite_paths: &HashSet<PathBuf>,
    skip_paths: &HashSet<PathBuf>,
    rename_conflicts: bool,
    total_bytes: u64,
    total: usize,
) -> Result<(Vec<(PathBuf, PathBuf)>, usize, usize), String> {
    if !target_dir.is_dir() {
        return Err(format!("Destination does not exist: {}", target_dir.display()));
    }
    let mut jobs = Vec::new();
    let mut skipped = 0usize;
    let mut renamed = 0usize;
    let mut reserved: HashSet<String> = HashSet::new();
    let mut done_bytes = 0u64;
    for (index, source) in sources.iter().enumerate() {
        let source_path = PathBuf::from(source);
        if skip_paths.contains(&source_path) {
            skipped += 1;
            continue;
        }
        let name = source_path
            .file_name()
            .ok_or_else(|| format!("Invalid source path: {source}"))?
            .to_os_string();
        let mut target = target_dir.join(&name);
        let taken = target.exists()
            || target.symlink_metadata().is_ok()
            || reserved.contains(&dest_key(&target));
        if taken {
            if rename_conflicts {
                let new_name = next_free_name(
                    target_dir,
                    &name.to_string_lossy(),
                    source_path.is_dir(),
                    &reserved,
                );
                target = target_dir.join(new_name);
                renamed += 1;
            } else if !(overwrite || overwrite_paths.contains(&source_path)) {
                return Err(format!("The target already exists: {}", target.display()));
            }
        }
        reserved.insert(dest_key(&target));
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
    Ok((jobs, skipped, renamed))
}

#[tauri::command]
pub fn copy_entries(
    app: AppHandle,
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
    overwrite_paths: Vec<String>,
    skip_paths: Vec<String>,
    rename_conflicts: Option<bool>,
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
    let overwrite_set: HashSet<PathBuf> = overwrite_paths.iter().map(PathBuf::from).collect();
    let skip_set: HashSet<PathBuf> = skip_paths.iter().map(PathBuf::from).collect();
    let (jobs, skipped, renamed) = prepare_transfer(
        &app,
        &sources,
        &target,
        overwrite,
        &overwrite_set,
        &skip_set,
        rename_conflicts.unwrap_or(false),
        total_bytes,
        total,
    )?;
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
    Ok(TransferResult { completed, skipped, renamed, errors })
}

#[tauri::command]
pub fn move_entries(
    app: AppHandle,
    sources: Vec<String>,
    target_dir: String,
    overwrite: bool,
    overwrite_paths: Vec<String>,
    skip_paths: Vec<String>,
    rename_conflicts: Option<bool>,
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
    let overwrite_set: HashSet<PathBuf> = overwrite_paths.iter().map(PathBuf::from).collect();
    let skip_set: HashSet<PathBuf> = skip_paths.iter().map(PathBuf::from).collect();
    let (jobs, skipped, renamed) = prepare_transfer(
        &app,
        &sources,
        &target,
        overwrite,
        &overwrite_set,
        &skip_set,
        rename_conflicts.unwrap_or(false),
        total_bytes,
        total,
    )?;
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
    Ok(TransferResult { completed, skipped, renamed, errors })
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

#[cfg(test)]
mod tests {
    use super::{
        conflicting_sources, create_empty_file_unique, drive_kind_name, next_free_name,
        split_entry_name,
    };
    use std::collections::HashSet;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn conflicting_sources_only_reports_existing_targets() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("mkcommander-conflicts-{stamp}"));
        let source_dir = root.join("src");
        let target_dir = root.join("dst");
        fs::create_dir_all(&source_dir).expect("create source dir");
        fs::create_dir_all(&target_dir).expect("create target dir");
        fs::write(source_dir.join("a.txt"), "a").expect("write a");
        fs::write(source_dir.join("b.txt"), "b").expect("write b");
        fs::write(target_dir.join("a.txt"), "old a").expect("write target a");

        let sources: Vec<String> = ["a.txt", "b.txt"]
            .iter()
            .map(|name| source_dir.join(name).to_string_lossy().to_string())
            .collect();
        let conflicts = conflicting_sources(&sources, &target_dir);
        let expected: PathBuf = source_dir.join("a.txt");
        assert_eq!(conflicts, vec![expected.to_string_lossy().to_string()]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn drive_kind_name_mapping() {
        assert_eq!(drive_kind_name(2), "removable");
        assert_eq!(drive_kind_name(3), "fixed");
        assert_eq!(drive_kind_name(4), "network");
        assert_eq!(drive_kind_name(5), "cdrom");
        assert_eq!(drive_kind_name(6), "ramdisk");
        assert_eq!(drive_kind_name(0), "unknown");
        assert_eq!(drive_kind_name(1), "unknown");
    }

    #[test]
    fn split_entry_name_rules() {
        assert_eq!(split_entry_name("Datei.txt", false), ("Datei".into(), "txt".into()));
        assert_eq!(split_entry_name("Archiv.tar.gz", false), ("Archiv.tar".into(), "gz".into()));
        assert_eq!(split_entry_name("Murat", true), ("Murat".into(), "".into()));
        assert_eq!(split_entry_name("mein.ordner", true), ("mein.ordner".into(), "".into()));
        assert_eq!(split_entry_name(".gitignore", false), (".gitignore".into(), "".into()));
        assert_eq!(split_entry_name("ohneendung", false), ("ohneendung".into(), "".into()));
    }

    #[test]
    fn create_empty_file_unique_numbers_collisions() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("mkcommander-newfile-{stamp}"));
        fs::create_dir_all(&dir).expect("create dir");
        let parent = dir.to_string_lossy().to_string();
        // Existing file: first free candidate is Datei1.txt, then Datei2.txt.
        fs::write(dir.join("Datei.txt"), "keep").unwrap();
        let second = create_empty_file_unique(parent.clone(), "Datei.txt".into()).unwrap();
        assert_eq!(PathBuf::from(&second), dir.join("Datei1.txt"));
        let third = create_empty_file_unique(parent.clone(), "Datei.txt".into()).unwrap();
        assert_eq!(PathBuf::from(&third), dir.join("Datei2.txt"));
        // Existing folder with the same name is skipped as well.
        fs::create_dir(dir.join("Ordner")).unwrap();
        let folder = create_empty_file_unique(parent.clone(), "Ordner".into()).unwrap();
        assert_eq!(PathBuf::from(&folder), dir.join("Ordner1"));
        // The original file is untouched.
        assert_eq!(fs::read_to_string(dir.join("Datei.txt")).unwrap(), "keep");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn next_free_name_numbers_until_free() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("mkcommander-rename-{stamp}"));
        fs::create_dir_all(&dir).expect("create dir");
        // Folder: Murat, Murat - 1 exist -> Murat - 2
        fs::create_dir_all(dir.join("Murat")).unwrap();
        fs::create_dir_all(dir.join("Murat - 1")).unwrap();
        assert_eq!(next_free_name(&dir, "Murat", true, &HashSet::new()), "Murat - 2");
        // File: extension preserved, reserved batch names are skipped too
        fs::write(dir.join("Datei.txt"), "x").unwrap();
        fs::write(dir.join("Datei - 1.txt"), "x").unwrap();
        assert_eq!(next_free_name(&dir, "Datei.txt", false, &HashSet::new()), "Datei - 2.txt");
        let mut reserved = HashSet::new();
        reserved.insert(dir.join("Datei - 2.txt").to_string_lossy().to_lowercase());
        assert_eq!(next_free_name(&dir, "Datei.txt", false, &reserved), "Datei - 3.txt");
        let _ = fs::remove_dir_all(&dir);
    }
}
