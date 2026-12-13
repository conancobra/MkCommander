//! Shared helpers: size formatting, lexical path handling, safe copy/move/delete
//! and path-traversal validation.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use walkdir::WalkDir;

/// Formats a byte count in the same style as the original application.
pub fn human_size(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{} B", bytes);
    }
    let units = ["KB", "MB", "GB", "TB", "PB"];
    let mut value = bytes as f64;
    let mut unit = 0usize;
    loop {
        value /= 1024.0;
        if value < 1024.0 || unit == units.len() - 1 {
            break;
        }
        unit += 1;
    }
    format!("{:.1} {}", value, units[unit])
}

/// Returns the lower-case extension without the dot, or an empty string.
pub fn extension(name: &str) -> String {
    match name.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < name.len() => name[dot + 1..].to_lowercase(),
        _ => String::new(),
    }
}

/// Returns the file name without its final extension.
pub fn base_name(name: &str) -> String {
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[..dot].to_string(),
        _ => name.to_string(),
    }
}

/// Normalises a path lexically without resolving symlinks.
pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => result.push(prefix.as_os_str()),
            Component::RootDir => result.push(Path::new("\\")),
            Component::CurDir => {}
            Component::ParentDir => {
                let popped = result.pop();
                if !popped {
                    result.push("..");
                }
            }
            Component::Normal(part) => result.push(part),
        }
    }
    if result.as_os_str().is_empty() {
        result.push(".");
    }
    result
}

/// Converts a possibly relative user path into an absolute, normalised path.
pub fn absolute(path: &Path) -> io::Result<PathBuf> {
    if path.is_absolute() {
        Ok(lexical_normalize(path))
    } else {
        Ok(lexical_normalize(&std::env::current_dir()?.join(path)))
    }
}

/// Joins a relative archive/sync path to a root and rejects unsafe traversal.
pub fn safe_join(root: &Path, relative: &str) -> io::Result<PathBuf> {
    let normalized = relative.replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Empty relative path.",
        ));
    }
    if is_windows_drive_path(trimmed) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Absolute drive path is not allowed: {relative}"),
        ));
    }
    let mut result = root.to_path_buf();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Path traversal is not allowed: {relative}"),
            ));
        }
        if part.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Path contains a NUL character.",
            ));
        }
        result.push(part);
    }
    if !result.starts_with(root) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Path escapes the destination: {relative}"),
        ));
    }
    Ok(result)
}

pub fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Normalises an archive entry name. Returns an empty string for skipped entries.
pub fn normalize_archive_name(name: &str) -> String {
    let mut normalized = name.replace('\\', "/");
    while normalized.starts_with("./") {
        normalized.drain(..2);
    }
    while normalized.starts_with('/') {
        normalized.remove(0);
    }
    while normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

/// Rejects absolute, drive-letter, and parent-traversal archive paths.
pub fn unsafe_archive_name(name: &str) -> bool {
    is_windows_drive_path(name)
        || name
            .split('/')
            .any(|part| part == ".." || part.contains('\0'))
}

/// Returns the final path component as a UTF-8 lossy string.
pub fn file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_string()
}

pub fn modified_millis(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Copies a file or directory tree. Symlinks are copied as links and never
/// followed. Existing targets are replaced.
pub fn copy_path(source: &Path, target: &Path) -> io::Result<()> {
    let from = absolute(source)?;
    let to = absolute(target)?;
    let metadata = fs::symlink_metadata(&from)
        .map_err(|_| io::Error::new(io::ErrorKind::NotFound, from.display().to_string()))?;

    if from == to {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Source and destination are identical.",
        ));
    }
    if metadata.is_dir() && to.starts_with(&from) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "A directory cannot be copied into itself or one of its subdirectories.",
        ));
    }

    if metadata.file_type().is_symlink() {
        return copy_symlink(&from, &to);
    }
    if metadata.is_dir() {
        fs::create_dir_all(&to)?;
        for entry in WalkDir::new(&from).follow_links(false).min_depth(1) {
            let entry = entry.map_err(io::Error::other)?;
            let relative = entry.path().strip_prefix(&from).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "Invalid relative path.")
            })?;
            let destination = to.join(relative);
            let file_type = entry.file_type();
            if file_type.is_symlink() {
                copy_symlink(entry.path(), &destination)?;
            } else if file_type.is_dir() {
                fs::create_dir_all(&destination)?;
                if let Ok(meta) = entry.metadata() {
                    let _ = filetime::set_file_mtime(&destination, filetime::FileTime::from_last_modification_time(&meta));
                }
            } else {
                if let Some(parent) = destination.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(entry.path(), &destination)?;
                if let Ok(meta) = entry.metadata() {
                    let _ = filetime::set_file_mtime(&destination, filetime::FileTime::from_last_modification_time(&meta));
                }
            }
        }
        Ok(())
    } else {
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(&from, &to)?;
        let _ = filetime::set_file_mtime(&to, filetime::FileTime::from_last_modification_time(&metadata));
        Ok(())
    }
}

fn copy_symlink(source: &Path, target: &Path) -> io::Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let link = fs::read_link(source)?;
    if target.exists() || fs::symlink_metadata(target).is_ok() {
        remove_existing(target)?;
    }
    #[cfg(windows)]
    {
        let is_dir = fs::metadata(source).map(|m| m.is_dir()).unwrap_or(false);
        if is_dir {
            std::os::windows::fs::symlink_dir(&link, target)
        } else {
            std::os::windows::fs::symlink_file(&link, target)
        }
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(&link, target)
    }
}

fn remove_existing(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

/// Moves a file or directory, replacing an existing target. Falls back to
/// copy + delete across volumes.
pub fn move_path(source: &Path, target: &Path) -> io::Result<()> {
    let from = absolute(source)?;
    let to = absolute(target)?;
    fs::symlink_metadata(&from)
        .map_err(|_| io::Error::new(io::ErrorKind::NotFound, from.display().to_string()))?;
    if from == to {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Source and destination are identical.",
        ));
    }
    if to.exists() || fs::symlink_metadata(&to).is_ok() {
        remove_existing(&to)?;
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::rename(&from, &to) {
        Ok(()) => Ok(()),
        Err(_) => {
            copy_path(&from, &to)?;
            delete_path(&from)?;
            Ok(())
        }
    }
}

/// Deletes a file or directory tree without following symlinks.
pub fn delete_path(path: &Path) -> io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    }
}

/// Total size of a directory tree in bytes.
pub fn directory_size(path: &Path) -> u64 {
    WalkDir::new(path)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .filter_map(|entry| entry.metadata().ok())
        .map(|metadata| metadata.len())
        .sum()
}

/// Compares two files byte by byte. Returns true when they are identical.
pub fn files_equal(left: &Path, right: &Path) -> io::Result<bool> {
    use std::io::Read;
    let mut a = fs::File::open(left)?;
    let mut b = fs::File::open(right)?;
    let mut buf_a = vec![0u8; 64 * 1024];
    let mut buf_b = vec![0u8; 64 * 1024];
    loop {
        let read_a = a.read(&mut buf_a)?;
        let read_b = b.read(&mut buf_b)?;
        if read_a != read_b || buf_a[..read_a] != buf_b[..read_b] {
            return Ok(false);
        }
        if read_a == 0 {
            return Ok(true);
        }
    }
}

pub fn is_hidden(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        if let Ok(metadata) = fs::metadata(path) {
            return metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0;
        }
    }
    false
}

/// Joins a remote parent and child path with a single slash.
pub fn join_remote(parent: &str, child: &str) -> String {
    if parent.is_empty() || parent == "/" {
        format!("/{child}")
    } else if parent.ends_with('/') {
        format!("{parent}{child}")
    } else {
        format!("{parent}/{child}")
    }
}

/// Returns the parent remote directory, never above `/`.
pub fn remote_parent(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return "/".to_string();
    }
    match trimmed.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(index) => trimmed[..index].to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_sizes() {
        assert_eq!(human_size(0), "0 B");
        assert_eq!(human_size(1023), "1023 B");
        assert_eq!(human_size(1024), "1.0 KB");
        assert_eq!(human_size(1536), "1.5 KB");
        assert_eq!(human_size(5 * 1024 * 1024), "5.0 MB");
    }

    #[test]
    fn splits_names() {
        assert_eq!(base_name("report.final.pdf"), "report.final");
        assert_eq!(extension("report.final.PDF"), "pdf");
        assert_eq!(extension("README"), "");
        assert_eq!(base_name(".gitignore"), ".gitignore");
    }

    #[test]
    fn rejects_traversal() {
        let root = Path::new("C:\\target");
        assert!(safe_join(root, "../evil.txt").is_err());
        assert!(safe_join(root, "C:\\evil.txt").is_err());
        assert!(safe_join(root, "sub/file.txt").is_ok());
    }

    #[test]
    fn normalizes_archive_names() {
        assert_eq!(normalize_archive_name("./a\\b/"), "a/b");
        assert!(unsafe_archive_name("../evil"));
        assert!(unsafe_archive_name("C:/evil"));
        assert!(!unsafe_archive_name("a/b.txt"));
    }

    #[test]
    fn parent_paths_stay_at_root() {
        assert_eq!(remote_parent("/"), "/");
        assert_eq!(remote_parent("/a"), "/");
        assert_eq!(remote_parent("/a/b"), "/a");
        assert_eq!(remote_parent("/a/b/"), "/a");
    }
}
