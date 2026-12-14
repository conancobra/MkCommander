//! Integrated terminal: one real interactive PowerShell session behind a
//! PTY (ConPTY via `portable-pty`), so typing, echo, prompt redraws,
//! Ctrl+C, arrow-key editing/history and programs behave like in a console.
//! Raw output bytes are streamed unchanged (base64) via the
//! `terminal-output` event; the frontend renders them with xterm.js, which
//! handles ANSI/VT sequences including `cls`/`clear` itself.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, PtySize};
use serde::Serialize;

use tauri::{AppHandle, Emitter, State};

use base64::{engine::general_purpose::STANDARD, Engine as _};

use crate::mise::{find_in_path, run_process_with_cwd, MiseResult};
use crate::state::AppState;

pub struct TerminalSession {
    pub id: String,
    pub child: Box<dyn Child + Send + Sync>,
    pub killer: Box<dyn ChildKiller + Send + Sync>,
    pub writer: Option<Box<dyn Write + Send>>,
    // The PTY master must stay alive for the whole session: dropping it
    // closes the ConPTY pseudoconsole and the shell exits (subsequent
    // writes then fail with "pipe is being closed", os error 232), even
    // though reader/writer clones exist.
    pub master: Box<dyn portable_pty::MasterPty + Send>,
}

/// Raw PTY output chunk. Bytes travel base64-encoded so multi-byte
/// characters and escape sequences arrive intact; the frontend decodes
/// with a streaming UTF-8 decoder into xterm.js.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalOutputEvent {
    job_id: String,
    stream: String,
    data: String,
}

fn emit_terminal(app: &AppHandle, session_id: &str, bytes: &[u8]) {
    let _ = app.emit(
        "terminal-output",
        TerminalOutputEvent {
            job_id: session_id.to_string(),
            stream: "stdout".to_string(),
            data: STANDARD.encode(bytes),
        },
    );
}

fn powershell_path() -> PathBuf {
    if let Some(found) = find_in_path("powershell.exe") {
        return found;
    }
    if let Some(root) = std::env::var_os("SystemRoot") {
        let candidate = PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("powershell.exe")
}

fn stop_session(session: &mut TerminalSession) {
    session.writer.take();
    let _ = session.killer.kill();
    match session.child.wait() {
        Ok(status) => eprintln!("[terminal] session {} stopped, exit status: {:?}", session.id, status),
        Err(error) => eprintln!("[terminal] session {} stopped, wait error: {error}", session.id),
    }
}

/// Normalizes the requested working directory: strips a leading slash
/// before a drive letter (`/C:\...` -> `C:\...`) and falls back to the
/// home directory when the result is not an existing directory.
fn normalize_cwd(cwd: &str) -> PathBuf {
    let trimmed = cwd.trim();
    let bytes = trimmed.as_bytes();
    let candidate = if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        &trimmed[1..]
    } else {
        trimmed
    };
    if !candidate.is_empty() && Path::new(candidate).is_dir() {
        PathBuf::from(candidate)
    } else {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
    }
}

#[tauri::command]
pub fn terminal_open(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<String, String> {
    let directory = normalize_cwd(&cwd);

    let mut slot = state.terminal.lock().map_err(|_| "Terminal state locked.".to_string())?;
    if let Some(mut old) = slot.take() {
        stop_session(&mut old);
    }

    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let session_id = format!("terminal-{millis}");

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.unwrap_or(24).max(2),
            cols: cols.unwrap_or(80).max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| format!("Terminal could not be created: {error}"))?;

    let mut command = CommandBuilder::new(powershell_path());
    command.args(["-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass"]);
    command.cwd(&directory);
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("PowerShell could not be started: {error}"))?;
    let killer = child.clone_killer();
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| format!("Terminal input could not be opened: {error}"))?;
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| format!("Terminal output could not be opened: {error}"))?;
    drop(pair.slave);
    // Keep the master handle itself alive inside the session (see the
    // TerminalSession field comment): dropping it here would close the
    // ConPTY pseudoconsole right after opening.
    let master = pair.master;

    let reader_app = app.clone();
    let reader_id = session_id.clone();
    thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    eprintln!("[terminal] session {reader_id} output closed (shell exited)");
                    break;
                }
                Err(error) => {
                    eprintln!("[terminal] session {reader_id} output error: {error}");
                    break;
                }
                Ok(count) => {
                    emit_terminal(&reader_app, &reader_id, &buffer[..count]);
                }
            }
        }
    });

    *slot = Some(TerminalSession {
        id: session_id.clone(),
        child,
        killer,
        writer: Some(writer),
        master,
    });
    Ok(session_id)
}

/// Writes raw input (keystrokes, control sequences such as Ctrl+C or
/// arrow-key escapes) to the PTY exactly as given - no newline is added.
#[tauri::command]
pub fn terminal_write(state: State<'_, AppState>, session_id: String, line: String) -> Result<(), String> {
    let mut slot = state.terminal.lock().map_err(|_| "Terminal state locked.".to_string())?;
    let write_result = {
        let session = slot
            .as_mut()
            .filter(|session| session.id == session_id)
            .ok_or_else(|| "Terminal session is not running. Reopen the terminal.".to_string())?;
        let writer = session
            .writer
            .as_mut()
            .ok_or_else(|| "Terminal input is closed.".to_string())?;
        writer.write_all(line.as_bytes()).and_then(|_| writer.flush())
    };
    match write_result {
        Ok(()) => Ok(()),
        Err(error) => {
            // Broken pipe (e.g. os error 232): the shell has exited. Drop
            // the dead session instead of reporting the same error on every
            // following keystroke; the UI shows the ended state once and
            // can restart the shell with Enter.
            eprintln!("[terminal] session {session_id} write failed, marking ended: {error}");
            if let Some(mut dead) = slot.take() {
                stop_session(&mut dead);
            }
            Err(format!("Terminal session has ended ({error}). Press Enter to restart it."))
        }
    }
}

fn validate_clone_url(url: &str) -> Result<(), String> {
    let url = url.trim();
    if url.is_empty() || url.starts_with('-') {
        return Err("Please enter a valid Git repository URL.".to_string());
    }
    if url.chars().any(|character| character.is_whitespace() || character.is_control()) {
        return Err("The Git URL must not contain spaces or control characters.".to_string());
    }
    Ok(())
}

fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && !token.starts_with('-')
        && token.chars().all(|character| !character.is_whitespace() && !character.is_control())
}

fn validate_git_args(args: &[String]) -> Result<(), String> {
    let invalid = || "Invalid Git command.".to_string();
    let Some(command) = args.first().map(|value| value.as_str()) else {
        return Err(invalid());
    };
    let rest = &args[1..];
    match command {
        "clone" => {
            if rest.len() == 1 && validate_clone_url(&rest[0]).is_ok() {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        "remote" => {
            let ok = rest.len() == 3
                && (rest[0] == "add" || rest[0] == "set-url")
                && rest[1] == "origin"
                && validate_clone_url(&rest[2]).is_ok();
            if ok { Ok(()) } else { Err(invalid()) }
        }
        "fetch" | "ls-remote" => {
            if rest.len() <= 1 && rest.iter().all(|token| valid_token(token)) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        "pull" => {
            if rest.len() <= 2 && rest.iter().all(|token| valid_token(token)) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        "push" => {
            let ok = !rest.is_empty()
                && rest.len() <= 4
                && rest.iter().all(|token| {
                    token == "--tags" || token == "--delete" || token == "-u" || valid_token(token)
                });
            if ok { Ok(()) } else { Err(invalid()) }
        }
        "status" => {
            let ok = rest.len() <= 2
                && rest.iter().all(|token| token == "--short" || token == "--branch");
            if ok { Ok(()) } else { Err(invalid()) }
        }
        "branch" => {
            if rest.is_empty() || rest.iter().eq(["-a"]) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        "tag" => {
            if rest.is_empty() || rest.iter().eq(["--sort=-v:refname"]) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        _ => Err(invalid()),
    }
}

fn git_program() -> Result<PathBuf, String> {
    find_in_path("git.exe")
        .or_else(|| find_in_path("git"))
        .ok_or_else(|| "Git is not installed or not on PATH.".to_string())
}

/// Runs an allowlisted Git command inside `cwd`, streaming output via the
/// existing `mise-output` event channel (shared with the mise console).
/// Every argument is a single argv entry (no shell), so values cannot
/// inject additional commands.
#[tauri::command]
pub async fn git_exec(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    args: Vec<String>,
    cwd: String,
) -> Result<MiseResult, String> {
    validate_git_args(&args)?;
    let directory = PathBuf::from(&cwd);
    if !directory.is_dir() {
        return Err(format!("Git directory does not exist: {cwd}"));
    }
    let program = git_program()?;
    let cancel = state.cancellation(&job_id);
    state.clear_cancellation(&job_id);
    let value = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_process_with_cwd(&app, &value, &program, &args, cancel, Some(&directory))
    })
    .await
    .map_err(|error| format!("git task failed: {error}"))?;
    state.clear_cancellation(&job_id);
    result
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitContext {
    pub is_repo: bool,
    pub current_branch: String,
    pub branches: Vec<String>,
    pub tags: Vec<String>,
    pub remotes: Vec<String>,
}

/// Reads repository facts (current branch, local branches, tags) for the
/// dynamic option dropdowns of the pane Git bars.
#[tauri::command]
pub async fn git_context(app: AppHandle, cwd: String) -> Result<GitContext, String> {
    let directory = PathBuf::from(&cwd);
    if !directory.is_dir() {
        return Err(format!("Git directory does not exist: {cwd}"));
    }
    let program = git_program()?;
    tauri::async_runtime::spawn_blocking(move || {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0);
        let job_id = format!("git-context-{millis}");
        let run = |arguments: &[&str]| -> Option<String> {
            let owned: Vec<String> = arguments.iter().map(|value| (*value).to_string()).collect();
            let result = run_process_with_cwd(
                &app,
                &job_id,
                &program,
                &owned,
                Arc::new(AtomicBool::new(false)),
                Some(&directory),
            )
            .ok()?;
            result.success.then(|| result.stdout)
        };
        let inside = run(&["rev-parse", "--is-inside-work-tree"])
            .map(|output| output.trim() == "true")
            .unwrap_or(false);
        if !inside {
            return GitContext {
                is_repo: false,
                current_branch: String::new(),
                branches: Vec::new(),
                tags: Vec::new(),
                remotes: Vec::new(),
            };
        }
        let current_branch = run(&["branch", "--show-current"])
            .map(|output| output.trim().to_string())
            .unwrap_or_default();
        let lines = |output: Option<String>| -> Vec<String> {
            output
                .unwrap_or_default()
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .take(200)
                .map(str::to_string)
                .collect()
        };
        GitContext {
            is_repo: true,
            branches: lines(run(&["branch", "--format=%(refname:short)"])),
            tags: lines(run(&["tag", "--list"])),
            remotes: lines(run(&["remote"])),
            current_branch,
        }
    })
    .await
    .map_err(|error| format!("git context task failed: {error}"))
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let slot = state.terminal.lock().map_err(|_| "Terminal state locked.".to_string())?;
    let session = slot
        .as_ref()
        .filter(|session| session.id == session_id)
        .ok_or_else(|| "Terminal session is not running. Reopen the terminal.".to_string())?;
    session
        .master
        .resize(PtySize {
            rows: rows.max(2),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| format!("Terminal resize failed: {error}"))
}

#[tauri::command]
pub fn terminal_close(state: State<'_, AppState>, session_id: String) {
    if let Ok(mut slot) = state.terminal.lock() {
        let matches = slot.as_ref().map(|session| session.id == session_id).unwrap_or(false);
        if matches {
            if let Some(mut session) = slot.take() {
                stop_session(&mut session);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::sync::mpsc;
    use std::time::Duration;

    use portable_pty::{native_pty_system, CommandBuilder, PtySize};

    use super::{powershell_path, validate_clone_url, validate_git_args};

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    #[test]
    fn pty_shell_stays_alive_and_echoes_output() {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty");
        let mut command = CommandBuilder::new(powershell_path());
        command.args(["-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass"]);
        command.cwd(std::env::temp_dir());
        let mut child = pair.slave.spawn_command(command).expect("spawn powershell");
        let mut killer = child.clone_killer();
        let mut writer = pair.master.take_writer().expect("writer");
        let mut reader = pair.master.try_clone_reader().expect("reader");
        // Mirror production: keep the master handle alive in the session;
        // dropping it closes the ConPTY pseudoconsole (os error 232).
        let _master = pair.master;
        drop(pair.slave);

        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 4096];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        let _ = tx.send(String::from_utf8_lossy(&buffer[..count]).into_owned());
                    }
                }
            }
        });

        writer
            .write_all(b"Write-Output 'pty-ok'\r")
            .expect("write to PTY");
        writer.flush().expect("flush PTY");

        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        let mut seen = String::new();
        while std::time::Instant::now() < deadline && !seen.contains("pty-ok") {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(chunk) => seen.push_str(&chunk),
                Err(_) => {}
            }
        }
        assert!(seen.contains("pty-ok"), "PTY output did not contain marker: {seen:?}");
        assert!(child.try_wait().expect("try_wait").is_none(), "shell exited prematurely");
        let _ = killer.kill();
        let _ = child.wait();
    }

    #[test]
    fn accepts_https_and_ssh_urls() {
        assert!(validate_clone_url("https://github.com/conancobra/MkCommander.git").is_ok());
        assert!(validate_clone_url("git@github.com:conancobra/MkCommander.git").is_ok());
    }

    #[test]
    fn rejects_options_and_spaces() {
        assert!(validate_clone_url("-oProxyCommand=evil").is_err());
        assert!(validate_clone_url("https://example.com/a b.git").is_err());
        assert!(validate_clone_url("").is_err());
    }

    #[test]
    fn accepts_composed_git_commands() {
        assert!(validate_git_args(&args(&["clone", "https://github.com/a/b.git"])).is_ok());
        assert!(validate_git_args(&args(&["remote", "add", "origin", "https://github.com/a/b.git"])).is_ok());
        assert!(validate_git_args(&args(&["remote", "set-url", "origin", "git@github.com:a/b.git"])).is_ok());
        assert!(validate_git_args(&args(&["fetch"])).is_ok());
        assert!(validate_git_args(&args(&["pull", "origin", "main"])).is_ok());
        assert!(validate_git_args(&args(&["push", "-u", "origin", "feature/x"])).is_ok());
        assert!(validate_git_args(&args(&["push", "origin", "--tags"])).is_ok());
        assert!(validate_git_args(&args(&["push", "origin", "--delete", "old"])).is_ok());
        assert!(validate_git_args(&args(&["push", "origin", "main:dev"])).is_ok());
        assert!(validate_git_args(&args(&["ls-remote", "https://github.com/a/b.git"])).is_ok());
        assert!(validate_git_args(&args(&["status"])).is_ok());
        assert!(validate_git_args(&args(&["status", "--short"])).is_ok());
        assert!(validate_git_args(&args(&["branch", "-a"])).is_ok());
        assert!(validate_git_args(&args(&["tag", "--sort=-v:refname"])).is_ok());
    }

    #[test]
    fn rejects_unlisted_git_commands_and_flags() {
        assert!(validate_git_args(&args(&["reset", "--hard"])).is_err());
        assert!(validate_git_args(&args(&["push", "--force", "origin", "main"])).is_err());
        assert!(validate_git_args(&args(&["clone", "-oProxyCommand=evil", "x"])).is_err());
        assert!(validate_git_args(&args(&["remote", "remove", "origin"])).is_err());
        assert!(validate_git_args(&args(&["status", "origin"])).is_err());
        assert!(validate_git_args(&args(&["branch", "-d", "feature"])).is_err());
        assert!(validate_git_args(&args(&[])).is_err());
    }
}
