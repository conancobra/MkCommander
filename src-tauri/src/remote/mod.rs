//! Remote sessions: FTP, explicit FTPS and SFTP.
//!
//! Exactly one remote connection exists at a time, matching the original
//! application. All network work happens inside `spawn_blocking`; the UI only
//! talks to the session through the commands below.

use std::fs;
use std::io::{Read, Write};
use std::net::ToSocketAddrs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{Local, TimeZone};
use serde::Serialize;
use suppaftp::list::File as FtpListFile;
use suppaftp::{FtpStream, Mode, NativeTlsFtpStream};
use tauri::{AppHandle, Emitter};

use crate::fs_ops::{EntryDto, TransferResult};
use crate::state::AppState;
use crate::sync::SyncFileDto;
use crate::util;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub current_dir: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProgress {
    pub operation: String,
    pub current: String,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub file_done_bytes: u64,
    pub file_total_bytes: u64,
    pub finished: bool,
}

pub struct SftpSession {
    pub session: ssh2::Session,
    pub sftp: ssh2::Sftp,
}

pub enum RemoteInner {
    Plain(FtpStream),
    Secure(NativeTlsFtpStream),
    Sftp(Box<SftpSession>),
}

pub struct RemoteConnection {
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub current_dir: String,
    pub inner: RemoteInner,
}

impl RemoteConnection {
    pub fn info(&self) -> RemoteInfo {
        RemoteInfo {
            protocol: self.protocol.clone(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            current_dir: self.current_dir.clone(),
        }
    }
}

fn timestamp(millis: i64) -> String {
    match Local.timestamp_millis_opt(millis) {
        chrono::LocalResult::Single(time) => time.format("%Y-%m-%d %H:%M").to_string(),
        _ => "—".to_string(),
    }
}

fn remote_entry(name: String, path: String, directory: bool, size: u64, modified_ms: i64) -> EntryDto {
    EntryDto {
        path: Some(path),
        name: name.clone(),
        directory,
        size: if directory { 0 } else { size },
        modified_ms,
        modified: if modified_ms > 0 {
            timestamp(modified_ms)
        } else {
            "—".to_string()
        },
        extension: if directory {
            String::new()
        } else {
            util::extension(&name)
        },
        base_name: if directory {
            name
        } else {
            util::base_name(&name)
        },
        hidden: false,
    }
}

fn system_time_millis(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn resolve(host: &str, port: u16) -> Result<std::net::SocketAddr, String> {
    (host, port)
        .to_socket_addrs()
        .map_err(|error| format!("Could not resolve {host}:{port}: {error}"))?
        .next()
        .ok_or_else(|| format!("Could not resolve {host}:{port}."))
}

/// The classic PASV command can only carry an IPv4 address. FTP servers reject
/// it on IPv6 control connections with `425 You cannot use PASV on IPv6
/// connections`, so IPv6 sessions use EPSV (RFC 2428) instead. IPv4 keeps PASV
/// for maximum compatibility with older servers.
fn data_connection_mode(address: &std::net::SocketAddr) -> Mode {
    if address.is_ipv6() {
        Mode::ExtendedPassive
    } else {
        Mode::Passive
    }
}

fn ftp_plain_connect(host: &str, port: u16, user: &str, password: &str) -> Result<FtpStream, String> {
    let address = resolve(host, port)?;
    let mut ftp = FtpStream::connect_timeout(address, Duration::from_secs(15))
        .map_err(|error| format!("FTP connection failed: {error}"))?;
    ftp.set_mode(data_connection_mode(&address));
    ftp.login(user, password)
        .map_err(|error| format!("FTP login failed: {error}"))?;
    let _ = ftp.transfer_type(suppaftp::types::FileType::Binary);
    Ok(ftp)
}

fn ftp_secure_connect(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
) -> Result<NativeTlsFtpStream, String> {
    let address = resolve(host, port)?;
    let ftp = NativeTlsFtpStream::connect_timeout(address, Duration::from_secs(15))
        .map_err(|error| format!("FTPS connection failed: {error}"))?;
    let connector = native_tls::TlsConnector::new()
        .map_err(|error| format!("TLS initialisation failed: {error}"))?;
    let mut ftp = ftp
        .into_secure(suppaftp::NativeTlsConnector::from(connector), host)
        .map_err(|error| format!("FTPS negotiation failed: {error}"))?;
    ftp.set_mode(data_connection_mode(&address));
    ftp.login(user, password)
        .map_err(|error| format!("FTPS login failed: {error}"))?;
    let _ = ftp.transfer_type(suppaftp::types::FileType::Binary);
    Ok(ftp)
}

fn sftp_connect(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
) -> Result<Box<SftpSession>, String> {
    let address = resolve(host, port)?;
    let tcp = std::net::TcpStream::connect_timeout(&address, Duration::from_secs(15))
        .map_err(|error| format!("SFTP connection failed: {error}"))?;
    let mut session = ssh2::Session::new().map_err(|error| error.to_string())?;
    session.set_tcp_stream(tcp);
    session.set_timeout(15_000);
    session.handshake().map_err(|error| format!("SSH handshake failed: {error}"))?;

    // Host key verification against the user's OpenSSH known_hosts file.
    let mut known = session.known_hosts().map_err(|error| error.to_string())?;
    let known_path = dirs::home_dir().map(|home| home.join(".ssh").join("known_hosts"));
    if let Some(path) = known_path.as_ref() {
        if path.is_file() {
            let _ = known.read_file(path, ssh2::KnownHostFileKind::OpenSSH);
        }
    }
    let (key, _) = session
        .host_key()
        .ok_or_else(|| "The server did not present a host key.".to_string())?;
    match known.check_port(host, port, key) {
        ssh2::CheckResult::Match => {}
        ssh2::CheckResult::Mismatch => {
            return Err(format!(
                "The host key of {host}:{port} does not match the entry in known_hosts. Connection aborted."
            ));
        }
        ssh2::CheckResult::NotFound => {
            return Err(format!(
                "The host key of {host}:{port} is not in known_hosts. Add the server to ~/.ssh/known_hosts first."
            ));
        }
        ssh2::CheckResult::Failure => {
            return Err("Host key verification failed.".to_string());
        }
    }

    session
        .userauth_password(user, password)
        .map_err(|error| format!("SFTP login failed: {error}"))?;
    if !session.authenticated() {
        return Err("SFTP authentication failed.".to_string());
    }
    let sftp = session.sftp().map_err(|error| error.to_string())?;
    Ok(Box::new(SftpSession { session, sftp }))
}

fn ftp_lines(result: suppaftp::FtpResult<Vec<String>>) -> Result<Vec<String>, String> {
    result.map_err(|error| error.to_string())
}

struct ParsedRemoteEntry {
    name: String,
    directory: bool,
    size: u64,
    modified_ms: i64,
}

/// Parses a classic `LIST` line (Unix `ls -l` or DOS format).
fn parse_list_line(line: &str) -> Option<ParsedRemoteEntry> {
    if line.trim().is_empty() || line.starts_with("total ") {
        return None;
    }
    let file = FtpListFile::try_from(line).ok()?;
    Some(ParsedRemoteEntry {
        name: file.name().to_string(),
        directory: file.is_directory(),
        size: file.size() as u64,
        modified_ms: system_time_millis(file.modified()),
    })
}

/// Parses an `MLSD` line (RFC 3659), e.g.
/// `type=file;size=1234;modify=20241213120000; report.txt`.
fn parse_mlsd_line(line: &str) -> Option<ParsedRemoteEntry> {
    let (facts, name) = line.split_once(' ')?;
    let name = name.trim_end_matches(|value: char| value == '\r' || value == '\n');
    if name.is_empty() {
        return None;
    }
    let mut directory = false;
    let mut size = 0u64;
    let mut modified_ms = 0i64;
    for fact in facts.split(';') {
        let Some((key, value)) = fact.split_once('=') else {
            continue;
        };
        match key.to_ascii_lowercase().as_str() {
            "type" => directory = value.eq_ignore_ascii_case("dir"),
            "size" => size = value.parse().unwrap_or(0),
            "modify" => modified_ms = parse_mlsd_time(value),
            _ => {}
        }
    }
    Some(ParsedRemoteEntry {
        name: name.to_string(),
        directory,
        size,
        modified_ms,
    })
}

/// `modify=YYYYMMDDHHMMSS[.sss]` is always UTC per RFC 3659.
fn parse_mlsd_time(value: &str) -> i64 {
    let trimmed = value.split('.').next().unwrap_or(value);
    if trimmed.len() != 14 {
        return 0;
    }
    chrono::NaiveDateTime::parse_from_str(trimmed, "%Y%m%d%H%M%S")
        .ok()
        .map(|time| chrono::Utc.from_utc_datetime(&time).timestamp_millis())
        .unwrap_or(0)
}

fn collect_entries(
    lines: &[String],
    directory: &str,
    parse: fn(&str) -> Option<ParsedRemoteEntry>,
) -> Vec<EntryDto> {
    let mut entries = Vec::new();
    for line in lines {
        let parsed = match parse(line) {
            Some(parsed) => parsed,
            None => continue,
        };
        if parsed.name.is_empty() || parsed.name == "." || parsed.name == ".." {
            continue;
        }
        entries.push(remote_entry(
            parsed.name.clone(),
            util::join_remote(directory, &parsed.name),
            parsed.directory,
            parsed.size,
            parsed.modified_ms,
        ));
    }
    entries
}

/// Shared listing surface for plain FTP and explicit FTPS streams.
trait FtpListing {
    fn change_directory(&mut self, directory: &str) -> Result<(), String>;
    fn list_mlsd(&mut self) -> Result<Vec<String>, String>;
    fn list_lines(&mut self) -> Result<Vec<String>, String>;
}

impl FtpListing for FtpStream {
    fn change_directory(&mut self, directory: &str) -> Result<(), String> {
        self.cwd(directory).map_err(|error| error.to_string())
    }

    fn list_mlsd(&mut self) -> Result<Vec<String>, String> {
        self.mlsd(None).map_err(|error| error.to_string())
    }

    fn list_lines(&mut self) -> Result<Vec<String>, String> {
        ftp_lines(self.list(None))
    }
}

impl FtpListing for NativeTlsFtpStream {
    fn change_directory(&mut self, directory: &str) -> Result<(), String> {
        self.cwd(directory).map_err(|error| error.to_string())
    }

    fn list_mlsd(&mut self) -> Result<Vec<String>, String> {
        self.mlsd(None).map_err(|error| error.to_string())
    }

    fn list_lines(&mut self) -> Result<Vec<String>, String> {
        ftp_lines(self.list(None))
    }
}

fn ftp_entries<T: FtpListing>(ftp: &mut T, directory: &str) -> Result<Vec<EntryDto>, String> {
    ftp.change_directory(directory).map_err(|error| {
        format!("Remote directory {directory} could not be opened: {error}")
    })?;

    // Prefer MLSD (structured facts). Some servers advertise it but return a
    // format we cannot parse, so fall back to LIST instead of showing nothing.
    let mut mlsd_error: Option<String> = None;
    let mlsd_lines = match ftp.list_mlsd() {
        Ok(lines) => lines,
        Err(error) => {
            mlsd_error = Some(error);
            Vec::new()
        }
    };
    if !mlsd_lines.is_empty() {
        let entries = collect_entries(&mlsd_lines, directory, parse_mlsd_line);
        if !entries.is_empty() {
            return Ok(entries);
        }
    }

    let lines = match ftp.list_lines() {
        Ok(lines) => lines,
        Err(error) => {
            let detail = match &mlsd_error {
                Some(mlsd) => format!("MLSD: {mlsd}; LIST: {error}"),
                None => error,
            };
            return Err(format!(
                "Directory listing of {directory} failed: {detail}"
            ));
        }
    };
    let entries = collect_entries(&lines, directory, parse_list_line);
    if entries.is_empty() && !lines.is_empty() {
        // Some servers include only `.`/`..` for an empty directory; that is
        // not a parsing failure.
        let only_dot_entries = lines.iter().all(|line| {
            if line.trim().is_empty() || line.starts_with("total ") {
                return true;
            }
            match parse_list_line(line) {
                Some(parsed) => parsed.name == "." || parsed.name == "..",
                None => false,
            }
        });
        if !only_dot_entries {
            return Err(format!(
                "The server returned {} line(s) for {directory}, but none could be parsed. \
                 Try a different start directory or check the server's LIST/MLSD format.",
                lines.len()
            ));
        }
    }
    Ok(entries)
}

fn ftp_list(ftp: &mut FtpStream, directory: &str) -> Result<Vec<EntryDto>, String> {
    ftp_entries(ftp, directory)
}

fn secure_list(ftp: &mut NativeTlsFtpStream, directory: &str) -> Result<Vec<EntryDto>, String> {
    ftp_entries(ftp, directory)
}

fn sftp_list(session: &SftpSession, directory: &str) -> Result<Vec<EntryDto>, String> {
    let items = session
        .sftp
        .readdir(Path::new(directory))
        .map_err(|error| error.to_string())?;
    let mut entries = Vec::new();
    for (path, stat) in items {
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();
        if name == "." || name == ".." || name.is_empty() {
            continue;
        }
        let raw = stat.raw();
        entries.push(remote_entry(
            name.clone(),
            util::join_remote(directory, &name),
            stat.is_dir(),
            raw.filesize as u64,
            (raw.mtime as i64) * 1000,
        ));
    }
    Ok(entries)
}

fn sort_entries(entries: &mut [EntryDto]) {
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

fn list_remote(connection: &mut RemoteConnection, directory: &str) -> Result<Vec<EntryDto>, String> {
    let mut entries = match &mut connection.inner {
        RemoteInner::Plain(ftp) => ftp_list(ftp, directory)?,
        RemoteInner::Secure(ftp) => secure_list(ftp, directory)?,
        RemoteInner::Sftp(sftp) => sftp_list(sftp, directory)?,
    };
    sort_entries(&mut entries);
    connection.current_dir = directory.to_string();
    Ok(entries)
}

/// The directory the server placed the session in after login (FTP `PWD`, SFTP
/// `realpath(".")`). Used as a fallback when the configured start directory
/// cannot be listed (for example a chrooted account without access to `/`).
fn current_remote_directory(connection: &mut RemoteConnection) -> Option<String> {
    match &mut connection.inner {
        RemoteInner::Plain(ftp) => ftp.pwd().ok(),
        RemoteInner::Secure(ftp) => ftp.pwd().ok(),
        RemoteInner::Sftp(sftp) => sftp
            .sftp
            .realpath(Path::new("."))
            .ok()
            .and_then(|path| path.to_str().map(|value| value.to_string())),
    }
}

fn normalize_remote_dir(directory: &str) -> String {
    let trimmed = directory.trim();
    if trimmed.is_empty() {
        "/".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.trim_end_matches('/').to_string().max("/".to_string())
    } else {
        format!("/{}", trimmed.trim_end_matches('/'))
    }
}

#[tauri::command]
pub async fn remote_connect(
    state: tauri::State<'_, AppState>,
    protocol: String,
    host: String,
    port: u16,
    username: String,
    password: String,
    directory: String,
) -> Result<(RemoteInfo, Vec<EntryDto>), String> {
    let remote = state.remote.clone();
    let protocol_upper = protocol.to_uppercase();
    let start_dir = normalize_remote_dir(&directory);
    let host_clone = host.clone();
    let user_clone = username.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Connecting always replaces the previous session.
        *remote.lock().unwrap() = None;
        let inner = match protocol_upper.as_str() {
            "FTP" => RemoteInner::Plain(ftp_plain_connect(
                &host_clone,
                port,
                &user_clone,
                &password,
            )?),
            "FTPS" => RemoteInner::Secure(ftp_secure_connect(
                &host_clone,
                port,
                &user_clone,
                &password,
            )?),
            "SFTP" => RemoteInner::Sftp(sftp_connect(
                &host_clone,
                port,
                &user_clone,
                &password,
            )?),
            other => return Err(format!("Unsupported protocol: {other}")),
        };
        let mut connection = RemoteConnection {
            protocol: protocol_upper,
            host: host_clone,
            port,
            username: user_clone,
            current_dir: start_dir.clone(),
            inner,
        };
        // List the requested start directory. If the default root `/` is not
        // accessible (common with chrooted FTP/SFTP accounts), retry with the
        // login directory before giving up, and report the real error.
        let (start_dir, entries) = match list_remote(&mut connection, &start_dir) {
            Ok(entries) => (start_dir, entries),
            Err(error) if start_dir == "/" => {
                let fallback = current_remote_directory(&mut connection).and_then(|dir| {
                    let dir = dir.trim().to_string();
                    if dir.is_empty() || dir == "." {
                        None
                    } else {
                        Some(normalize_remote_dir(&dir))
                    }
                });
                match fallback {
                    Some(fallback) if fallback != start_dir => {
                        let entries = list_remote(&mut connection, &fallback).map_err(|retry| {
                            format!(
                                "{error} The login directory {fallback} could not be listed either: {retry}"
                            )
                        })?;
                        (fallback, entries)
                    }
                    _ => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };
        connection.current_dir = start_dir;
        let info = connection.info();
        *remote.lock().unwrap() = Some(connection);
        Ok((info, entries))
    })
    .await
    .map_err(|error| format!("Remote connection failed: {error}"))?
}

#[tauri::command]
pub fn remote_disconnect(state: tauri::State<'_, AppState>) {
    if let Some(mut connection) = state.remote.lock().unwrap().take() {
        match &mut connection.inner {
            RemoteInner::Plain(ftp) => {
                let _ = ftp.quit();
            }
            RemoteInner::Secure(ftp) => {
                let _ = ftp.quit();
            }
            RemoteInner::Sftp(sftp) => {
                let _ = sftp.sftp.shutdown();
                let _ = sftp.session.disconnect(None, "Disconnected", None);
            }
        }
    }
}

#[tauri::command]
pub fn remote_info(state: tauri::State<'_, AppState>) -> Option<RemoteInfo> {
    state.remote.lock().unwrap().as_ref().map(|item| item.info())
}

#[tauri::command]
pub async fn remote_list(
    state: tauri::State<'_, AppState>,
    directory: String,
) -> Result<Vec<EntryDto>, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        list_remote(connection, &directory)
    })
    .await
    .map_err(|error| format!("Remote listing failed: {error}"))?
}

#[tauri::command]
pub async fn remote_mkdir(
    state: tauri::State<'_, AppState>,
    parent: String,
    name: String,
) -> Result<String, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let name = name.trim();
        if name.is_empty() || name.contains('/') || name.contains('\\') {
            return Err("Invalid folder name.".to_string());
        }
        let target = util::join_remote(&parent, name);
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        match &mut connection.inner {
            RemoteInner::Plain(ftp) => ftp.mkdir(&target).map_err(|error| error.to_string())?,
            RemoteInner::Secure(ftp) => ftp.mkdir(&target).map_err(|error| error.to_string())?,
            RemoteInner::Sftp(sftp) => sftp
                .sftp
                .mkdir(Path::new(&target), 0o755)
                .map_err(|error| error.to_string())?,
        }
        Ok::<_, String>(target)
    })
    .await
    .map_err(|error| format!("Remote mkdir failed: {error}"))?
}

#[tauri::command]
pub async fn remote_rename(
    state: tauri::State<'_, AppState>,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let name = new_name.trim();
        if name.is_empty() || name.contains('/') || name.contains('\\') {
            return Err("Invalid name.".to_string());
        }
        let parent = util::remote_parent(&path);
        let target = util::join_remote(&parent, name);
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        match &mut connection.inner {
            RemoteInner::Plain(ftp) => ftp
                .rename(&path, &target)
                .map_err(|error| error.to_string())?,
            RemoteInner::Secure(ftp) => ftp
                .rename(&path, &target)
                .map_err(|error| error.to_string())?,
            RemoteInner::Sftp(sftp) => sftp
                .sftp
                .rename(Path::new(&path), Path::new(&target), None)
                .map_err(|error| error.to_string())?,
        }
        Ok::<_, String>(target)
    })
    .await
    .map_err(|error| format!("Remote rename failed: {error}"))?
}

fn ftp_list_all(ftp: &mut FtpStream, directory: &str) -> Result<Vec<EntryDto>, String> {
    let entries = ftp_list(ftp, directory)?;
    let mut all = Vec::new();
    for entry in entries {
        if entry.directory {
            all.extend(ftp_list_all(ftp, entry.path.as_deref().unwrap_or(directory))?);
            // Restore the working directory for the caller after recursion.
            let _ = ftp.cwd(directory);
        }
        all.push(entry);
    }
    Ok(all)
}

fn secure_list_all(ftp: &mut NativeTlsFtpStream, directory: &str) -> Result<Vec<EntryDto>, String> {
    let entries = secure_list(ftp, directory)?;
    let mut all = Vec::new();
    for entry in entries {
        if entry.directory {
            all.extend(secure_list_all(ftp, entry.path.as_deref().unwrap_or(directory))?);
            let _ = ftp.cwd(directory);
        }
        all.push(entry);
    }
    Ok(all)
}

fn sftp_list_all(session: &SftpSession, directory: &str) -> Result<Vec<EntryDto>, String> {
    let entries = sftp_list(session, directory)?;
    let mut all = Vec::new();
    for entry in entries {
        if entry.directory {
            all.extend(sftp_list_all(session, entry.path.as_deref().unwrap_or(directory))?);
        }
        all.push(entry);
    }
    Ok(all)
}

fn remote_remove(connection: &mut RemoteConnection, path: &str, recursive: bool) -> Result<usize, String> {
    match &mut connection.inner {
        RemoteInner::Plain(ftp) => remove_ftp(ftp, path, recursive),
        RemoteInner::Secure(ftp) => remove_secure(ftp, path, recursive),
        RemoteInner::Sftp(sftp) => remove_sftp(sftp, path, recursive),
    }
}

fn remove_ftp(ftp: &mut FtpStream, path: &str, recursive: bool) -> Result<usize, String> {
    if recursive {
        let parent = util::remote_parent(path);
        if let Ok(entries) = ftp_list(ftp, path) {
            for entry in entries {
                let child = entry.path.clone().unwrap_or_default();
                remove_ftp(ftp, &child, true)?;
                let _ = ftp.cwd(&parent);
            }
        }
    }
    match ftp.rm(path) {
        Ok(()) => Ok(1),
        Err(remove_error) => match ftp.rmdir(path) {
            Ok(()) => Ok(1),
            Err(_) => Err(remove_error.to_string()),
        },
    }
}

fn remove_secure(ftp: &mut NativeTlsFtpStream, path: &str, recursive: bool) -> Result<usize, String> {
    if recursive {
        let parent = util::remote_parent(path);
        if let Ok(entries) = secure_list(ftp, path) {
            for entry in entries {
                let child = entry.path.clone().unwrap_or_default();
                remove_secure(ftp, &child, true)?;
                let _ = ftp.cwd(&parent);
            }
        }
    }
    match ftp.rm(path) {
        Ok(()) => Ok(1),
        Err(remove_error) => match ftp.rmdir(path) {
            Ok(()) => Ok(1),
            Err(_) => Err(remove_error.to_string()),
        },
    }
}

fn remove_sftp(session: &SftpSession, path: &str, recursive: bool) -> Result<usize, String> {
    let target = Path::new(path);
    let stat = session
        .sftp
        .stat(target)
        .map_err(|error| error.to_string())?;
    if stat.is_dir() {
        if recursive {
            if let Ok(entries) = sftp_list(session, path) {
                for entry in entries {
                    remove_sftp(session, entry.path.as_deref().unwrap_or(path), true)?;
                }
            }
        }
        session
            .sftp
            .rmdir(target)
            .map_err(|error| error.to_string())?;
    } else {
        session
            .sftp
            .unlink(target)
            .map_err(|error| error.to_string())?;
    }
    Ok(1)
}

#[tauri::command]
pub async fn remote_delete(
    state: tauri::State<'_, AppState>,
    paths: Vec<String>,
) -> Result<usize, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        let mut removed = 0usize;
        for path in &paths {
            removed += remote_remove(connection, path, true)?;
        }
        Ok::<_, String>(removed)
    })
    .await
    .map_err(|error| format!("Remote delete failed: {error}"))?
}

fn remote_total_size(connection: &mut RemoteConnection, path: &str) -> Result<u64, String> {
    let entries = list_remote(connection, path)?;
    let mut total = 0u64;
    for entry in entries {
        if entry.directory {
            total += remote_total_size(connection, entry.path.as_deref().unwrap_or(path))?;
            let _ = list_remote(connection, path);
        } else {
            total += entry.size;
        }
    }
    Ok(total)
}

fn emit_progress(
    app: &AppHandle,
    operation: &str,
    current: &str,
    done: u64,
    total: u64,
    file_done: u64,
    file_total: u64,
    finished: bool,
) {
    let _ = app.emit(
        "remote-progress",
        RemoteProgress {
            operation: operation.to_string(),
            current: current.to_string(),
            done_bytes: done,
            total_bytes: total,
            file_done_bytes: file_done,
            file_total_bytes: file_total,
            finished,
        },
    );
}

fn ensure_not_cancelled(cancel: &Arc<AtomicBool>) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        Err("Transfer cancelled.".to_string())
    } else {
        Ok(())
    }
}

fn download_ftp(
    ftp: &mut FtpStream,
    remote_path: &str,
    local_path: &Path,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    file_total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    if let Some(parent) = local_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut stream = ftp.retr_as_stream(remote_path).map_err(|error| error.to_string())?;
    let mut file = fs::File::create(local_path).map_err(|error| error.to_string())?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut file_done = 0u64;
    loop {
        ensure_not_cancelled(cancel)?;
        let read = stream.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        *done += read as u64;
        file_done += read as u64;
        emit_progress(app, "download", remote_path, *done, total, file_done, file_total, false);
    }
    ftp.finalize_retr_stream(stream)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn download_secure(
    ftp: &mut NativeTlsFtpStream,
    remote_path: &str,
    local_path: &Path,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    file_total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    if let Some(parent) = local_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut stream = ftp.retr_as_stream(remote_path).map_err(|error| error.to_string())?;
    let mut file = fs::File::create(local_path).map_err(|error| error.to_string())?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut file_done = 0u64;
    loop {
        ensure_not_cancelled(cancel)?;
        let read = stream.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        *done += read as u64;
        file_done += read as u64;
        emit_progress(app, "download", remote_path, *done, total, file_done, file_total, false);
    }
    ftp.finalize_retr_stream(stream)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn download_sftp(
    session: &SftpSession,
    remote_path: &str,
    local_path: &Path,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    file_total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    if let Some(parent) = local_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut remote = session
        .sftp
        .open(Path::new(remote_path))
        .map_err(|error| error.to_string())?;
    let mut file = fs::File::create(local_path).map_err(|error| error.to_string())?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut file_done = 0u64;
    loop {
        ensure_not_cancelled(cancel)?;
        let read = remote.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        *done += read as u64;
        file_done += read as u64;
        emit_progress(app, "download", remote_path, *done, total, file_done, file_total, false);
    }
    Ok(())
}

fn upload_ftp(
    ftp: &mut FtpStream,
    local_path: &Path,
    remote_path: &str,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    file_total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    let mut file = fs::File::open(local_path).map_err(|error| error.to_string())?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut stream = ftp.put_with_stream(remote_path).map_err(|error| error.to_string())?;
    let mut file_done = 0u64;
    loop {
        ensure_not_cancelled(cancel)?;
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        stream.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        *done += read as u64;
        file_done += read as u64;
        emit_progress(app, "upload", remote_path, *done, total, file_done, file_total, false);
    }
    ftp.finalize_put_stream(stream)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn upload_secure(
    ftp: &mut NativeTlsFtpStream,
    local_path: &Path,
    remote_path: &str,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    file_total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    let mut file = fs::File::open(local_path).map_err(|error| error.to_string())?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut stream = ftp.put_with_stream(remote_path).map_err(|error| error.to_string())?;
    let mut file_done = 0u64;
    loop {
        ensure_not_cancelled(cancel)?;
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        stream.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        *done += read as u64;
        file_done += read as u64;
        emit_progress(app, "upload", remote_path, *done, total, file_done, file_total, false);
    }
    ftp.finalize_put_stream(stream)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn upload_sftp(
    session: &SftpSession,
    local_path: &Path,
    remote_path: &str,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    file_total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    let mut file = fs::File::open(local_path).map_err(|error| error.to_string())?;
    let mut remote = session
        .sftp
        .create(Path::new(remote_path))
        .map_err(|error| error.to_string())?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut file_done = 0u64;
    loop {
        ensure_not_cancelled(cancel)?;
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        remote.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        *done += read as u64;
        file_done += read as u64;
        emit_progress(app, "upload", remote_path, *done, total, file_done, file_total, false);
    }
    Ok(())
}

fn remote_file_size(connection: &mut RemoteConnection, path: &str) -> u64 {
    let trimmed = path.trim_end_matches('/');
    let Some((parent, name)) = trimmed.rsplit_once('/') else { return 0; };
    let parent = if parent.is_empty() { "/" } else { parent };
    list_remote(connection, parent)
        .ok()
        .and_then(|entries| entries.into_iter().find(|e| e.name == name))
        .map(|e| e.size)
        .unwrap_or(0)
}

fn download_entry(
    connection: &mut RemoteConnection,
    remote_path: &str,
    local_path: &Path,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    ensure_not_cancelled(cancel)?;
    let file_total = remote_file_size(connection, remote_path);
    emit_progress(app, "download", remote_path, *done, total, 0, file_total, false);
    match &mut connection.inner {
        RemoteInner::Plain(ftp) => download_ftp(ftp, remote_path, local_path, app, done, total, file_total, cancel),
        RemoteInner::Secure(ftp) => download_secure(ftp, remote_path, local_path, app, done, total, file_total, cancel),
        RemoteInner::Sftp(sftp) => download_sftp(sftp, remote_path, local_path, app, done, total, file_total, cancel),
    }
}

fn upload_file(
    connection: &mut RemoteConnection,
    local_path: &Path,
    remote_path: &str,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    ensure_not_cancelled(cancel)?;
    let file_total = fs::metadata(local_path).map(|m| m.len()).unwrap_or(0);
    emit_progress(app, "upload", remote_path, *done, total, 0, file_total, false);
    match &mut connection.inner {
        RemoteInner::Plain(ftp) => upload_ftp(ftp, local_path, remote_path, app, done, total, file_total, cancel),
        RemoteInner::Secure(ftp) => upload_secure(ftp, local_path, remote_path, app, done, total, file_total, cancel),
        RemoteInner::Sftp(sftp) => upload_sftp(sftp, local_path, remote_path, app, done, total, file_total, cancel),
    }
}

fn mkdir_remote(connection: &mut RemoteConnection, path: &str) -> Result<(), String> {
    match &mut connection.inner {
        RemoteInner::Plain(ftp) => {
            let _ = ftp.mkdir(path);
            Ok(())
        }
        RemoteInner::Secure(ftp) => {
            let _ = ftp.mkdir(path);
            Ok(())
        }
        RemoteInner::Sftp(sftp) => {
            let _ = sftp.sftp.mkdir(Path::new(path), 0o755);
            Ok(())
        }
    }
}

fn download_tree(
    connection: &mut RemoteConnection,
    remote_path: &str,
    local_path: &Path,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    ensure_not_cancelled(cancel)?;
    let entries = list_remote(connection, remote_path)?;
    for entry in entries {
        ensure_not_cancelled(cancel)?;
        let remote_child = entry.path.clone().unwrap_or_default();
        let local_child = local_path.join(&entry.name);
        if entry.directory {
            fs::create_dir_all(&local_child).map_err(|error| error.to_string())?;
            download_tree(connection, &remote_child, &local_child, app, done, total, cancel)?;
            let _ = list_remote(connection, remote_path);
        } else {
            download_entry(connection, &remote_child, &local_child, app, done, total, cancel)?;
            let _ = list_remote(connection, remote_path);
        }
    }
    Ok(())
}

fn upload_tree(
    connection: &mut RemoteConnection,
    local_path: &Path,
    remote_path: &str,
    app: &AppHandle,
    done: &mut u64,
    total: u64,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    ensure_not_cancelled(cancel)?;
    for entry in fs::read_dir(local_path).map_err(|error| error.to_string())? {
        ensure_not_cancelled(cancel)?;
        let entry = entry.map_err(|error| error.to_string())?;
        let child = entry.path();
        let name = util::file_name(&child);
        let remote_child = util::join_remote(remote_path, &name);
        if child.is_dir() {
            mkdir_remote(connection, &remote_child)?;
            upload_tree(connection, &child, &remote_child, app, done, total, cancel)?;
        } else {
            upload_file(connection, &child, &remote_child, app, done, total, cancel)?;
        }
    }
    Ok(())
}

fn tree_bytes(path: &Path) -> u64 {
    if path.is_dir() {
        util::directory_size(path)
    } else {
        fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
    }
}

fn remote_path_total_size(connection: &mut RemoteConnection, path: &str) -> u64 {
    match list_remote(connection, path) {
        Ok(entries) => {
            let trimmed = path.trim_end_matches('/');
            let name = trimmed.rsplit('/').next().unwrap_or(trimmed);
            let is_file_listing = entries.len() == 1 && !entries[0].directory && entries[0].name == name;
            if is_file_listing {
                return entries[0].size;
            }
            entries
                .iter()
                .map(|entry| {
                    if entry.directory {
                        remote_path_total_size(connection, entry.path.as_deref().unwrap_or(path))
                    } else {
                        entry.size
                    }
                })
                .sum()
        }
        Err(_) => remote_file_size(connection, path),
    }
}

#[tauri::command]
pub async fn remote_download(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    remote_paths: Vec<String>,
    target_dir: String,
    skip_paths: Vec<String>,
    operation_id: Option<String>,
) -> Result<TransferResult, String> {
    let remote = state.remote.clone();
    let cancel = operation_id
        .as_deref()
        .map(|id| state.cancellation(id))
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    let op_id = operation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let target_root = PathBuf::from(&target_dir);
        if !target_root.is_dir() {
            return Err(format!("Destination does not exist: {target_dir}"));
        }
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        let mut total = 0u64;
        for path in &remote_paths {
            if skip_paths.contains(path) {
                continue;
            }
            ensure_not_cancelled(&cancel)?;
            total += remote_path_total_size(connection, path);
        }
        let mut done = 0u64;
        let mut completed = 0usize;
        let mut skipped = 0usize;
        let mut errors = Vec::new();
        emit_progress(&app, "download", "", 0, total, 0, 0, false);
        for path in &remote_paths {
            if skip_paths.contains(path) {
                skipped += 1;
                continue;
            }
            ensure_not_cancelled(&cancel)?;
            let name = path.rsplit('/').next().unwrap_or(path).to_string();
            let local = target_root.join(&name);
            let is_dir = list_remote(connection, path)
                .map(|entries| {
                    let trimmed = path.trim_end_matches('/');
                    let n = trimmed.rsplit('/').next().unwrap_or(trimmed);
                    !(entries.len() == 1 && !entries[0].directory && entries[0].name == n)
                })
                .unwrap_or(false);
            let result = if is_dir {
                let tmp = local.with_file_name(format!("{}.mkcdownload", name));
                if tmp.exists() {
                    let _ = util::delete_path(&tmp);
                }
                let r: Result<(), String> = (|| {
                    fs::create_dir_all(&tmp).map_err(|error| error.to_string())?;
                    download_tree(connection, path, &tmp, &app, &mut done, total, &cancel)?;
                    if local.exists() {
                        util::delete_path(&local).map_err(|error| error.to_string())?;
                    }
                    if fs::rename(&tmp, &local).is_err() {
                        util::copy_path(&tmp, &local).map_err(|error| error.to_string())?;
                        util::delete_path(&tmp).map_err(|error| error.to_string())?;
                    }
                    Ok(())
                })();
                if r.is_err() {
                    let _ = util::delete_path(&tmp);
                }
                r
            } else {
                let tmp = local.with_file_name(format!("{}.mkcdownload", name));
                if tmp.exists() {
                    let _ = fs::remove_file(&tmp);
                }
                match download_entry(connection, path, &tmp, &app, &mut done, total, &cancel) {
                    Ok(()) => {
                        let r: Result<(), String> = (|| {
                            if local.exists() {
                                util::delete_path(&local).map_err(|error| error.to_string())?;
                            }
                            if fs::rename(&tmp, &local).is_err() {
                                util::copy_path(&tmp, &local).map_err(|error| error.to_string())?;
                                let _ = fs::remove_file(&tmp);
                            }
                            Ok(())
                        })();
                        if r.is_err() {
                            let _ = fs::remove_file(&tmp);
                        }
                        r
                    }
                    Err(error) => {
                        let _ = fs::remove_file(&tmp);
                        Err(error)
                    }
                }
            };
            match result {
                Ok(()) => completed += 1,
                Err(error) => {
                    if cancel.load(Ordering::Relaxed) || error == "Transfer cancelled." {
                        emit_progress(&app, "download", "", done, total, 0, 0, true);
                        // The FTP data channel may be mid-transfer; drop the connection so
                        // the desynced control channel is not reused.
                        *guard = None;
                        return Err("Transfer cancelled.".to_string());
                    }
                    errors.push(format!("{path}: {error}"));
                }
            }
        }
        emit_progress(&app, "download", "", done, total, 0, 0, true);
        Ok(TransferResult { completed, skipped, renamed: 0, errors })
    })
    .await
    .map_err(|error| format!("Remote download failed: {error}"))?;
    if let Some(id) = op_id {
        state.clear_cancellation(&id);
    }
    result
}

#[tauri::command]
pub async fn remote_upload(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    local_paths: Vec<String>,
    remote_dir: String,
    skip_paths: Vec<String>,
    operation_id: Option<String>,
) -> Result<TransferResult, String> {
    let remote = state.remote.clone();
    let cancel = operation_id
        .as_deref()
        .map(|id| state.cancellation(id))
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    let op_id = operation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        let total: u64 = local_paths
            .iter()
            .filter(|path| !skip_paths.contains(path))
            .map(|path| tree_bytes(Path::new(path)))
            .sum();
        let mut done = 0u64;
        let mut completed = 0usize;
        let mut skipped = 0usize;
        let mut errors = Vec::new();
        emit_progress(&app, "upload", "", 0, total, 0, 0, false);
        for path in &local_paths {
            if skip_paths.contains(path) {
                skipped += 1;
                continue;
            }
            ensure_not_cancelled(&cancel)?;
            let local = PathBuf::from(path);
            let name = util::file_name(&local);
            let remote_target = util::join_remote(&remote_dir, &name);
            let result = if local.is_dir() {
                mkdir_remote(connection, &remote_target)
                    .and_then(|_| upload_tree(connection, &local, &remote_target, &app, &mut done, total, &cancel))
            } else {
                upload_file(connection, &local, &remote_target, &app, &mut done, total, &cancel)
            };
            match result {
                Ok(()) => completed += 1,
                Err(error) => {
                    if cancel.load(Ordering::Relaxed) || error == "Transfer cancelled." {
                        emit_progress(&app, "upload", "", done, total, 0, 0, true);
                        // The FTP data channel may be mid-transfer; drop the connection so
                        // the desynced control channel is not reused.
                        *guard = None;
                        return Err("Transfer cancelled.".to_string());
                    }
                    errors.push(format!("{path}: {error}"));
                }
            }
        }
        emit_progress(&app, "upload", "", done, total, 0, 0, true);
        Ok(TransferResult { completed, skipped, renamed: 0, errors })
    })
    .await
    .map_err(|error| format!("Remote upload failed: {error}"))?;
    if let Some(id) = op_id {
        state.clear_cancellation(&id);
    }
    result
}

/// Whether `path` exists on the server. Listing the parent directory and
/// matching the name works the same for FTP, FTPS and SFTP; a listing
/// failure simply reports "does not exist" (the transfer itself will
/// surface a real connection error).
#[tauri::command]
pub async fn remote_path_exists(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<bool, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        let trimmed = path.trim_end_matches('/');
        let (parent, name) = match trimmed.rsplit_once('/') {
            Some((parent, name)) if !name.is_empty() => {
                let parent = if parent.is_empty() { "/" } else { parent };
                (parent.to_string(), name.to_string())
            }
            _ => ("/".to_string(), trimmed.trim_start_matches('/').to_string()),
        };
        if name.is_empty() {
            return Ok(false);
        }
        Ok(list_remote(connection, &parent)
            .map(|entries| entries.iter().any(|entry| entry.name == name))
            .unwrap_or(false))
    })
    .await
    .map_err(|error| format!("Remote existence check failed: {error}"))?
}

#[tauri::command]
pub async fn remote_download_file(
    state: tauri::State<'_, AppState>,
    remote_path: String,
    local_path: String,
) -> Result<(), String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let app = None::<AppHandle>;
        let mut done = 0u64;
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        let target = PathBuf::from(&local_path);
        match &mut connection.inner {
            RemoteInner::Sftp(sftp) => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
                let mut source = sftp
                    .sftp
                    .open(Path::new(&remote_path))
                    .map_err(|error| error.to_string())?;
                let mut file = fs::File::create(&target).map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut file).map_err(|error| error.to_string())?;
                Ok::<_, String>(())
            }
            RemoteInner::Plain(ftp) => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
                let mut source = ftp
                    .retr_as_stream(&remote_path)
                    .map_err(|error| error.to_string())?;
                let mut file = fs::File::create(&target).map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut file).map_err(|error| error.to_string())?;
                ftp.finalize_retr_stream(source)
                    .map_err(|error| error.to_string())?;
                Ok(())
            }
            RemoteInner::Secure(ftp) => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
                let mut source = ftp
                    .retr_as_stream(&remote_path)
                    .map_err(|error| error.to_string())?;
                let mut file = fs::File::create(&target).map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut file).map_err(|error| error.to_string())?;
                ftp.finalize_retr_stream(source)
                    .map_err(|error| error.to_string())?;
                Ok(())
            }
        }?;
        let _ = (app, done);
        done += target.metadata().map(|meta| meta.len()).unwrap_or(0);
        Ok::<_, String>(())
    })
    .await
    .map_err(|error| format!("Remote download failed: {error}"))?
}

#[tauri::command]
pub async fn remote_upload_file(
    state: tauri::State<'_, AppState>,
    local_path: String,
    remote_path: String,
) -> Result<(), String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut done = 0u64;
        let total = fs::metadata(&local_path).map(|meta| meta.len()).unwrap_or(0);
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        match &mut connection.inner {
            RemoteInner::Sftp(sftp) => {
                let mut source =
                    fs::File::open(&local_path).map_err(|error| error.to_string())?;
                let mut target = sftp
                    .sftp
                    .create(Path::new(&remote_path))
                    .map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut target).map_err(|error| error.to_string())?;
            }
            RemoteInner::Plain(ftp) => {
                let mut source =
                    fs::File::open(&local_path).map_err(|error| error.to_string())?;
                let mut stream = ftp
                    .put_with_stream(&remote_path)
                    .map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut stream).map_err(|error| error.to_string())?;
                ftp.finalize_put_stream(stream)
                    .map_err(|error| error.to_string())?;
            }
            RemoteInner::Secure(ftp) => {
                let mut source =
                    fs::File::open(&local_path).map_err(|error| error.to_string())?;
                let mut stream = ftp
                    .put_with_stream(&remote_path)
                    .map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut stream).map_err(|error| error.to_string())?;
                ftp.finalize_put_stream(stream)
                    .map_err(|error| error.to_string())?;
            }
        }
        done += total;
        let _ = done;
        Ok::<_, String>(())
    })
    .await
    .map_err(|error| format!("Remote upload failed: {error}"))?
}

#[tauri::command]
pub async fn remote_size(state: tauri::State<'_, AppState>, path: String) -> Result<u64, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        remote_total_size(connection, &path)
    })
    .await
    .map_err(|error| format!("Remote size failed: {error}"))?
}

fn remote_scan_inner(
    connection: &mut RemoteConnection,
    root: &str,
    prefix: &str,
) -> Result<Vec<SyncFileDto>, String> {
    let entries = list_remote(connection, root)?;
    let mut result = Vec::new();
    for entry in entries {
        let relative = if prefix.is_empty() {
            entry.name.clone()
        } else {
            format!("{prefix}/{}", entry.name)
        };
        let remote_path = entry.path.clone().unwrap_or_default();
        result.push(SyncFileDto {
            relative: relative.clone(),
            local_path: None,
            remote_path: Some(remote_path.clone()),
            size: entry.size,
            modified_ms: entry.modified_ms,
            directory: entry.directory,
        });
        if entry.directory {
            result.extend(remote_scan_inner(connection, &remote_path, &relative)?);
            let _ = list_remote(connection, root);
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn remote_scan(
    state: tauri::State<'_, AppState>,
    root: String,
) -> Result<Vec<SyncFileDto>, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        remote_scan_inner(connection, &root, "")
    })
    .await
    .map_err(|error| format!("Remote scan failed: {error}"))?
}

#[tauri::command]
pub async fn remote_sync_transfer(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    local_root: String,
    remote_root: String,
    selections: Vec<crate::sync::SyncSelection>,
    upload: bool,
) -> Result<usize, String> {
    let remote = state.remote.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = remote.lock().unwrap();
        let connection = guard
            .as_mut()
            .ok_or_else(|| "No remote connection is open.".to_string())?;
        let total: u64 = selections
            .iter()
            .map(|selection| {
                if selection.directory {
                    0
                } else if upload {
                    fs::metadata(Path::new(&local_root).join(&selection.relative))
                        .map(|meta| meta.len())
                        .unwrap_or(0)
                } else {
                    entry_size(connection, &util::join_remote(&remote_root, &selection.relative))
                }
            })
            .sum();
        let mut done = 0u64;
        let mut copied = 0usize;
        let cancel = Arc::new(AtomicBool::new(false));
        for selection in &selections {
            let relative = selection.relative.replace('\\', "/");
            let remote_path = util::join_remote(&remote_root, &relative);
            let local_path = Path::new(&local_root).join(&relative);
            if selection.directory {
                if upload {
                    mkdir_remote(connection, &remote_path)?;
                } else {
                    fs::create_dir_all(&local_path).map_err(|error| error.to_string())?;
                }
            } else if upload {
                upload_file(connection, &local_path, &remote_path, &app, &mut done, total, &cancel)?;
            } else {
                download_entry(connection, &remote_path, &local_path, &app, &mut done, total, &cancel)?;
            }
            copied += 1;
        }
        emit_progress(&app, if upload { "sync-upload" } else { "sync-download" }, "", done, total, 0, 0, true);
        Ok::<_, String>(copied)
    })
    .await
    .map_err(|error| format!("Remote sync failed: {error}"))?
}

fn entry_size(connection: &mut RemoteConnection, path: &str) -> u64 {
    match list_remote(connection, path) {
        Ok(entries) => entries
            .iter()
            .filter(|entry| !entry.directory)
            .map(|entry| entry.size)
            .sum(),
        Err(_) => 0,
    }
}

/// Returns a safe local temporary path for a remote file so the preview and
/// editor flows can use the same code as local files.
#[tauri::command]
pub async fn remote_temp_path(remote_path: String) -> Result<String, String> {
    let name = remote_path.rsplit('/').next().unwrap_or("download");
    let safe: String = name
        .chars()
        .map(|value| if value.is_alphanumeric() || value == '.' || value == '-' || value == '_' { value } else { '_' })
        .collect();
    let directory = std::env::temp_dir().join("mkcommander-preview");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(safe).to_string_lossy().to_string())
}

#[tauri::command]
pub fn remote_join(parent: String, child: String) -> String {
    util::join_remote(&parent, &child)
}

#[tauri::command]
pub fn remote_parent_path(path: String) -> String {
    util::remote_parent(&path)
}

#[tauri::command]
pub fn remote_paths_equal(left: String, right: String) -> bool {
    left.trim_end_matches('/') == right.trim_end_matches('/')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_remote_directories() {
        assert_eq!(normalize_remote_dir(""), "/");
        assert_eq!(normalize_remote_dir("/"), "/");
        assert_eq!(normalize_remote_dir("home/user/"), "/home/user");
        assert_eq!(normalize_remote_dir("/home/user"), "/home/user");
    }

    #[test]
    fn builds_entry_metadata() {
        let entry = remote_entry("report.PDF".into(), "/x/report.PDF".into(), false, 1234, 0);
        assert_eq!(entry.extension, "pdf");
        assert_eq!(entry.base_name, "report");
        assert_eq!(entry.size, 1234);
    }

    #[test]
    fn parses_posix_ftp_lines() {
        let line = "-rw-r--r-- 1 user group 1234 Jan 12 10:00 report.txt";
        let file = parse_list_line(line).expect("parsable");
        assert_eq!(file.name, "report.txt");
        assert_eq!(file.size, 1234);
        assert!(!file.directory);
    }

    #[test]
    fn parses_mlsd_lines() {
        let file = parse_mlsd_line("type=file;size=1234;modify=20240112100000; report.txt")
            .expect("parsable");
        assert_eq!(file.name, "report.txt");
        assert_eq!(file.size, 1234);
        assert!(!file.directory);
        assert!(file.modified_ms > 0);

        let dir = parse_mlsd_line("type=dir;modify=20240112100000; sub folder")
            .expect("parsable");
        assert_eq!(dir.name, "sub folder");
        assert!(dir.directory);

        let cdir = parse_mlsd_line("type=cdir;modify=20240112100000; .").expect("parsable");
        assert_eq!(cdir.name, ".");
    }

    #[test]
    fn collects_entries_and_skips_dot_entries() {
        let lines = vec![
            "type=cdir; .".to_string(),
            "type=pdir; ..".to_string(),
            "type=file;size=7; hello.txt".to_string(),
            "type=dir; sub".to_string(),
        ];
        let entries = collect_entries(&lines, "/start", parse_mlsd_line);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "hello.txt");
        assert_eq!(entries[0].path.as_deref(), Some("/start/hello.txt"));
        assert!(!entries[0].directory);
        assert_eq!(entries[1].name, "sub");
        assert!(entries[1].directory);
    }

    #[test]
    fn uses_epsv_for_ipv6_control_connections() {
        let ipv4: std::net::SocketAddr = "192.0.2.10:21".parse().unwrap();
        let ipv6: std::net::SocketAddr = "[2001:db8::10]:21".parse().unwrap();
        assert_eq!(data_connection_mode(&ipv4), Mode::Passive);
        assert_eq!(data_connection_mode(&ipv6), Mode::ExtendedPassive);
    }
}
