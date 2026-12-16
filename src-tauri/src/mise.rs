//! mise CLI integration: detection, package search, and command execution.
//!
//! mise (https://mise.jdx.dev) is an optional external tool. All commands run
//! in a background thread, stream their output to the UI through the
//! `mise-output` event, and can be cancelled through the shared cancellation
//! map in [`AppState`].

use std::collections::HashSet;
use std::env;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::state::AppState;

const INSTALL_URL: &str = "https://mise.jdx.dev";
const MAX_SEARCH_RESULTS: usize = 500;
const MAX_OUTPUT_BYTES: usize = 1_000_000;
const JOB_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Subcommands the UI is allowed to run. Anything else is rejected so the
/// command bridge cannot be used to execute arbitrary programs.
const ALLOWED_COMMANDS: &[&str] = &[
    "bin-paths",
    "cache",
    "doctor",
    "env",
    "install",
    "ls",
    "ls-remote",
    "outdated",
    "prune",
    "registry",
    "search",
    "self-update",
    "settings",
    "trust",
    "uninstall",
    "untrust",
    "upgrade",
    "use",
    "version",
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiseStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    pub install_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MisePackage {
    pub name: String,
    pub description: String,
    pub url: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiseSearchResult {
    pub packages: Vec<MisePackage>,
    pub total: usize,
    pub truncated: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiseResult {
    pub success: bool,
    pub exit_code: Option<i32>,
    pub cancelled: bool,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
    pub elapsed_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiseInstallOutcome {
    pub success: bool,
    pub status: MiseStatus,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MiseOutputEvent {
    job_id: String,
    stream: String,
    line: String,
}

#[derive(Default)]
pub(crate) struct OutputBuffer {
    text: String,
    truncated: bool,
}

impl OutputBuffer {
    fn push(&mut self, line: &str) {
        if self.text.len() >= MAX_OUTPUT_BYTES {
            if !self.truncated {
                self.text.push_str("\n[output truncated]\n");
                self.truncated = true;
            }
            return;
        }
        self.text.push_str(line);
        self.text.push('\n');
    }

    fn take(&mut self) -> String {
        std::mem::take(&mut self.text)
    }
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "mise.exe"
    } else {
        "mise"
    }
}

pub(crate) fn find_in_path(name: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    env::split_paths(&path)
        .map(|directory| directory.join(name))
        .find(|candidate| candidate.is_file())
}

/// Locates a mise binary even when the GUI process still has an old PATH
/// (for example directly after an installation).
fn find_mise() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(custom) = env::var_os("MISE_BIN") {
        candidates.push(PathBuf::from(custom));
    }
    if let Some(path) = env::var_os("PATH") {
        for directory in env::split_paths(&path) {
            candidates.push(directory.join(executable_name()));
        }
    }
    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join(".local").join("bin").join(executable_name()));
        candidates.push(
            home.join(".local").join("share").join("mise").join("bin").join(executable_name()),
        );
        candidates.push(home.join(".cargo").join("bin").join(executable_name()));
    }
    #[cfg(windows)]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            candidates.push(
                local
                    .join("Microsoft")
                    .join("WinGet")
                    .join("Links")
                    .join("mise.exe"),
            );
            candidates.push(
                local
                    .join("Programs")
                    .join("mise")
                    .join("mise.exe"),
            );
            // Official PowerShell installer location (%LOCALAPPDATA%\mise\bin).
            candidates.push(local.join("mise").join("bin").join(executable_name()));
            let packages = local.join("Microsoft").join("WinGet").join("Packages");
            if let Ok(entries) = std::fs::read_dir(&packages) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_lowercase();
                    if name.starts_with("jdx.mise") {
                        candidates.push(entry.path().join("mise.exe"));
                        candidates.push(entry.path().join("mise").join("bin").join("mise.exe"));
                    }
                }
            }
        }
        if let Some(program_files) = env::var_os("ProgramFiles") {
            candidates.push(
                PathBuf::from(program_files)
                    .join("mise")
                    .join("mise.exe"),
            );
        }
    }
    candidates.into_iter().find(|candidate| candidate.is_file())
}

fn base_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    command.env("NO_COLOR", "1");
    command.env("TERM", "dumb");
    command.stdin(Stdio::null());
    if let Some(home) = dirs::home_dir() {
        command.current_dir(home);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn read_version(program: &Path) -> Option<String> {
    let output = base_command(program).arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

fn build_status() -> MiseStatus {
    match find_mise() {
        Some(path) => MiseStatus {
            installed: true,
            version: read_version(&path),
            path: Some(path.display().to_string()),
            install_url: INSTALL_URL.to_string(),
        },
        None => MiseStatus {
            installed: false,
            version: None,
            path: None,
            install_url: INSTALL_URL.to_string(),
        },
    }
}

/// Strips ANSI colour/OSC sequences so the output console stays readable.
pub(crate) fn strip_ansi(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(character) = chars.next() {
        if character != '\u{1b}' {
            output.push(character);
            continue;
        }
        match chars.peek() {
            Some('[') => {
                chars.next();
                while let Some(next) = chars.next() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                while let Some(next) = chars.next() {
                    if next == '\u{7}' {
                        break;
                    }
                    if next == '\u{1b}' {
                        if chars.peek() == Some(&'\\') {
                            chars.next();
                        }
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    output
}

fn split_description_url(rest: &str) -> (String, Option<String>) {
    if let Some((head, tail)) = rest.rsplit_once(' ') {
        let tail = tail.trim();
        if tail.starts_with("http://") || tail.starts_with("https://") {
            let url = tail
                .trim_end_matches(')')
                .trim_end_matches(',')
                .trim_end_matches('.');
            return (head.trim().to_string(), Some(url.to_string()));
        }
    }
    (rest.trim().to_string(), None)
}

fn parse_search_line(line: &str) -> Option<MisePackage> {
    let line = line.trim_end();
    if line.trim().is_empty() {
        return None;
    }
    let line = line.trim_start();
    let mut parts = line.splitn(2, char::is_whitespace);
    let name = parts.next()?.trim();
    if name.is_empty() {
        return None;
    }
    let rest = parts.next().unwrap_or("").trim();
    let (description, url) = split_description_url(rest);
    Some(MisePackage {
        name: name.to_string(),
        description,
        url,
    })
}

fn search_packages(query: &str) -> Result<MiseSearchResult, String> {
    let program = find_mise().ok_or_else(|| {
        format!("mise is not installed. Install it from {INSTALL_URL}.")
    })?;
    let mut command = base_command(&program);
    command.env("MISE_QUIET", "1");
    command.arg("search").arg("--no-header");
    let query = query.trim();
    if !query.is_empty() {
        command.arg(query);
    }
    let output = command
        .output()
        .map_err(|error| format!("mise search could not be started: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!(
                "mise search failed with exit code {}.",
                output.status.code().unwrap_or(-1)
            )
        } else {
            stderr
        });
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut seen = HashSet::new();
    let mut packages = Vec::new();
    let mut total = 0usize;
    for line in text.lines() {
        let Some(package) = parse_search_line(line) else {
            continue;
        };
        if !seen.insert(package.name.clone()) {
            continue;
        }
        total += 1;
        if packages.len() < MAX_SEARCH_RESULTS {
            packages.push(package);
        }
    }
    Ok(MiseSearchResult {
        packages,
        total,
        truncated: total > MAX_SEARCH_RESULTS,
    })
}

fn validate_args(args: &[String]) -> Result<(), String> {
    let command = args
        .first()
        .ok_or_else(|| "No mise command was given.".to_string())?;
    if !ALLOWED_COMMANDS.contains(&command.as_str()) {
        return Err(format!("Unsupported mise command: {command}"));
    }
    for arg in args {
        if arg.contains('\0') || arg.contains('\n') || arg.contains('\r') {
            return Err("Invalid mise argument.".to_string());
        }
        if arg == "-C"
            || arg == "--cd"
            || arg.starts_with("--cd=")
            || arg == "-E"
            || arg.starts_with("--env=")
        {
            return Err(format!("Unsupported mise argument: {arg}"));
        }
    }
    Ok(())
}

pub(crate) fn terminate(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let pid = child.id().to_string();
        let mut command = Command::new("taskkill");
        command
            .args(["/PID", pid.as_str(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = command.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub(crate) fn emit_output(
    event: &'static str,
    app: &AppHandle,
    job_id: &str,
    stream: &str,
    buffer: &Arc<Mutex<OutputBuffer>>,
    bytes: &[u8],
) {
    let raw = String::from_utf8_lossy(bytes);
    let line = strip_ansi(&raw).trim_end().to_string();
    if line.is_empty() {
        return;
    }
    if let Ok(mut buffer) = buffer.lock() {
        buffer.push(&line);
    }
    let _ = app.emit(
        event,
        MiseOutputEvent {
            job_id: job_id.to_string(),
            stream: stream.to_string(),
            line,
        },
    );
}

pub(crate) fn spawn_reader<R: Read + Send + 'static>(
    event: &'static str,
    reader: R,
    app: AppHandle,
    job_id: String,
    stream: &'static str,
    buffer: Arc<Mutex<OutputBuffer>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut reader = reader;
        let mut pending: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => {
                    for &byte in &chunk[..count] {
                        if byte == b'\n' || byte == b'\r' {
                            if !pending.is_empty() {
                                emit_output(event, &app, &job_id, stream, &buffer, &pending);
                                pending.clear();
                            }
                        } else {
                            pending.push(byte);
                            if pending.len() >= 8192 {
                                emit_output(event, &app, &job_id, stream, &buffer, &pending);
                                pending.clear();
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.is_empty() {
            emit_output(event, &app, &job_id, stream, &buffer, &pending);
        }
    })
}

fn run_process(
    app: &AppHandle,
    job_id: &str,
    program: &Path,
    args: &[String],
    cancel: Arc<AtomicBool>,
) -> Result<MiseResult, String> {
    run_process_with_cwd(app, job_id, program, args, cancel, None)
}

pub(crate) fn run_process_with_cwd(
    app: &AppHandle,
    job_id: &str,
    program: &Path,
    args: &[String],
    cancel: Arc<AtomicBool>,
    cwd: Option<&Path>,
) -> Result<MiseResult, String> {
    let mut command = base_command(program);
    if let Some(directory) = cwd {
        command.current_dir(directory);
    }
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("{} could not be started: {error}", program.display()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "mise stdout was not available.".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "mise stderr was not available.".to_string())?;
    let stdout_buffer = Arc::new(Mutex::new(OutputBuffer::default()));
    let stderr_buffer = Arc::new(Mutex::new(OutputBuffer::default()));
    let stdout_reader = spawn_reader(
        "mise-output",
        stdout,
        app.clone(),
        job_id.to_string(),
        "stdout",
        stdout_buffer.clone(),
    );
    let stderr_reader = spawn_reader(
        "mise-output",
        stderr,
        app.clone(),
        job_id.to_string(),
        "stderr",
        stderr_buffer.clone(),
    );

    let started = Instant::now();
    let mut cancelled = false;
    let mut timed_out = false;
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            terminate(&mut child);
            break None;
        }
        if started.elapsed() > JOB_TIMEOUT {
            timed_out = true;
            terminate(&mut child);
            break None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => thread::sleep(Duration::from_millis(80)),
            Err(error) => {
                terminate(&mut child);
                return Err(format!("mise process failed: {error}"));
            }
        }
    };

    let _ = stdout_reader.join();
    let _ = stderr_reader.join();

    let stdout = stdout_buffer
        .lock()
        .map(|mut buffer| buffer.take())
        .unwrap_or_default();
    let stderr = stderr_buffer
        .lock()
        .map(|mut buffer| buffer.take())
        .unwrap_or_default();
    let exit_code = status.as_ref().and_then(|status| status.code());
    let success = !cancelled
        && !timed_out
        && status.as_ref().map(|status| status.success()).unwrap_or(false);

    Ok(MiseResult {
        success,
        exit_code,
        cancelled,
        timed_out,
        stdout,
        stderr,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

fn emit_note(app: &AppHandle, job_id: &str, line: &str) {
    let _ = app.emit(
        "mise-output",
        MiseOutputEvent {
            job_id: job_id.to_string(),
            stream: "info".to_string(),
            line: line.to_string(),
        },
    );
}

fn white_space(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_string()).collect()
}

fn powershell_program() -> PathBuf {
    find_in_path("powershell.exe")
        .or_else(|| {
            env::var_os("SystemRoot").map(|root| {
                PathBuf::from(root)
                    .join("System32")
                    .join("WindowsPowerShell")
                    .join("v1.0")
                    .join("powershell.exe")
            })
        })
        .unwrap_or_else(|| PathBuf::from("powershell.exe"))
}

/// Adds the mise shims directory to the persistent Windows user PATH and
/// activates mise in the spawned PowerShell (exact user-supplied script).
const MISE_PATH_INSTALL_SCRIPT: &str = r#"# Mise-Shims dauerhaft zum Windows-Benutzer-PATH hinzufügen
$miseShims = "$env:LOCALAPPDATA\mise\shims"

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")

if (($userPath -split ";") -notcontains $miseShims) {
    $newPath = if ($userPath) {
        "$userPath;$miseShims"
    } else {
        $miseShims
    }

    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
}

# Für die aktuelle PowerShell sofort aktivieren
$env:Path = "$miseShims;$env:Path"

# Mise für PowerShell aktivieren
mise activate pwsh | Out-String | Invoke-Expression
"#;

/// Prepends the located mise directory to this process's PATH so child
/// processes started afterwards resolve `mise` directly. Runs after a
/// successful installation (the GUI process still has its launch PATH).
fn refresh_process_path_with_mise() {
    let Some(mise) = find_mise() else {
        return;
    };
    let Some(dir) = mise.parent() else {
        return;
    };
    let current = env::var_os("PATH").unwrap_or_default();
    if env::split_paths(&current).any(|entry| entry == dir) {
        return;
    }
    let mut paths = vec![dir.to_path_buf()];
    paths.extend(env::split_paths(&current));
    if let Ok(joined) = env::join_paths(paths) {
        env::set_var("PATH", joined);
    }
}

fn install_mise(
    app: &AppHandle,
    job_id: &str,
    cancel: Arc<AtomicBool>,
) -> Result<MiseInstallOutcome, String> {
    if find_mise().is_some() {
        refresh_process_path_with_mise();
        return Ok(MiseInstallOutcome {
            success: true,
            status: build_status(),
            message: "mise is already installed.".to_string(),
        });
    }

    let mut attempts: Vec<String> = Vec::new();

    if cancel.load(Ordering::SeqCst) {
        return Ok(MiseInstallOutcome {
            success: false,
            status: build_status(),
            message: "Installation cancelled.".to_string(),
        });
    }

    // Primary path: the official PowerShell installer (updates itself
    // cleanly, unlike a static winget snapshot).
    emit_note(app, job_id, "Trying the official mise PowerShell installer...");
    let powershell = powershell_program();
    let args = white_space(&[
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; irm https://mise.run/powershell | iex",
    ]);
    let result = run_process(app, job_id, &powershell, &args, cancel.clone())?;
    if result.cancelled {
        return Ok(MiseInstallOutcome {
            success: false,
            status: build_status(),
            message: "Installation cancelled.".to_string(),
        });
    }
    if !result.success && find_mise().is_none() {
        attempts.push(format!(
            "the official installer failed with exit code {}.",
            result.exit_code.unwrap_or(-1)
        ));
    }

    // Fallback: winget (jdx.mise).
    if find_mise().is_none() && !cancel.load(Ordering::SeqCst) {
        if let Some(winget) = find_in_path("winget.exe") {
            emit_note(app, job_id, "Trying winget (jdx.mise)...");
            let args = white_space(&[
                "install",
                "--id",
                "jdx.mise",
                "--exact",
                "--silent",
                "--accept-package-agreements",
                "--accept-source-agreements",
                "--disable-interactivity",
            ]);
            let result = run_process(app, job_id, &winget, &args, cancel.clone())?;
            if result.cancelled {
                return Ok(MiseInstallOutcome {
                    success: false,
                    status: build_status(),
                    message: "Installation cancelled.".to_string(),
                });
            }
            if !result.success && find_mise().is_none() {
                attempts.push(format!(
                    "winget failed with exit code {}.",
                    result.exit_code.unwrap_or(-1)
                ));
            }
        } else {
            attempts.push("winget was not found.".to_string());
        }
    }

    refresh_process_path_with_mise();
    let status = build_status();
    if status.installed {
        Ok(MiseInstallOutcome {
            success: true,
            status,
            message: "mise was installed successfully.".to_string(),
        })
    } else {
        Ok(MiseInstallOutcome {
            success: false,
            status,
            message: format!(
                "Automatic installation failed. Install mise manually from {INSTALL_URL}. {}",
                attempts.join(" ")
            ),
        })
    }
}

#[tauri::command]
pub async fn mise_status() -> Result<MiseStatus, String> {
    tauri::async_runtime::spawn_blocking(build_status)
        .await
        .map_err(|error| format!("mise status task failed: {error}"))
}

#[tauri::command]
pub async fn mise_search(query: String) -> Result<MiseSearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || search_packages(&query))
        .await
        .map_err(|error| format!("mise search task failed: {error}"))?
}

#[tauri::command]
pub async fn mise_run(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    args: Vec<String>,
) -> Result<MiseResult, String> {
    validate_args(&args)?;
    let program = find_mise().ok_or_else(|| {
        format!("mise is not installed. Install it from {INSTALL_URL}.")
    })?;
    let cancel = state.cancellation(&job_id);
    state.clear_cancellation(&job_id);
    let value = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_process(&app, &value, &program, &args, cancel)
    })
    .await
    .map_err(|error| format!("mise task failed: {error}"))?;
    state.clear_cancellation(&job_id);
    result
}

#[tauri::command]
pub async fn mise_cancel(state: State<'_, AppState>, job_id: String) -> Result<(), String> {
    state.cancel(&job_id);
    Ok(())
}

#[tauri::command]
pub async fn mise_install(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<MiseInstallOutcome, String> {
    let cancel = state.cancellation(&job_id);
    state.clear_cancellation(&job_id);
    let value = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || install_mise(&app, &value, cancel))
        .await
        .map_err(|error| format!("mise install task failed: {error}"))?;
    state.clear_cancellation(&job_id);
    result
}

/// Runs the PATH-install PowerShell script (streams into the mise
/// console via the shared mise-output channel, cancellable like other
/// mise jobs) and afterwards prepends the shims dir to this process's
/// PATH as well.
#[tauri::command]
pub async fn mise_path_install(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<MiseResult, String> {
    let cancel = state.cancellation(&job_id);
    state.clear_cancellation(&job_id);
    let value = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let powershell = powershell_program();
        let args = white_space(&[
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            MISE_PATH_INSTALL_SCRIPT,
        ]);
        run_process(&app, &value, &powershell, &args, cancel)
    })
    .await
    .map_err(|error| format!("mise PATH install task failed: {error}"))?;
    state.clear_cancellation(&job_id);
    let result = result?;
    if result.success {
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let shims = PathBuf::from(local).join("mise").join("shims");
            let current = env::var_os("PATH").unwrap_or_default();
            if !env::split_paths(&current).any(|entry| entry == shims) {
                let mut paths = vec![shims];
                paths.extend(env::split_paths(&current));
                if let Ok(joined) = env::join_paths(paths) {
                    env::set_var("PATH", joined);
                }
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub fn mise_open_site() -> Result<(), String> {
    crate::shell::open_url(INSTALL_URL)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_search_line_with_url() {
        let package = parse_search_line(
            "node                Node.js runtime. https://mise.jdx.dev/lang/node.html",
        )
        .expect("package");
        assert_eq!(package.name, "node");
        assert_eq!(package.description, "Node.js runtime.");
        assert_eq!(
            package.url.as_deref(),
            Some("https://mise.jdx.dev/lang/node.html")
        );
    }

    #[test]
    fn parses_search_line_without_url() {
        let package = parse_search_line("python  python language.").expect("package");
        assert_eq!(package.name, "python");
        assert_eq!(package.description, "python language.");
        assert_eq!(package.url, None);
    }

    #[test]
    fn rejects_unknown_subcommands() {
        assert!(validate_args(&white_space(&["exec", "node", "--version"])).is_err());
        assert!(validate_args(&white_space(&["use", "-g", "node@24"])).is_ok());
    }

    #[test]
    fn rejects_config_overrides() {
        assert!(validate_args(&white_space(&["ls", "--cd", "C:\\temp"])).is_err());
        assert!(validate_args(&white_space(&["ls", "--env=prod"])).is_err());
    }

    #[test]
    fn strips_ansi_colours() {
        assert_eq!(strip_ansi("\u{1b}[32mgreen\u{1b}[0m text"), "green text");
    }
}
