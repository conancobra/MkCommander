//! Windows shell integration: default open, open with, editing and Explorer.

use std::path::Path;
use std::process::Command;

use crate::preview;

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

#[tauri::command]
pub fn system_beep() {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Diagnostics::Debug::MessageBeep(0xFFFF_FFFF);
    }
}
