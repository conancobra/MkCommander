//! Local directory comparison and synchronization helpers.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::util;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncFileDto {
    pub relative: String,
    pub local_path: Option<String>,
    pub remote_path: Option<String>,
    pub size: u64,
    pub modified_ms: i64,
    pub directory: bool,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncSelection {
    pub relative: String,
    pub directory: bool,
}

#[tauri::command]
pub fn scan_local_files(root: String) -> Result<Vec<SyncFileDto>, String> {
    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err(format!("Directory does not exist: {root}"));
    }
    let mut result: BTreeMap<String, SyncFileDto> = BTreeMap::new();
    let mut directories: Vec<PathBuf> = Vec::new();
    for entry in WalkDir::new(&root_path)
        .follow_links(false)
        .min_depth(1)
        .into_iter()
        .filter_map(Result::ok)
    {
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        let relative = entry
            .path()
            .strip_prefix(&root_path)
            .map(|path| path.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if relative.is_empty() {
            continue;
        }
        if metadata.is_dir() {
            directories.push(entry.path().to_path_buf());
        } else if metadata.is_file() {
            result.insert(
                relative.clone(),
                SyncFileDto {
                    relative,
                    local_path: Some(entry.path().to_string_lossy().to_string()),
                    remote_path: None,
                    size: metadata.len(),
                    modified_ms: util::modified_millis(&metadata),
                    directory: false,
                },
            );
        }
    }
    for directory in directories {
        let empty = fs::read_dir(&directory)
            .map(|mut read| read.next().is_none())
            .unwrap_or(false);
        if !empty {
            continue;
        }
        let relative = directory
            .strip_prefix(&root_path)
            .map(|path| path.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if relative.is_empty() {
            continue;
        }
        let modified_ms = fs::metadata(&directory)
            .map(|metadata| util::modified_millis(&metadata))
            .unwrap_or(0);
        result.insert(
            relative.clone(),
            SyncFileDto {
                relative,
                local_path: Some(directory.to_string_lossy().to_string()),
                remote_path: None,
                size: 0,
                modified_ms,
                directory: true,
            },
        );
    }
    Ok(result.into_values().collect())
}

#[tauri::command]
pub fn sync_copy_local(
    left_root: String,
    right_root: String,
    selections: Vec<SyncSelection>,
    left_to_right: bool,
) -> Result<usize, String> {
    let left = PathBuf::from(&left_root);
    let right = PathBuf::from(&right_root);
    let (source_root, target_root) = if left_to_right { (&left, &right) } else { (&right, &left) };
    let mut copied = 0usize;
    for selection in selections {
        let relative = selection.relative.replace('\\', "/");
        let source = util::safe_join(source_root, &relative).map_err(|error| error.to_string())?;
        let target = util::safe_join(target_root, &relative).map_err(|error| error.to_string())?;
        if selection.directory {
            fs::create_dir_all(&target).map_err(|error| error.to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            util::copy_path(&source, &target).map_err(|error| error.to_string())?;
        }
        copied += 1;
    }
    Ok(copied)
}

/// Counts files and bytes below a local root (used for progress estimates).
pub fn local_tree_size(root: &Path) -> (usize, u64) {
    let mut files = 0usize;
    let mut bytes = 0u64;
    for entry in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        if let Ok(metadata) = entry.metadata() {
            if metadata.is_file() {
                files += 1;
                bytes += metadata.len();
            }
        }
    }
    (files, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_files_and_empty_dirs() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("sub/empty")).unwrap();
        fs::write(temp.path().join("sub/file.txt"), "hello").unwrap();
        let files = scan_local_files(temp.path().to_string_lossy().to_string()).unwrap();
        assert!(files.iter().any(|file| file.relative == "sub/file.txt" && !file.directory));
        assert!(files.iter().any(|file| file.relative == "sub/empty" && file.directory));
    }

    #[test]
    fn copies_selection() {
        let temp = tempfile::tempdir().unwrap();
        let left = temp.path().join("left");
        let right = temp.path().join("right");
        fs::create_dir_all(left.join("sub")).unwrap();
        fs::create_dir_all(&right).unwrap();
        fs::write(left.join("sub/file.txt"), "data").unwrap();
        let count = sync_copy_local(
            left.to_string_lossy().to_string(),
            right.to_string_lossy().to_string(),
            vec![SyncSelection {
                relative: "sub/file.txt".into(),
                directory: false,
            }],
            true,
        )
        .unwrap();
        assert_eq!(count, 1);
        assert_eq!(fs::read_to_string(right.join("sub/file.txt")).unwrap(), "data");
    }
}
