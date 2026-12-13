//! Text preview decoding and preview type detection.

use std::fs;
use std::io::Read;
use std::path::Path;

use encoding_rs::WINDOWS_1252;
use serde::Serialize;

use crate::util;

pub const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewInfo {
    pub supported: bool,
    pub kind: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreview {
    pub content: String,
    pub truncated: bool,
    pub encoding: String,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum DiffKind {
    Same,
    Changed,
    Added,
    Removed,
}

/// One aligned row of the side-by-side diff. `leftIndex`/`rightIndex` point
/// into `leftLines`/`rightLines`; a missing index means the line does not
/// exist on that side (added or removed line).
#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct DiffRow {
    pub kind: DiffKind,
    pub left_index: Option<usize>,
    pub right_index: Option<usize>,
}

impl DiffRow {
    fn same(left: usize, right: usize) -> Self {
        Self { kind: DiffKind::Same, left_index: Some(left), right_index: Some(right) }
    }

    fn changed(left: usize, right: usize) -> Self {
        Self { kind: DiffKind::Changed, left_index: Some(left), right_index: Some(right) }
    }

    fn added(right: usize) -> Self {
        Self { kind: DiffKind::Added, left_index: None, right_index: Some(right) }
    }

    fn removed(left: usize) -> Self {
        Self { kind: DiffKind::Removed, left_index: Some(left), right_index: None }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPair {
    pub left_lines: Vec<String>,
    pub right_lines: Vec<String>,
    pub rows: Vec<DiffRow>,
    pub added: usize,
    pub removed: usize,
    pub changed: usize,
}

const IMAGE_TYPES: &[&str] = &["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico"];
const AUDIO_TYPES: &[&str] = &["mp3", "m4a", "aac", "wav", "aif", "aiff", "ogg", "flac", "opus"];
const VIDEO_TYPES: &[&str] = &["mp4", "m4v", "mov", "webm", "fxm", "flv", "mpg", "mpeg", "avi", "wmv", "asf"];
const TEXT_TYPES: &[&str] = &["txt", "bat", "cmd", "log", "md", "json", "xml", "html", "htm", "css", "js", "ts", "toml", "ini", "cfg", "yml", "yaml", "csv"];

fn likely_text(path: &Path) -> bool {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let mut sample = [0u8; 8192];
    let read = match file.read(&mut sample) {
        Ok(read) => read,
        Err(_) => return false,
    };
    let sample = &sample[..read];
    if sample.is_empty() {
        return true;
    }
    let utf16_bom = sample.len() >= 2
        && ((sample[0] == 0xff && sample[1] == 0xfe) || (sample[0] == 0xfe && sample[1] == 0xff));
    if utf16_bom {
        return true;
    }
    let mut control_bytes = 0usize;
    for value in sample {
        if *value == 0 {
            return false;
        }
        if *value < 0x20
            && *value != b'\t'
            && *value != b'\n'
            && *value != b'\r'
            && *value != 0x0c
        {
            control_bytes += 1;
        }
    }
    control_bytes * 100 <= sample.len()
}

pub(crate) fn is_text_path(path: &Path) -> bool {
    let name = util::file_name(path);
    let extension = util::extension(&name);
    TEXT_TYPES.contains(&extension.as_str()) || likely_text(path)
}

fn preview_kind(path: &Path) -> String {
    let extension = util::extension(&util::file_name(path));
    if extension == "pdf" {
        "pdf".into()
    } else if IMAGE_TYPES.contains(&extension.as_str()) {
        "image".into()
    } else if AUDIO_TYPES.contains(&extension.as_str()) {
        "audio".into()
    } else if VIDEO_TYPES.contains(&extension.as_str()) {
        "video".into()
    } else if is_text_path(path) {
        "text".into()
    } else {
        "unsupported".into()
    }
}

#[tauri::command]
pub fn preview_info(path: String) -> PreviewInfo {
    let kind = preview_kind(Path::new(&path));
    PreviewInfo {
        supported: kind != "unsupported",
        kind,
    }
}

#[tauri::command]
pub fn is_text_file(path: String) -> bool {
    is_text_path(Path::new(&path))
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let mut units = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        units.push(if little_endian {
            u16::from_le_bytes([chunk[0], chunk[1]])
        } else {
            u16::from_be_bytes([chunk[0], chunk[1]])
        });
    }
    String::from_utf16_lossy(&units)
}

pub fn decode_bytes(bytes: &[u8], batch_file: bool) -> (String, String) {
    if bytes.len() >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf {
        let (text, _, _) = encoding_rs::UTF_8.decode(&bytes[3..]);
        return (text.to_string(), "UTF-8 BOM".into());
    }
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        return (decode_utf16(&bytes[2..], true), "UTF-16 LE".into());
    }
    if bytes.len() >= 2 && bytes[0] == 0xfe && bytes[1] == 0xff {
        return (decode_utf16(&bytes[2..], false), "UTF-16 BE".into());
    }
    if batch_file {
        let (text, _, _) = WINDOWS_1252.decode(bytes);
        return (text.to_string(), "Windows-1252".into());
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => (text.to_string(), "UTF-8".into()),
        Err(_) => {
            let (text, _, _) = WINDOWS_1252.decode(bytes);
            (text.to_string(), "Windows-1252".into())
        }
    }
}

#[tauri::command]
pub fn read_text_preview(path: String) -> Result<TextPreview, String> {
    let file_path = Path::new(&path);
    let mut file = fs::File::open(file_path).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    file.by_ref()
        .take((MAX_TEXT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    let truncated = bytes.len() > MAX_TEXT_BYTES;
    bytes.truncate(MAX_TEXT_BYTES);
    let batch = util::extension(&util::file_name(file_path)) == "bat";
    let (mut content, encoding) = decode_bytes(&bytes, batch);
    if truncated {
        content.push_str("\n[Content truncated: preview limited to 2 MB.]");
    }
    Ok(TextPreview {
        content,
        truncated,
        encoding,
    })
}

#[tauri::command]
pub fn read_text_pair(left: String, right: String) -> Result<TextPair, String> {
    const LIMIT: u64 = 5_000_000;
    for path in [&left, &right] {
        let size = fs::metadata(path).map_err(|error| error.to_string())?.len();
        if size > LIMIT {
            return Err("Files over 5 MB are not supported in the detail view yet.".into());
        }
    }
    let left_text = fs::read_to_string(&left).map_err(|error| error.to_string())?;
    let right_text = fs::read_to_string(&right).map_err(|error| error.to_string())?;
    if left_text.contains('\0') || right_text.contains('\0') {
        return Err(
            "At least one file appears to be binary. A text view is not possible.".into(),
        );
    }
    let left_lines: Vec<String> = split_lines(&left_text);
    let right_lines: Vec<String> = split_lines(&right_text);
    let rows = diff_lines(&left_lines, &right_lines);
    let mut added = 0usize;
    let mut removed = 0usize;
    let mut changed = 0usize;
    for row in &rows {
        match row.kind {
            DiffKind::Added => added += 1,
            DiffKind::Removed => removed += 1,
            DiffKind::Changed => changed += 1,
            DiffKind::Same => {}
        }
    }
    Ok(TextPair {
        left_lines,
        right_lines,
        rows,
        added,
        removed,
        changed,
    })
}

/// Upper bound for the dynamic-programming LCS fallback. Larger blocks are
/// paired line by line instead, which keeps the command responsive.
const MAX_LCS_CELLS: usize = 2_000_000;

/// Maximum nesting of anchor-based region splits before falling back to the
/// local LCS/pairwise comparison (protects against pathological inputs).
const MAX_DIFF_DEPTH: usize = 64;

/// Above this many lines the unique-anchor map is skipped to bound memory;
/// local edits are still handled by the common prefix/suffix trimming.
const MAX_ANCHOR_LINES: usize = 100_000;

/// Computes an aligned line diff. Equal prefix/suffix runs, unique-line anchors
/// and a bounded LCS keep insertions/deletions local, so an inserted line does
/// not mark the rest of the file as different.
fn diff_lines(left: &[String], right: &[String]) -> Vec<DiffRow> {
    let mut rows = Vec::with_capacity(left.len().max(right.len()));
    diff_region(left, right, 0, 0, 0, &mut rows);
    coalesce_changes(rows)
}

fn diff_region(
    left: &[String],
    right: &[String],
    left_offset: usize,
    right_offset: usize,
    depth: usize,
    rows: &mut Vec<DiffRow>,
) {
    let mut start = 0;
    while start < left.len() && start < right.len() && left[start] == right[start] {
        rows.push(DiffRow::same(left_offset + start, right_offset + start));
        start += 1;
    }
    let left = &left[start..];
    let right = &right[start..];
    let left_offset = left_offset + start;
    let right_offset = right_offset + start;

    let mut suffix = 0;
    while suffix < left.len()
        && suffix < right.len()
        && left[left.len() - 1 - suffix] == right[right.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let left_mid = &left[..left.len() - suffix];
    let right_mid = &right[..right.len() - suffix];

    if left_mid.is_empty() {
        for index in 0..right_mid.len() {
            rows.push(DiffRow::added(right_offset + index));
        }
    } else if right_mid.is_empty() {
        for index in 0..left_mid.len() {
            rows.push(DiffRow::removed(left_offset + index));
        }
    } else {
        let anchors = if left_mid.len().saturating_add(right_mid.len()) <= MAX_ANCHOR_LINES {
            unique_anchors(left_mid, right_mid)
        } else {
            Vec::new()
        };
        if !anchors.is_empty() && depth < MAX_DIFF_DEPTH {
            let mut previous_left = 0;
            let mut previous_right = 0;
            for (anchor_left, anchor_right) in anchors {
                diff_region(
                    &left_mid[previous_left..anchor_left],
                    &right_mid[previous_right..anchor_right],
                    left_offset + previous_left,
                    right_offset + previous_right,
                    depth + 1,
                    rows,
                );
                rows.push(DiffRow::same(
                    left_offset + anchor_left,
                    right_offset + anchor_right,
                ));
                previous_left = anchor_left + 1;
                previous_right = anchor_right + 1;
            }
            diff_region(
                &left_mid[previous_left..],
                &right_mid[previous_right..],
                left_offset + previous_left,
                right_offset + previous_right,
                depth + 1,
                rows,
            );
        } else if left_mid.len().saturating_mul(right_mid.len()) <= MAX_LCS_CELLS {
            lcs_rows(left_mid, right_mid, left_offset, right_offset, rows);
        } else {
            let max = left_mid.len().max(right_mid.len());
            for index in 0..max {
                match (index < left_mid.len(), index < right_mid.len()) {
                    (true, true) => rows.push(DiffRow::changed(left_offset + index, right_offset + index)),
                    (true, false) => rows.push(DiffRow::removed(left_offset + index)),
                    (false, true) => rows.push(DiffRow::added(right_offset + index)),
                    (false, false) => {}
                }
            }
        }
    }

    for index in 0..suffix {
        rows.push(DiffRow::same(
            left_offset + left_mid.len() + index,
            right_offset + right_mid.len() + index,
        ));
    }
}

/// Lines that occur exactly once on both sides are reliable anchors. Greedy
/// ascending order is enough to split the file into small local diff regions.
fn unique_anchors(left: &[String], right: &[String]) -> Vec<(usize, usize)> {
    use std::collections::HashMap;

    // value: (left count, left index, right count, right index)
    let mut counts: HashMap<&str, (usize, usize, usize, usize)> = HashMap::new();
    for (index, line) in left.iter().enumerate() {
        let entry = counts.entry(line.as_str()).or_insert((0, usize::MAX, 0, usize::MAX));
        entry.0 += 1;
        entry.1 = if entry.0 == 1 { index } else { usize::MAX };
    }
    for (index, line) in right.iter().enumerate() {
        if let Some(entry) = counts.get_mut(line.as_str()) {
            entry.2 += 1;
            entry.3 = if entry.2 == 1 { index } else { usize::MAX };
        }
    }

    let mut anchors = Vec::new();
    let mut last_right = 0usize;
    let mut have_anchor = false;
    for (index, line) in left.iter().enumerate() {
        if let Some(&(left_count, left_index, right_count, right_index)) = counts.get(line.as_str())
        {
            if left_count == 1
                && right_count == 1
                && left_index == index
                && (!have_anchor || right_index > last_right)
            {
                anchors.push((index, right_index));
                last_right = right_index;
                have_anchor = true;
            }
        }
    }
    anchors
}

fn lcs_rows(
    left: &[String],
    right: &[String],
    left_offset: usize,
    right_offset: usize,
    rows: &mut Vec<DiffRow>,
) {
    let n = left.len();
    let m = right.len();
    let stride = m + 1;
    let mut table = vec![0u32; (n + 1) * stride];
    for i in 1..=n {
        for j in 1..=m {
            table[i * stride + j] = if left[i - 1] == right[j - 1] {
                table[(i - 1) * stride + (j - 1)] + 1
            } else {
                table[(i - 1) * stride + j].max(table[i * stride + (j - 1)])
            };
        }
    }

    let mut reversed = Vec::with_capacity(n + m);
    let (mut i, mut j) = (n, m);
    while i > 0 || j > 0 {
        if i > 0 && j > 0 && left[i - 1] == right[j - 1] {
            reversed.push(DiffRow::same(left_offset + i - 1, right_offset + j - 1));
            i -= 1;
            j -= 1;
        } else if i > 0 && (j == 0 || table[(i - 1) * stride + j] >= table[i * stride + (j - 1)]) {
            reversed.push(DiffRow::removed(left_offset + i - 1));
            i -= 1;
        } else {
            reversed.push(DiffRow::added(right_offset + j - 1));
            j -= 1;
        }
    }
    rows.extend(reversed.into_iter().rev());
}

/// Pairs adjacent removed/added lines into `Changed` rows, so a replaced line
/// is shown once on both sides instead of as a deletion plus an insertion.
fn coalesce_changes(rows: Vec<DiffRow>) -> Vec<DiffRow> {
    let mut result = Vec::with_capacity(rows.len());
    let mut index = 0;
    while index < rows.len() {
        if rows[index].kind == DiffKind::Same {
            result.push(rows[index]);
            index += 1;
            continue;
        }
        let start = index;
        while index < rows.len() && rows[index].kind != DiffKind::Same {
            index += 1;
        }
        let block = &rows[start..index];
        let lefts: Vec<DiffRow> = block.iter().filter(|row| row.left_index.is_some()).copied().collect();
        let rights: Vec<DiffRow> = block.iter().filter(|row| row.right_index.is_some()).copied().collect();
        let pairs = lefts.len().min(rights.len());
        for (left, right) in lefts.iter().take(pairs).zip(rights.iter().take(pairs)) {
            result.push(DiffRow::changed(
                left.left_index.unwrap_or_default(),
                right.right_index.unwrap_or_default(),
            ));
        }
        for row in lefts.iter().skip(pairs) {
            result.push(DiffRow::removed(row.left_index.unwrap_or_default()));
        }
        for row in rights.iter().skip(pairs) {
            result.push(DiffRow::added(row.right_index.unwrap_or_default()));
        }
    }
    result
}

fn split_lines(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
        .collect();
    if text.ends_with('\n') {
        lines.pop();
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_and_windows_1252() {
        let (text, encoding) = decode_bytes("Grüße".as_bytes(), false);
        assert_eq!(text, "Grüße");
        assert_eq!(encoding, "UTF-8");
        let (text, encoding) = decode_bytes(&[0x47, 0x72, 0xfc, 0xdf, 0x65], false);
        assert_eq!(text, "Grüße");
        assert_eq!(encoding, "Windows-1252");
    }

    #[test]
    fn decodes_utf16() {
        let mut bytes = vec![0xff, 0xfe];
        for unit in "Hallo".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let (text, encoding) = decode_bytes(&bytes, false);
        assert_eq!(text, "Hallo");
        assert_eq!(encoding, "UTF-16 LE");
    }

    #[test]
    fn detects_text_content() {
        let temp = tempfile::tempdir().unwrap();
        let text = temp.path().join("a.bin");
        fs::write(&text, b"plain text\nsecond line").unwrap();
        assert!(likely_text(&text));
        let binary = temp.path().join("b.bin");
        fs::write(&binary, [0u8, 1, 2, 3, 0, 5]).unwrap();
        assert!(!likely_text(&binary));
    }

    fn lines(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn kinds(rows: &[DiffRow]) -> Vec<DiffKind> {
        rows.iter().map(|row| row.kind).collect()
    }

    #[test]
    fn diff_keeps_suffix_equal_after_insertion() {
        let left = lines(&["alpha", "beta", "gamma"]);
        let right = lines(&["alpha", "inserted", "beta", "gamma"]);
        let rows = diff_lines(&left, &right);
        assert_eq!(
            kinds(&rows),
            vec![
                DiffKind::Same,
                DiffKind::Added,
                DiffKind::Same,
                DiffKind::Same
            ]
        );
        assert_eq!(rows[1].left_index, None);
        assert_eq!(rows[1].right_index, Some(1));
        assert_eq!(rows[2].left_index, Some(1));
        assert_eq!(rows[2].right_index, Some(2));
        assert_eq!(rows[3].left_index, Some(2));
        assert_eq!(rows[3].right_index, Some(3));
    }

    #[test]
    fn diff_marks_only_the_replaced_line() {
        let left = lines(&["one", "two", "three", "four"]);
        let right = lines(&["one", "TWO", "three", "four"]);
        let rows = diff_lines(&left, &right);
        assert_eq!(
            kinds(&rows),
            vec![
                DiffKind::Same,
                DiffKind::Changed,
                DiffKind::Same,
                DiffKind::Same
            ]
        );
        assert_eq!(rows[1].left_index, Some(1));
        assert_eq!(rows[1].right_index, Some(1));
    }

    #[test]
    fn diff_marks_only_the_deleted_line() {
        let left = lines(&["one", "two", "three", "four"]);
        let right = lines(&["one", "three", "four"]);
        let rows = diff_lines(&left, &right);
        assert_eq!(
            kinds(&rows),
            vec![
                DiffKind::Same,
                DiffKind::Removed,
                DiffKind::Same,
                DiffKind::Same
            ]
        );
        assert_eq!(rows[1].left_index, Some(1));
        assert_eq!(rows[1].right_index, None);
    }

    #[test]
    fn diff_handles_scattered_changes() {
        let left = lines(&["a", "b", "c", "d", "e", "f"]);
        let right = lines(&["a", "b", "insert", "c", "d", "E", "f", "tail"]);
        let rows = diff_lines(&left, &right);
        let changed = rows.iter().filter(|row| row.kind != DiffKind::Same).count();
        // one inserted line, one replaced line and one appended line
        assert_eq!(changed, 3);
        assert_eq!(rows.iter().filter(|row| row.kind == DiffKind::Added).count(), 2);
        assert_eq!(rows.iter().filter(|row| row.kind == DiffKind::Changed).count(), 1);
        assert_eq!(rows.last().map(|row| row.kind), Some(DiffKind::Added));
    }

    #[test]
    fn diff_of_identical_files_has_no_changes() {
        let left = lines(&["same", "content", "here"]);
        let rows = diff_lines(&left, &left);
        assert!(rows.iter().all(|row| row.kind == DiffKind::Same));
        assert_eq!(rows.len(), 3);
    }
}
