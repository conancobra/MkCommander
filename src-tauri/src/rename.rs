//! Safe batch renaming with mask tokens and a two-phase apply.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenamePair {
    pub source_name: String,
    pub target_name: String,
}

fn token_regex() -> Regex {
    Regex::new(r"(?i)\[(N|E|C)(?::(\d+))?\]").expect("valid token regex")
}

fn stem(name: &str) -> &str {
    match name.rfind('.') {
        Some(dot) if dot > 0 => &name[..dot],
        _ => name,
    }
}

fn extension(name: &str) -> &str {
    match name.rfind('.') {
        Some(dot) if dot > 0 => &name[dot + 1..],
        _ => "",
    }
}

fn validate_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(
            "A generated name is empty or contains an invalid path separator.".to_string(),
        );
    }
    Ok(())
}

pub fn preview_pairs(
    sources: &[PathBuf],
    mask: &str,
    search: &str,
    replacement: &str,
    counter_start: i64,
) -> Result<Vec<RenamePair>, String> {
    if mask.trim().is_empty() {
        return Err("The rename mask cannot be empty.".to_string());
    }
    let regex = token_regex();
    let mut pairs = Vec::new();
    for (index, source) in sources.iter().enumerate() {
        let name = source
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| format!("Invalid source name: {}", source.display()))?;
        let old_stem = stem(name);
        let old_extension = extension(name);
        let mut output = String::new();
        let mut last = 0usize;
        for capture in regex.captures_iter(mask) {
            let whole = capture.get(0).unwrap();
            output.push_str(&mask[last..whole.start()]);
            let token = capture.get(1).unwrap().as_str().to_uppercase();
            let width = capture
                .get(2)
                .and_then(|value| value.as_str().parse::<usize>().ok())
                .unwrap_or(0)
                .max(1);
            let value = match token.as_str() {
                "N" => old_stem.to_string(),
                "E" => old_extension.to_string(),
                "C" => format!("{:0width$}", counter_start + index as i64, width = width),
                _ => String::new(),
            };
            output.push_str(&value);
            last = whole.end();
        }
        output.push_str(&mask[last..]);
        let target = if search.is_empty() {
            output
        } else {
            output.replace(search, replacement)
        };
        validate_name(&target)?;
        pairs.push(RenamePair {
            source_name: name.to_string(),
            target_name: target,
        });
    }
    validate_targets(sources, &pairs)?;
    Ok(pairs)
}

fn validate_targets(sources: &[PathBuf], pairs: &[RenamePair]) -> Result<(), String> {
    if sources.len() != pairs.len() {
        return Err("Preview does not match the selected files.".to_string());
    }
    let source_set: HashSet<PathBuf> = sources
        .iter()
        .map(|path| crate::util::absolute(path).unwrap_or_else(|_| path.clone()))
        .collect();
    let mut targets: HashSet<String> = HashSet::new();
    for (source, pair) in sources.iter().zip(pairs) {
        validate_name(&pair.target_name)?;
        let key = pair.target_name.to_lowercase();
        if !targets.insert(key) {
            return Err(format!(
                "More than one item would be named \"{}\".",
                pair.target_name
            ));
        }
        let parent = source
            .parent()
            .ok_or_else(|| "The item has no parent directory.".to_string())?;
        let target = parent.join(&pair.target_name);
        let absolute_target = crate::util::absolute(&target).unwrap_or(target);
        if absolute_target.exists() && !source_set.contains(&absolute_target) {
            return Err(format!("The target already exists: {}", pair.target_name));
        }
    }
    Ok(())
}

#[tauri::command]
pub fn multirename_preview(
    sources: Vec<String>,
    mask: String,
    search: String,
    replacement: String,
    counter_start: i64,
) -> Result<Vec<RenamePair>, String> {
    let paths: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
    preview_pairs(&paths, &mask, &search, &replacement, counter_start)
}

#[tauri::command]
pub fn multirename_apply(sources: Vec<String>, renames: Vec<RenamePair>) -> Result<usize, String> {
    let paths: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
    if paths.len() != renames.len() {
        return Err("Preview does not match the selected files.".to_string());
    }
    validate_targets(&paths, &renames)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let mut temporary: Vec<PathBuf> = Vec::with_capacity(paths.len());
    for (index, source) in paths.iter().enumerate() {
        if !source.exists() {
            return Err(format!("Source no longer exists: {}", source.display()));
        }
        let parent = source
            .parent()
            .ok_or_else(|| "The item has no parent directory.".to_string())?;
        let mut temp = parent.join(format!(
            ".mkcommander-rename-{}-{}-{index}.tmp",
            std::process::id(),
            stamp
        ));
        let mut suffix = 0;
        while temp.exists() {
            suffix += 1;
            temp = parent.join(format!(
                ".mkcommander-rename-{}-{}-{index}-{suffix}.tmp",
                std::process::id(),
                stamp
            ));
        }
        temporary.push(temp);
    }

    let mut finalized = 0usize;
    let mut result: Result<(), String> = Ok(());
    for (source, temp) in paths.iter().zip(&temporary) {
        if let Err(error) = fs::rename(source, temp) {
            result = Err(error.to_string());
            break;
        }
    }
    if result.is_ok() {
        for (index, temp) in temporary.iter().enumerate() {
            let parent = paths[index].parent().unwrap();
            let target = parent.join(&renames[index].target_name);
            if let Err(error) = fs::rename(temp, &target) {
                result = Err(error.to_string());
                break;
            }
            finalized += 1;
        }
    }

    if let Err(failure) = result {
        // Roll back completed targets and any staged items.
        for index in (0..finalized).rev() {
            let parent = paths[index].parent().unwrap();
            let target = parent.join(&renames[index].target_name);
            let _ = fs::rename(&target, &temporary[index]);
        }
        for (index, temp) in temporary.iter().enumerate() {
            if temp.exists() {
                let _ = fs::rename(temp, &paths[index]);
            }
        }
        return Err(failure);
    }
    Ok(paths.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn expands_tokens() {
        let temp = tempfile::tempdir().unwrap();
        let a = temp.path().join("alpha.txt");
        let b = temp.path().join("beta.log");
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let pairs = preview_pairs(&[a, b], "[N]_[C:3].[E]", "", "", 7).unwrap();
        assert_eq!(pairs[0].target_name, "alpha_007.txt");
        assert_eq!(pairs[1].target_name, "beta_008.log");
    }

    #[test]
    fn rejects_duplicate_targets() {
        let temp = tempfile::tempdir().unwrap();
        let a = temp.path().join("a.txt");
        let b = temp.path().join("b.txt");
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let error = preview_pairs(&[a, b], "same.txt", "", "", 1).unwrap_err();
        assert!(error.contains("More than one"));
    }

    #[test]
    fn applies_cyclic_rename() {
        let temp = tempfile::tempdir().unwrap();
        let a = temp.path().join("a.txt");
        let b = temp.path().join("b.txt");
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let paths = vec![a.clone(), b.clone()];
        let renames = vec![
            RenamePair {
                source_name: "a.txt".into(),
                target_name: "b.txt".into(),
            },
            RenamePair {
                source_name: "b.txt".into(),
                target_name: "a.txt".into(),
            },
        ];
        multirename_apply(
            paths
                .iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect(),
            renames,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "b");
        assert_eq!(fs::read_to_string(&b).unwrap(), "a");
    }
}
