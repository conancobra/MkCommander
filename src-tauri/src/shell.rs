//! Windows shell integration: default open, open with, editing and Explorer.

use std::path::{Component, Path, PathBuf};
use std::process::Command;

use crate::preview;

/// Normalizes a shell path: trims quotes/whitespace, makes it absolute,
/// resolves `.`/`..` and duplicate separators lexically (without touching
/// the filesystem) and strips the `\\?\` verbatim prefix - ShellExecute and
/// SHObjectProperties reject verbatim paths.
fn normalize_shell_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim().trim_matches('"');
    if trimmed.is_empty() {
        return Err("No path was given.".to_string());
    }
    let mut candidate = PathBuf::from(trimmed);
    if candidate.is_relative() {
        let base = std::env::current_dir()
            .map_err(|error| format!("Could not resolve the current directory: {error}"))?;
        candidate = base.join(candidate);
    }
    let mut normalized = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    let text = normalized.to_string_lossy().into_owned();
    let cleaned = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text
    };
    Ok(PathBuf::from(cleaned))
}

#[cfg(windows)]
fn shell_execute(verb: &str, path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide = |value: &str| -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let operation = wide(verb);
    let file: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    result as isize > 32
}

#[cfg(not(windows))]
fn shell_execute(_verb: &str, _path: &Path) -> bool {
    false
}

#[cfg(windows)]
fn hidden_command(program: &str) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(not(windows))]
fn hidden_command(program: &str) -> Command {
    Command::new(program)
}

#[tauri::command]
pub fn open_default(path: String) -> Result<(), String> {
    let item = Path::new(&path);
    if !item.exists() {
        return Err(format!("File does not exist: {path}"));
    }
    if shell_execute("open", item) {
        return Ok(());
    }
    hidden_command("cmd")
        .args(["/c", "start", "", &path])
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn open_shell(path: String) -> Result<(), String> {
    let item = Path::new(&path);
    if !item.exists() {
        return Err(format!("File does not exist: {path}"));
    }
    hidden_command("cmd")
        .args(["/c", "start", "", &path])
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn open_with(path: String) -> Result<(), String> {
    let item = Path::new(&path);
    if !item.exists() {
        return Err(format!("File does not exist: {path}"));
    }
    hidden_command("rundll32.exe")
        .args(["shell32.dll,OpenAs_RunDLL", &path])
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Prints a file through the shell's standard `print` verb (the default
/// application handles the actual printing). Files only - the frontend
/// hides this entry for folders.
#[tauri::command]
pub fn print_file(path: String) -> Result<(), String> {
    let item = Path::new(&path);
    if !item.is_file() {
        return Err(format!("File does not exist: {path}"));
    }
    if shell_execute("print", item) {
        return Ok(());
    }
    Err("No print verb is registered for this file type.".to_string())
}

/// Opens the Windows properties sheet for a local file or folder.
/// The path is normalized to a clean absolute Windows path first and must
/// exist; the sheet itself is opened by `open_properties_sheet`.
#[tauri::command]
pub fn open_properties(path: String) -> Result<(), String> {
    let item = normalize_shell_path(&path)?;
    if !item.exists() {
        return Err(format!("Path does not exist: {}", item.display()));
    }
    #[cfg(windows)]
    {
        open_properties_sheet(&item)
    }
    #[cfg(not(windows))]
    {
        let _ = &item;
        Err("The properties dialog is only supported on Windows.".to_string())
    }
}

/// ShellExecuteEx with SEE_MASK_INVOKEIDLIST is the Explorer-equivalent way
/// to open the properties sheet (plain ShellExecuteW with the "properties"
/// verb fails for many items); SHObjectProperties is the direct API
/// fallback. Both failures are reported with their exact Windows error
/// codes, and the parent window handle of the foreground window is passed.
#[cfg(windows)]
fn open_properties_sheet(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::UI::Shell::{
        SHObjectProperties, ShellExecuteExW, SEE_MASK_INVOKEIDLIST, SHELLEXECUTEINFOW, SHOP_FILEPATH,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_SHOWNORMAL};

    let verb: Vec<u16> = "properties".encode_utf16().chain(std::iter::once(0)).collect();
    let file: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let hwnd = unsafe { GetForegroundWindow() };

    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_INVOKEIDLIST;
    info.hwnd = hwnd;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.nShow = SW_SHOWNORMAL as i32;
    if unsafe { ShellExecuteExW(&mut info) } != 0 {
        return Ok(());
    }
    let execute_error = unsafe { GetLastError() };
    if unsafe { SHObjectProperties(hwnd, SHOP_FILEPATH as u32, file.as_ptr(), std::ptr::null()) } != 0 {
        return Ok(());
    }
    let direct_error = unsafe { GetLastError() };
    let execute_text = std::io::Error::from_raw_os_error(execute_error as i32);
    let direct_text = std::io::Error::from_raw_os_error(direct_error as i32);
    eprintln!(
        "[properties] {} failed: ShellExecuteEx=0x{execute_error:08X} ({execute_text}); SHObjectProperties=0x{direct_error:08X} ({direct_text})",
        path.display()
    );
    Err(format!(
        "ShellExecuteEx failed with 0x{execute_error:08X} ({execute_text}); SHObjectProperties failed with 0x{direct_error:08X} ({direct_text})"
    ))
}

/// Explorer-style shortcut name next to the target: `<name> - Shortcut.lnk`,
/// then `<name> - Shortcut (2).lnk`, (3), ... until a free name is found.
fn shortcut_path_for(target: &Path) -> std::path::PathBuf {
    let dir = target.parent().map(|parent| parent.to_path_buf()).unwrap_or_default();
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "item".to_string());
    let first = dir.join(format!("{name} - Shortcut.lnk"));
    if !first.exists() {
        return first;
    }
    for index in 2.. {
        let candidate = dir.join(format!("{name} - Shortcut ({index}).lnk"));
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!()
}

fn ps_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Creates a `.lnk` shortcut to the given local file/folder in the same
/// folder (Windows Explorer style) and returns the shortcut path. Uses
/// WScript.Shell through PowerShell so no in-process COM activation is
/// needed on the command thread.
#[tauri::command]
pub fn create_shortcut(path: String) -> Result<String, String> {
    #[cfg(windows)]
    {
        let item = Path::new(&path);
        if !item.exists() {
            return Err(format!("Path does not exist: {path}"));
        }
        let shortcut = shortcut_path_for(item);
        let working_dir = item
            .parent()
            .map(|parent| parent.to_string_lossy().into_owned())
            .unwrap_or_default();
        let script = format!(
            "$ErrorActionPreference = 'Stop'; \
             $shell = New-Object -ComObject WScript.Shell; \
             $link = $shell.CreateShortcut({}); \
             $link.TargetPath = {}; \
             $link.WorkingDirectory = {}; \
             $link.Save()",
            ps_single_quote(&shortcut.to_string_lossy()),
            ps_single_quote(&path),
            ps_single_quote(&working_dir),
        );
        let status = hidden_command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .status()
            .map_err(|error| error.to_string())?;
        if !status.success() {
            return Err(format!("Creating the shortcut failed (exit code {}).", status.code().unwrap_or(-1)));
        }
        if !shortcut.exists() {
            return Err("Creating the shortcut failed.".to_string());
        }
        Ok(shortcut.to_string_lossy().into_owned())
    }
    #[cfg(not(windows))]
    {
        let _ = &path;
        Err("Shortcuts are only supported on Windows.".to_string())
    }
}

/// Builds the CF_HDROP payload (DROPFILES header + double-null-terminated
/// wide paths) for the clipboard file list.
fn build_dropfiles_bytes(paths: &[String]) -> Vec<u8> {
    const HEADER_SIZE: usize = 20;
    let mut bytes = Vec::with_capacity(HEADER_SIZE + paths.iter().map(|path| (path.len() + 1) * 2).sum::<usize>() + 2);
    bytes.extend_from_slice(&(HEADER_SIZE as u32).to_le_bytes()); // pFiles offset
    bytes.extend_from_slice(&0i32.to_le_bytes()); // pt.x
    bytes.extend_from_slice(&0i32.to_le_bytes()); // pt.y
    bytes.extend_from_slice(&0i32.to_le_bytes()); // fNC
    bytes.extend_from_slice(&1i32.to_le_bytes()); // fWide (UTF-16 paths)
    for path in paths {
        for unit in path.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes.extend_from_slice(&0u16.to_le_bytes());
    }
    bytes.extend_from_slice(&0u16.to_le_bytes());
    bytes
}

/// Puts local files/folders on the Windows clipboard as a CF_HDROP file
/// list (with Preferred DropEffect COPY/MOVE), so Explorer paste behaves
/// like a shell copy/cut of the selection.
#[tauri::command]
pub fn clipboard_set_files(paths: Vec<String>, cut: bool) -> Result<(), String> {
    if paths.is_empty() {
        return Err("No files selected.".to_string());
    }
    for path in &paths {
        if !Path::new(path).exists() {
            return Err(format!("Path does not exist: {path}"));
        }
    }
    #[cfg(windows)]
    {
        win_set_clipboard_files(&paths, cut)
    }
    #[cfg(not(windows))]
    {
        let _ = cut;
        Err("The file clipboard is only supported on Windows.".to_string())
    }
}

#[cfg(windows)]
fn win_set_clipboard_files(paths: &[String], cut: bool) -> Result<(), String> {
    use std::ffi::c_void;
    use std::ptr;
    use windows_sys::Win32::Foundation::{GlobalFree, HANDLE};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_HDROP: u32 = 15;
    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;

    unsafe fn alloc_and_write(data: &[u8]) -> Result<HANDLE, String> {
        let handle = GlobalAlloc(GMEM_MOVEABLE, data.len());
        if handle.is_null() {
            return Err("Could not allocate clipboard memory.".to_string());
        }
        let locked = GlobalLock(handle);
        if locked.is_null() {
            GlobalFree(handle);
            return Err("Could not lock clipboard memory.".to_string());
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), locked as *mut u8, data.len());
        GlobalUnlock(handle);
        Ok(handle as HANDLE)
    }

    unsafe {
        if OpenClipboard(ptr::null_mut()) == 0 {
            return Err("Could not open the clipboard.".to_string());
        }
        let result = (|| {
            if EmptyClipboard() == 0 {
                return Err("Could not empty the clipboard.".to_string());
            }
            let payload = build_dropfiles_bytes(paths);
            let drop_handle = alloc_and_write(&payload)?;
            if SetClipboardData(CF_HDROP, drop_handle).is_null() {
                GlobalFree(drop_handle as *mut c_void);
                return Err("Could not set the clipboard file list.".to_string());
            }
            // Ownership of drop_handle moved to the clipboard system.
            let effect_name: Vec<u16> = "Preferred DropEffect"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let effect_format = RegisterClipboardFormatW(effect_name.as_ptr());
            if effect_format != 0 {
                let effect = if cut { DROPEFFECT_MOVE } else { DROPEFFECT_COPY };
                if let Ok(effect_handle) = alloc_and_write(&effect.to_le_bytes()) {
                    if SetClipboardData(effect_format, effect_handle).is_null() {
                        GlobalFree(effect_handle as *mut c_void);
                    }
                }
            }
            Ok(())
        })();
        CloseClipboard();
        result
    }
}

/// File list currently on the Windows clipboard (CF_HDROP) plus whether
/// it was cut (Preferred DropEffect = MOVE) or copied. Paths that no
/// longer exist are filtered out.
#[derive(serde::Serialize)]
pub struct ClipboardFilesDto {
    pub paths: Vec<String>,
    pub cut: bool,
}

/// Parses a CF_HDROP payload (DROPFILES header + wide or ANSI paths,
/// each null-terminated, list ended by an empty string).
fn parse_dropfiles_bytes(data: &[u8]) -> Vec<String> {
    if data.len() < 20 {
        return Vec::new();
    }
    let offset = u32::from_le_bytes(data[0..4].try_into().unwrap()) as usize;
    let wide = i32::from_le_bytes(data[16..20].try_into().unwrap()) != 0;
    if offset >= data.len() {
        return Vec::new();
    }
    let mut paths = Vec::new();
    if wide {
        let units: Vec<u16> = data[offset..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        for part in units.split(|unit| *unit == 0) {
            if !part.is_empty() {
                let path = String::from_utf16_lossy(part);
                if !path.is_empty() {
                    paths.push(path);
                }
            }
        }
    } else {
        for part in data[offset..].split(|byte| *byte == 0) {
            if !part.is_empty() {
                paths.push(String::from_utf8_lossy(part).into_owned());
            }
        }
    }
    paths
}

#[tauri::command]
pub fn clipboard_get_files() -> ClipboardFilesDto {
    #[cfg(windows)]
    {
        win_get_clipboard_files()
    }
    #[cfg(not(windows))]
    {
        ClipboardFilesDto { paths: Vec::new(), cut: false }
    }
}

#[cfg(windows)]
fn win_get_clipboard_files() -> ClipboardFilesDto {
    use std::ptr;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
        RegisterClipboardFormatW,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    const CF_HDROP: u32 = 15;
    const DROPEFFECT_MOVE: u32 = 2;

    unsafe fn read_handle(handle: windows_sys::Win32::Foundation::HANDLE) -> Vec<u8> {
        let size = GlobalSize(handle as windows_sys::Win32::Foundation::HGLOBAL);
        if size == 0 {
            return Vec::new();
        }
        let locked = GlobalLock(handle as windows_sys::Win32::Foundation::HGLOBAL);
        if locked.is_null() {
            return Vec::new();
        }
        let data = std::slice::from_raw_parts(locked as *const u8, size);
        let copy = data.to_vec();
        GlobalUnlock(handle as windows_sys::Win32::Foundation::HGLOBAL);
        copy
    }

    unsafe {
        if OpenClipboard(ptr::null_mut()) == 0 {
            return ClipboardFilesDto { paths: Vec::new(), cut: false };
        }
        let result = (|| {
            let handle = GetClipboardData(CF_HDROP);
            if handle.is_null() {
                return ClipboardFilesDto { paths: Vec::new(), cut: false };
            }
            let mut paths = parse_dropfiles_bytes(&read_handle(handle));
            paths.retain(|path| Path::new(path).exists());
            let mut cut = false;
            let effect_name: Vec<u16> = "Preferred DropEffect"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let effect_format = RegisterClipboardFormatW(effect_name.as_ptr());
            if effect_format != 0 && IsClipboardFormatAvailable(effect_format) != 0 {
                let effect_handle = GetClipboardData(effect_format);
                if !effect_handle.is_null() {
                    let bytes = read_handle(effect_handle);
                    if bytes.len() >= 4 {
                        cut = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) == DROPEFFECT_MOVE;
                    }
                }
            }
            ClipboardFilesDto { paths, cut }
        })();
        CloseClipboard();
        result
    }
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    hidden_command("explorer.exe")
        .arg(format!("/select,{path}"))
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Opens a file in an editor. Text-like files always use Notepad so that
/// `.bat`, `.cmd`, `.html` and similar files are never executed by F4.
#[tauri::command]
pub fn open_in_editor(path: String) -> Result<(), String> {
    let item = Path::new(&path);
    if !item.is_file() {
        return Err(format!("File does not exist: {path}"));
    }
    if preview::is_text_path(item) {
        let notepad = std::env::var("WINDIR")
            .map(|windir| format!("{windir}\\System32\\notepad.exe"))
            .unwrap_or_else(|_| "notepad.exe".to_string());
        return hidden_command(&notepad)
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("No editor could be started: {error}"));
    }
    if shell_execute("edit", item) || shell_execute("open", item) {
        return Ok(());
    }
    Err("No editor is configured for this file type.".to_string())
}

/// Starts shell files (`.exe`, `.bat`, `.cmd`, `.com`, `.lnk`) exactly like
/// Enter/double-click in the original application.
#[tauri::command]
pub fn execute_shell_file(path: String) -> Result<(), String> {
    open_shell(path)
}

/// Opens an http(s) URL or mailto: link in the default application.
#[tauri::command]
pub fn open_url(url: &str) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:")) {
        return Err("Only http(s) and mailto URLs can be opened.".to_string());
    }
    if shell_execute("open", Path::new(url)) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        return hidden_command("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string());
    }
    #[cfg(not(windows))]
    {
        let program = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        Command::new(program)
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropfiles_payload_layout() {
        let bytes = build_dropfiles_bytes(&["C:\\a.txt".to_string(), "D:\\ordner".to_string()]);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 20);
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1); // fWide
        let body: Vec<u16> = bytes[20..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        let text = String::from_utf16_lossy(&body);
        assert_eq!(text, "C:\\a.txt\0D:\\ordner\0\0");
    }

    #[test]
    fn shortcut_path_skips_existing_names() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("datei.txt");
        std::fs::write(&target, b"x").unwrap();
        let first = shortcut_path_for(&target);
        assert_eq!(first.file_name().unwrap(), "datei.txt - Shortcut.lnk");
        std::fs::write(&first, b"").unwrap();
        let second = shortcut_path_for(&target);
        assert_eq!(second.file_name().unwrap(), "datei.txt - Shortcut (2).lnk");
    }

    #[test]
    fn parse_dropfiles_round_trip() {
        let bytes = build_dropfiles_bytes(&["C:\\a.txt".to_string(), "D:\\ordner\\b.bin".to_string()]);
        assert_eq!(
            parse_dropfiles_bytes(&bytes),
            vec!["C:\\a.txt".to_string(), "D:\\ordner\\b.bin".to_string()]
        );
        assert!(parse_dropfiles_bytes(&[1, 2, 3]).is_empty());
    }

    #[test]
    fn powershell_single_quote_escaping() {
        assert_eq!(ps_single_quote("C:\\it's.txt"), "'C:\\it''s.txt'");
    }

    #[test]
    fn normalizes_shell_paths() {
        assert_eq!(
            normalize_shell_path(r#"  "C:\foo\\bar\..\baz"  "#).unwrap(),
            PathBuf::from(r"C:\foo\baz")
        );
        assert_eq!(
            normalize_shell_path(r"\\?\C:\foo\bar").unwrap(),
            PathBuf::from(r"C:\foo\bar")
        );
        assert_eq!(
            normalize_shell_path(r"\\?\UNC\server\share\dir").unwrap(),
            PathBuf::from(r"\\server\share\dir")
        );
        assert!(normalize_shell_path("   ").is_err());
        assert!(normalize_shell_path(r"relative\file.txt").unwrap().is_absolute());
    }
}

#[tauri::command]
pub fn system_beep() {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Diagnostics::Debug::MessageBeep(0xFFFF_FFFF);
    }
}
