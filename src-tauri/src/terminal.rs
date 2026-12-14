//! Integrated terminal: one persistent PowerShell session for the right pane.
//!
//! The session reuses the output streaming helpers from [`crate::mise`]
//! (reader threads, ANSI stripping, process termination) and emits lines via
//! the `terminal-output` event, mirroring the mise console. Closing the
//! terminal view (or replacing the session) terminates the shell process.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use tauri::{AppHandle, State};

use crate::mise::{find_in_path, run_process_with_cwd, spawn_reader, terminate, MiseResult, OutputBuffer};
use crate::state::AppState;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct TerminalSession {
    pub id: String,
    pub child: Child,
    pub stdin: Option<ChildStdin>,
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
    // Close stdin first so a well-behaved shell can exit, then force.
    session.stdin.take();
    terminate(&mut session.child);
}

#[tauri::command]
pub fn terminal_open(app: AppHandle, state: State<'_, AppState>, cwd: String) -> Result<String, String> {
    let directory = if !cwd.trim().is_empty() && Path::new(&cwd).is_dir() {
        PathBuf::from(&cwd)
    } else {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
    };

    let mut slot = state.terminal.lock().map_err(|_| "Terminal state locked.".to_string())?;
    if let Some(mut old) = slot.take() {
        stop_session(&mut old);
    }

    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let session_id = format!("terminal-{millis}");

    let mut command = Command::new(powershell_path());
    command
        .args(["-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass"])
        .current_dir(&directory)
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("PowerShell could not be started: {error}"))?;
    let stdin = child.stdin.take();
    if let Some(stdout) = child.stdout.take() {
        spawn_reader(
            "terminal-output",
            stdout,
            app.clone(),
            session_id.clone(),
            "stdout",
            Arc::new(Mutex::new(OutputBuffer::default())),
        );
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_reader(
            "terminal-output",
            stderr,
            app.clone(),
            session_id.clone(),
            "stderr",
            Arc::new(Mutex::new(OutputBuffer::default())),
        );
    }

    *slot = Some(TerminalSession {
        id: session_id.clone(),
        child,
        stdin,
    });
    Ok(session_id)
}

#[tauri::command]
pub fn terminal_write(state: State<'_, AppState>, session_id: String, line: String) -> Result<(), String> {
    if line.contains('\0') {
        return Err("Invalid terminal input.".to_string());
    }
    let line = line.trim_end_matches(['\r', '\n']);
    let mut slot = state.terminal.lock().map_err(|_| "Terminal state locked.".to_string())?;
    let session = slot
        .as_mut()
        .filter(|session| session.id == session_id)
        .ok_or_else(|| "Terminal session is not running. Reopen the terminal.".to_string())?;
    let stdin = session
        .stdin
        .as_mut()
        .ok_or_else(|| "Terminal input is closed.".to_string())?;
    stdin
        .write_all(format!("{line}\r\n").as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("Could not send input to the terminal: {error}"))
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
    use super::{validate_clone_url, validate_git_args};

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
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
