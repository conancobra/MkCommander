//! Archive browsing, safe extraction and ZIP creation.
//!
//! ZIP, TAR (plain/gzip/bzip2), GZIP single files and 7z are handled natively.
//! Other formats are extracted through an installed 7-Zip or WinRAR binary.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use tauri::State;

use crate::state::AppState;
use crate::util;

static SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveChild {
    pub name: String,
    pub path: String,
    pub directory: bool,
    pub size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveOpenResult {
    pub session_id: String,
    pub name: String,
    pub root: String,
    pub entries: Vec<ArchiveChild>,
    pub file_count: usize,
}

pub struct ArchiveSession {
    pub root: PathBuf,
    pub index: std::collections::HashMap<String, Vec<ArchiveChild>>,
    pub materialized: Option<PathBuf>,
    pub temporary_root: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ArchiveKind {
    Zip,
    Tar,
    TarGz,
    TarBz2,
    Gzip,
    SevenZip,
    External,
}

pub fn is_supported(path: &Path) -> bool {
    kind_for(path).is_some()
}

fn kind_for(path: &Path) -> Option<ArchiveKind> {
    let name = util::file_name(path).to_lowercase();
    if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        return Some(ArchiveKind::TarGz);
    }
    if name.ends_with(".tar.bz2") || name.ends_with(".tbz") || name.ends_with(".tbz2") {
        return Some(ArchiveKind::TarBz2);
    }
    if name.ends_with(".tar") {
        return Some(ArchiveKind::Tar);
    }
    if name.ends_with(".zip")
        || name.ends_with(".jar")
        || name.ends_with(".war")
        || name.ends_with(".ear")
        || name.ends_with(".apk")
    {
        return Some(ArchiveKind::Zip);
    }
    if name.ends_with(".7z") {
        return Some(ArchiveKind::SevenZip);
    }
    if name.ends_with(".gz") || name.ends_with(".gzip") {
        return Some(ArchiveKind::Gzip);
    }
    const EXTERNAL: &[&str] = &[
        ".rar", ".cbr", ".iso", ".img", ".cab", ".chm", ".wim", ".dmg", ".lha", ".lzh", ".xar",
        ".bz", ".bz2", ".xz", ".lzma", ".z", ".zst", ".zstd", ".lz", ".lz4", ".br", ".cpio",
        ".ar", ".deb", ".rpm", ".tar.xz", ".tar.zst", ".tar.zstd", ".tar.lz4", ".tar.lzma",
        ".tar.br",
    ];
    if EXTERNAL.iter().any(|suffix| name.ends_with(suffix)) {
        return Some(ArchiveKind::External);
    }
    None
}

fn add_to_index(
    folders: &mut std::collections::HashMap<String, std::collections::BTreeMap<String, ArchiveChild>>,
    name: &str,
    directory: bool,
    size: u64,
) {
    let normalized = util::normalize_archive_name(name);
    if normalized.is_empty() || util::unsafe_archive_name(&normalized) {
        return;
    }
    let parts: Vec<&str> = normalized.split('/').filter(|part| !part.is_empty()).collect();
    let mut parent = String::new();
    for (index, part) in parts.iter().enumerate() {
        let child_path = if parent.is_empty() {
            part.to_string()
        } else {
            format!("{parent}/{part}")
        };
        let is_dir = index + 1 < parts.len() || directory;
        folders
            .entry(parent.clone())
            .or_default()
            .entry(child_path.clone())
            .or_insert(ArchiveChild {
                name: part.to_string(),
                path: child_path.clone(),
                directory: is_dir,
                size: if is_dir { 0 } else { size },
            });
        if is_dir {
            folders.entry(child_path.clone()).or_default();
        }
        parent = child_path;
    }
}

fn finish_index(
    folders: std::collections::HashMap<String, std::collections::BTreeMap<String, ArchiveChild>>,
) -> std::collections::HashMap<String, Vec<ArchiveChild>> {
    folders
        .into_iter()
        .map(|(path, children)| {
            let mut list: Vec<ArchiveChild> = children.into_values().collect();
            list.sort_by(|a, b| {
                b.directory
                    .cmp(&a.directory)
                    .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            });
            (path, list)
        })
        .collect()
}

fn index_zip(path: &Path) -> Result<std::collections::HashMap<String, Vec<ArchiveChild>>, String> {
    use zip::ZipArchive;
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|error| error.to_string())?;
    let mut folders = std::collections::HashMap::new();
    folders.insert(
        String::new(),
        std::collections::BTreeMap::<String, ArchiveChild>::new(),
    );
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|error| error.to_string())?;
        add_to_index(
            &mut folders,
            entry.name(),
            entry.is_dir(),
            entry.size(),
        );
    }
    Ok(finish_index(folders))
}

fn tar_decoder(path: &Path, kind: ArchiveKind) -> Result<Box<dyn Read>, String> {
    let file = fs::File::open(path).map_err(|error| error.to_string())?;
    match kind {
        ArchiveKind::TarGz => Ok(Box::new(flate2::read::GzDecoder::new(file))),
        ArchiveKind::TarBz2 => Ok(Box::new(bzip2::read::BzDecoder::new(file))),
        _ => Ok(Box::new(file)),
    }
}

fn index_tar(
    path: &Path,
    kind: ArchiveKind,
) -> Result<std::collections::HashMap<String, Vec<ArchiveChild>>, String> {
    let decoder = tar_decoder(path, kind)?;
    let mut archive = tar::Archive::new(decoder);
    let mut folders = std::collections::HashMap::new();
    folders.insert(
        String::new(),
        std::collections::BTreeMap::<String, ArchiveChild>::new(),
    );
    let entries = archive.entries().map_err(|error| error.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let header = entry.header();
        let directory = header.entry_type().is_dir();
        let size = header.size().unwrap_or(0);
        let name = entry
            .path()
            .map(|path| path.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        add_to_index(&mut folders, &name, directory, size);
    }
    Ok(finish_index(folders))
}

fn index_directory(root: &Path) -> std::collections::HashMap<String, Vec<ArchiveChild>> {
    let mut folders = std::collections::HashMap::new();
    folders.insert(
        String::new(),
        std::collections::BTreeMap::<String, ArchiveChild>::new(),
    );
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .min_depth(1)
        .into_iter()
        .filter_map(Result::ok)
    {
        let relative = entry
            .path()
            .strip_prefix(root)
            .map(|path| path.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        add_to_index(
            &mut folders,
            &relative,
            metadata.is_dir(),
            metadata.len(),
        );
    }
    finish_index(folders)
}

fn find_external_archiver() -> Option<PathBuf> {
    let candidates = [
        r"C:\Program Files\7-Zip\7z.exe",
        r"C:\Program Files (x86)\7-Zip\7z.exe",
        r"C:\Program Files\WinRAR\WinRAR.exe",
        r"C:\Program Files (x86)\WinRAR\WinRAR.exe",
    ];
    for candidate in candidates {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

#[cfg(windows)]
fn hidden_command(program: &Path) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(not(windows))]
fn hidden_command(program: &Path) -> Command {
    Command::new(program)
}

fn external_extract(archive: &Path, destination: &Path) -> Result<(), String> {
    let program = find_external_archiver().ok_or_else(|| {
        "This archive format needs 7-Zip or WinRAR installed on the system.".to_string()
    })?;
    fs::create_dir_all(destination).map_err(|error| error.to_string())?;
    let mut command = hidden_command(&program);
    let is_winrar = util::file_name(&program).to_lowercase().contains("winrar");
    if is_winrar {
        command
            .arg("x")
            .arg("-y")
            .arg(archive)
            .arg(format!("{}\\", destination.display()));
    } else {
        command
            .arg("x")
            .arg("-y")
            .arg("-bso0")
            .arg("-bsp0")
            .arg(format!("-o{}", destination.display()))
            .arg(archive);
    }
    let output = command.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "Archive extraction failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

fn safe_write_zip_entry<R: std::io::Read>(
    entry: &mut zip::read::ZipFile<'_, R>,
    destination: &Path,
) -> Result<(), String> {
    let relative = entry
        .enclosed_name()
        .ok_or_else(|| format!("Unsafe ZIP entry path: {}", entry.name()))?
        .to_path_buf();
    let target = destination.join(relative);
    if entry.is_dir() {
        fs::create_dir_all(&target).map_err(|error| error.to_string())?;
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut output = fs::File::create(&target).map_err(|error| error.to_string())?;
    io::copy(entry, &mut output).map_err(|error| error.to_string())?;
    Ok(())
}

fn materialize_zip(archive: &Path, destination: &Path) -> Result<(), String> {
    use zip::ZipArchive;
    let file = fs::File::open(archive).map_err(|error| error.to_string())?;
    let mut zip = ZipArchive::new(file).map_err(|error| error.to_string())?;
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index).map_err(|error| error.to_string())?;
        safe_write_zip_entry(&mut entry, destination)?;
    }
    Ok(())
}

fn materialize_tar(archive: &Path, kind: ArchiveKind, destination: &Path) -> Result<(), String> {
    let decoder = tar_decoder(archive, kind)?;
    let mut tar = tar::Archive::new(decoder);
    let entries = tar.entries().map_err(|error| error.to_string())?;
    for entry in entries {
        let mut entry = entry.map_err(|error| error.to_string())?;
        let name = entry
            .path()
            .map(|path| path.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let normalized = util::normalize_archive_name(&name);
        if normalized.is_empty() {
            continue;
        }
        if util::unsafe_archive_name(&normalized) {
            return Err(format!("Unsafe archive entry path: {name}"));
        }
        let target = util::safe_join(destination, &normalized).map_err(|error| error.to_string())?;
        if entry.header().entry_type().is_dir() {
            fs::create_dir_all(&target).map_err(|error| error.to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let mut output = fs::File::create(&target).map_err(|error| error.to_string())?;
            io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn materialize_gzip(archive: &Path, destination: &Path) -> Result<PathBuf, String> {
    let file = fs::File::open(archive).map_err(|error| error.to_string())?;
    let mut decoder = flate2::read::GzDecoder::new(file);
    let name = util::file_name(archive);
    let stem = name
        .strip_suffix(".gzip")
        .or_else(|| name.strip_suffix(".gz"))
        .unwrap_or(&name)
        .to_string();
    fs::create_dir_all(destination).map_err(|error| error.to_string())?;
    let target = destination.join(stem);
    let mut output = fs::File::create(&target).map_err(|error| error.to_string())?;
    io::copy(&mut decoder, &mut output).map_err(|error| error.to_string())?;
    Ok(target)
}

fn materialize_sevenz(archive: &Path, destination: &Path) -> Result<(), String> {
    sevenz_rust::decompress_file(archive, destination)
        .map_err(|error| format!("7z extraction failed: {error}"))
}

fn materialize(session: &mut ArchiveSession) -> Result<PathBuf, String> {
    if let Some(path) = &session.materialized {
        return Ok(path.clone());
    }
    let temp = std::env::temp_dir().join(format!(
        "mkcommander-archive-{}-{}",
        std::process::id(),
        SESSION_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(&temp).map_err(|error| error.to_string())?;
    let kind = kind_for(&session.root).ok_or_else(|| "Unsupported archive format.".to_string())?;
    let result = match kind {
        ArchiveKind::Zip => materialize_zip(&session.root, &temp),
        ArchiveKind::Tar | ArchiveKind::TarGz | ArchiveKind::TarBz2 => {
            materialize_tar(&session.root, kind, &temp)
        }
        ArchiveKind::Gzip => materialize_gzip(&session.root, &temp).map(|_| ()),
        ArchiveKind::SevenZip => materialize_sevenz(&session.root, &temp),
        ArchiveKind::External => external_extract(&session.root, &temp),
    };
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&temp);
        return Err(error);
    }
    session.materialized = Some(temp.clone());
    Ok(temp)
}

#[tauri::command]
pub async fn archive_open(
    state: State<'_, AppState>,
    path: String,
) -> Result<ArchiveOpenResult, String> {
    let root = PathBuf::from(&path);
    if !root.is_file() {
        return Err(format!("Archive file does not exist: {path}"));
    }
    let kind = kind_for(&root).ok_or_else(|| "Unsupported archive format.".to_string())?;
    let name = util::file_name(&root);
    let session_id = format!(
        "archive-{}-{}",
        std::process::id(),
        SESSION_COUNTER.fetch_add(1, Ordering::SeqCst)
    );
    let archives = state.archives.clone();
    let id = session_id.clone();
    let root_clone = root.clone();
    let (index, materialized) = tauri::async_runtime::spawn_blocking(move || {
        let mut session = ArchiveSession {
            root: root_clone.clone(),
            index: std::collections::HashMap::new(),
            materialized: None,
            temporary_root: false,
        };
        let index = match kind {
            ArchiveKind::Zip => index_zip(&root_clone)?,
            ArchiveKind::Tar | ArchiveKind::TarGz | ArchiveKind::TarBz2 => {
                index_tar(&root_clone, kind)?
            }
            _ => {
                materialize(&mut session)?;
                index_directory(session.materialized.as_ref().unwrap())
            }
        };
        session.index = index.clone();
        let materialized = session.materialized.clone();
        archives.lock().unwrap().insert(id, session);
        Ok::<_, String>((index, materialized))
    })
    .await
    .map_err(|error| format!("Archive task failed: {error}"))??;

    let _ = materialized;
    let mut entries = index.get("").cloned().unwrap_or_default();
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    let file_count = index.values().flatten().filter(|entry| !entry.directory).count();
    Ok(ArchiveOpenResult {
        session_id,
        name,
        root: root.to_string_lossy().to_string(),
        entries,
        file_count,
    })
}

#[tauri::command]
pub fn archive_list(
    state: State<'_, AppState>,
    session_id: String,
    directory: String,
) -> Result<Vec<ArchiveChild>, String> {
    let archives = state.archives.lock().unwrap();
    let session = archives
        .get(&session_id)
        .ok_or_else(|| "Archive session is no longer open.".to_string())?;
    Ok(session.index.get(&directory).cloned().unwrap_or_default())
}

#[tauri::command]
pub fn archive_close(state: State<'_, AppState>, session_id: String) {
    let mut archives = state.archives.lock().unwrap();
    if let Some(session) = archives.remove(&session_id) {
        if session.temporary_root {
            let _ = util::delete_path(&session.root);
        }
        if let Some(path) = session.materialized {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn session_with_material(materialized: &mut Option<PathBuf>, root: &Path) -> Result<PathBuf, String> {
    if let Some(path) = materialized {
        return Ok(path.clone());
    }
    Err(format!(
        "Archive is not materialized: {}",
        root.display()
    ))
}

#[tauri::command]
pub async fn archive_extract_entries(
    state: State<'_, AppState>,
    session_id: String,
    entries: Vec<String>,
    destination: String,
    replace: bool,
) -> Result<usize, String> {
    if entries.is_empty() {
        return Err("No archive items selected.".to_string());
    }
    let archives = state.archives.clone();
    let target_dir = PathBuf::from(&destination);
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = archives.lock().unwrap();
        let session = sessions
            .get_mut(&session_id)
            .ok_or_else(|| "Archive session is no longer open.".to_string())?;
        // Drop selections that are already covered by a selected parent folder.
        let mut selected: Vec<String> = entries
            .iter()
            .map(|name| util::normalize_archive_name(name))
            .filter(|name| !name.is_empty() && !util::unsafe_archive_name(name))
            .collect();
        selected.sort();
        selected.dedup();
        let filtered: Vec<String> = selected
            .iter()
            .filter(|name| {
                !selected
                    .iter()
                    .any(|parent| parent != *name && name.starts_with(&format!("{parent}/")))
            })
            .cloned()
            .collect();
        if filtered.is_empty() {
            return Err("No valid archive items selected.".to_string());
        }
        let material = materialize(session)?;
        fs::create_dir_all(&target_dir).map_err(|error| error.to_string())?;
        let mut copied = 0usize;
        for name in &filtered {
            let source = util::safe_join(&material, name).map_err(|error| error.to_string())?;
            if !source.exists() {
                return Err(format!("Archive entry not found: {name}"));
            }
            let base = name.rsplit('/').next().unwrap_or(name);
            let target = target_dir.join(base);
            if !target.starts_with(&target_dir) {
                return Err(format!("Unsafe destination path: {base}"));
            }
            if target.exists() {
                if !replace {
                    return Err(format!("The target already exists: {}", target.display()));
                }
                util::delete_path(&target).map_err(|error| error.to_string())?;
            }
            util::copy_path(&source, &target).map_err(|error| error.to_string())?;
            copied += 1;
        }
        Ok(copied)
    })
    .await
    .map_err(|error| format!("Archive extraction failed: {error}"))?
}

#[tauri::command]
pub async fn archive_extract_entry_temp(
    state: State<'_, AppState>,
    session_id: String,
    entry: String,
) -> Result<String, String> {
    let archives = state.archives.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = archives.lock().unwrap();
        let session = sessions
            .get_mut(&session_id)
            .ok_or_else(|| "Archive session is no longer open.".to_string())?;
        let material = materialize(session)?;
        let source = util::safe_join(&material, &entry).map_err(|error| error.to_string())?;
        if !source.is_file() {
            return Err(format!("Archive entry not found: {entry}"));
        }
        let name = util::file_name(&source);
        let suffix = if name.contains('.') {
            name.rsplit('.').next().unwrap_or("tmp").to_string()
        } else {
            "tmp".to_string()
        };
        let temp = std::env::temp_dir().join(format!(
            "mkcommander-archive-item-{}-{}.{}",
            std::process::id(),
            SESSION_COUNTER.fetch_add(1, Ordering::SeqCst),
            suffix
        ));
        fs::copy(&source, &temp).map_err(|error| error.to_string())?;
        Ok::<_, String>(temp.to_string_lossy().to_string())
    })
    .await
    .map_err(|error| format!("Archive extraction failed: {error}"))?
}

#[tauri::command]
pub async fn archive_extract_zip(path: String, destination: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let archive = PathBuf::from(&path);
        let target = PathBuf::from(&destination);
        fs::create_dir_all(&target).map_err(|error| error.to_string())?;
        materialize_zip(&archive, &target)?;
        let count = walkdir::WalkDir::new(&target)
            .min_depth(1)
            .into_iter()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_file())
            .count();
        Ok(count)
    })
    .await
    .map_err(|error| format!("ZIP extraction failed: {error}"))?
}

#[tauri::command]
pub async fn archive_create_zip(sources: Vec<String>, output: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipWriter};

        if sources.is_empty() {
            return Err("No files selected.".to_string());
        }
        let output_path = util::absolute(Path::new(&output)).map_err(|error| error.to_string())?;
        if let Some(parent) = output_path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let file = fs::File::create(&output_path).map_err(|error| error.to_string())?;
        let mut zip = ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let mut buffer = vec![0u8; 64 * 1024];
        let mut written = 0usize;

        for source in &sources {
            let root = util::absolute(Path::new(source)).map_err(|error| error.to_string())?;
            if !root.exists() {
                return Err(format!("Source does not exist: {}", root.display()));
            }
            if root == output_path {
                return Err("The archive cannot include itself.".to_string());
            }
            if root.is_dir() {
                let base = util::file_name(&root);
                for entry in walkdir::WalkDir::new(&root)
                    .follow_links(false)
                    .into_iter()
                    .filter_map(Result::ok)
                {
                    let relative = entry
                        .path()
                        .strip_prefix(&root)
                        .map(|path| path.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_default();
                    if entry.path() == output_path {
                        continue;
                    }
                    let name = if relative.is_empty() {
                        format!("{base}/")
                    } else if entry.file_type().is_dir() {
                        format!("{base}/{relative}/")
                    } else {
                        format!("{base}/{relative}")
                    };
                    if entry.file_type().is_dir() {
                        zip.add_directory(name, options)
                            .map_err(|error| error.to_string())?;
                    } else if entry.file_type().is_file() {
                        zip.start_file(name, options)
                            .map_err(|error| error.to_string())?;
                        let mut input = fs::File::open(entry.path()).map_err(|error| error.to_string())?;
                        loop {
                            let read = input.read(&mut buffer).map_err(|error| error.to_string())?;
                            if read == 0 {
                                break;
                            }
                            zip.write_all(&buffer[..read])
                                .map_err(|error| error.to_string())?;
                        }
                        written += 1;
                    }
                }
            } else {
                let name = util::file_name(&root);
                zip.start_file(name, options)
                    .map_err(|error| error.to_string())?;
                let mut input = fs::File::open(&root).map_err(|error| error.to_string())?;
                loop {
                    let read = input.read(&mut buffer).map_err(|error| error.to_string())?;
                    if read == 0 {
                        break;
                    }
                    zip.write_all(&buffer[..read])
                        .map_err(|error| error.to_string())?;
                }
                written += 1;
            }
        }
        zip.finish().map_err(|error| error.to_string())?;
        Ok(written)
    })
    .await
    .map_err(|error| format!("ZIP creation failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn creates_and_extracts_zip() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("docs");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("readme.txt"), "hello MkCommander").unwrap();
        let archive = temp.path().join("backup.zip");
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime
            .block_on(archive_create_zip(
                vec![source.to_string_lossy().to_string()],
                archive.to_string_lossy().to_string(),
            ))
            .unwrap();
        let output = temp.path().join("out");
        runtime
            .block_on(archive_extract_zip(
                archive.to_string_lossy().to_string(),
                output.to_string_lossy().to_string(),
            ))
            .unwrap();
        assert_eq!(
            fs::read_to_string(output.join("docs/readme.txt")).unwrap(),
            "hello MkCommander"
        );
    }

    #[test]
    fn rejects_zip_slip() {
        let temp = tempfile::tempdir().unwrap();
        let archive = temp.path().join("evil.zip");
        {
            let file = fs::File::create(&archive).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            zip.start_file("../outside.txt", options).unwrap();
            zip.write_all(b"bad").unwrap();
            zip.finish().unwrap();
        }
        let output = temp.path().join("out");
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let result = runtime.block_on(archive_extract_zip(
            archive.to_string_lossy().to_string(),
            output.to_string_lossy().to_string(),
        ));
        assert!(result.is_err());
        assert!(!temp.path().join("outside.txt").exists());
    }

    #[test]
    fn indexes_zip_folders() {
        let temp = tempfile::tempdir().unwrap();
        let archive = temp.path().join("index.zip");
        {
            let file = fs::File::create(&archive).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            zip.add_directory("folder/", options).unwrap();
            zip.start_file("folder/file.txt", options).unwrap();
            zip.write_all(b"data").unwrap();
            zip.finish().unwrap();
        }
        let index = index_zip(&archive).unwrap();
        let root = index.get("").unwrap();
        assert!(root.iter().any(|entry| entry.name == "folder" && entry.directory));
        let children = index.get("folder").unwrap();
        assert!(children.iter().any(|entry| entry.name == "file.txt" && !entry.directory));
    }
}
