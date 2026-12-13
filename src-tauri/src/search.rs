//! Recursive file name and content search.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

use crate::state::AppState;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub path: String,
    pub name: String,
    pub parent: String,
    pub directory: bool,
    pub size: u64,
    pub modified_ms: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchProgress {
    pub search_id: String,
    pub scanned: u64,
    pub found: usize,
    pub finished: bool,
}

/// Case-insensitive wildcard matching with `*` and `?`.
pub fn wildcard_matches(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.to_lowercase().chars().collect();
    let text: Vec<char> = text.to_lowercase().chars().collect();
    let (mut p, mut t) = (0usize, 0usize);
    let (mut star, mut match_at) = (None, 0usize);
    while t < text.len() {
        if p < pattern.len() && (pattern[p] == '?' || pattern[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some(p);
            match_at = t;
            p += 1;
        } else if let Some(star_index) = star {
            p = star_index + 1;
            match_at += 1;
            t = match_at;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    p == pattern.len()
}

fn normalize_mask(mask: &str) -> String {
    let trimmed = mask.trim();
    if trimmed.is_empty() {
        return "*".to_string();
    }
    if trimmed == "*.*" {
        return "*".to_string();
    }
    trimmed.to_string()
}

fn file_contains_text(path: &Path, needle: &str, cancel: &AtomicBool) -> bool {
    if cancel.load(Ordering::SeqCst) {
        return false;
    }
    match fs::read(path) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(text) => text.to_lowercase().contains(needle),
            Err(_) => false,
        },
        Err(_) => false,
    }
}

fn result_for(path: &Path, directory: bool, metadata: &fs::Metadata) -> SearchResult {
    SearchResult {
        path: path.to_string_lossy().to_string(),
        name: crate::util::file_name(path),
        parent: path
            .parent()
            .map(|parent| parent.to_string_lossy().to_string())
            .unwrap_or_default(),
        directory,
        size: if directory { 0 } else { metadata.len() },
        modified_ms: crate::util::modified_millis(metadata),
    }
}

#[tauri::command]
pub async fn search(
    app: AppHandle,
    state: State<'_, AppState>,
    search_id: String,
    root: String,
    name_mask: String,
    text: String,
    recursive: bool,
    include_directories: bool,
) -> Result<Vec<SearchResult>, String> {
    let root = PathBuf::from(&root);
    if !root.is_dir() {
        return Err(format!("Search directory does not exist: {}", root.display()));
    }
    let cancel = state.cancellation(&search_id);
    state.clear_cancellation(&search_id);
    let pattern = normalize_mask(&name_mask);
    let needle = text.to_lowercase();
    let event_app = app.clone();
    let event_id = search_id.clone();

    let handle = tauri::async_runtime::spawn_blocking(move || {
        let mut results: Vec<SearchResult> = Vec::new();
        let scanned = Arc::new(AtomicU64::new(0));
        let max_depth = if recursive { usize::MAX } else { 1 };
        let mut walker = WalkDir::new(&root).follow_links(false).min_depth(1);
        if max_depth != usize::MAX {
            walker = walker.max_depth(max_depth);
        }
        for entry in walker.into_iter().filter_map(Result::ok) {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            let count = scanned.fetch_add(1, Ordering::SeqCst) + 1;
            if count % 100 == 0 {
                let _ = event_app.emit(
                    "search-progress",
                    SearchProgress {
                        search_id: event_id.clone(),
                        scanned: count,
                        found: results.len(),
                        finished: false,
                    },
                );
            }
            let path = entry.path();
            let metadata = match entry.metadata() {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };
            let name = crate::util::file_name(path);
            if metadata.is_dir() {
                if include_directories
                    && needle.is_empty()
                    && wildcard_matches(&pattern, &name)
                {
                    results.push(result_for(path, true, &metadata));
                }
                continue;
            }
            if !wildcard_matches(&pattern, &name) {
                continue;
            }
            if needle.is_empty() || file_contains_text(path, &needle, &cancel) {
                results.push(result_for(path, false, &metadata));
            }
        }
        results.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
        let _ = event_app.emit(
            "search-progress",
            SearchProgress {
                search_id: event_id.clone(),
                scanned: scanned.load(Ordering::SeqCst),
                found: results.len(),
                finished: true,
            },
        );
        results
    });
    handle
        .await
        .map_err(|error| format!("Search task failed: {error}"))
}

#[tauri::command]
pub fn search_cancel(state: State<'_, AppState>, search_id: String) {
    state.cancel(&search_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcards() {
        assert!(wildcard_matches("*", "anything"));
        assert!(wildcard_matches("*.txt", "Report.TXT"));
        assert!(wildcard_matches("file?.doc", "file1.doc"));
        assert!(!wildcard_matches("*.txt", "report.pdf"));
        assert!(wildcard_matches("a*b*c", "axxbyyc"));
        assert!(wildcard_matches("*.*", "name.with.dots"));
    }
}
