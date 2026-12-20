# MkCommander – Technical documentation

This document describes the implementation of MkCommander 3.7.17, the Rust +
Tauri 2 rewrite of the JavaFX application CsCommander. It covers architecture,
module responsibilities, data flow, security decisions, build and packaging,
and known limitations.

Last updated: 20 December 2026.

Versioning: plain SemVer `X.Y.Z` (currently **3.7.17**); versions are only
bumped on explicit instruction — then the patch component increments
by 1 (3.7.17 → 3.7.18 …), and the
displayed form equals the stored form. The window title
bar shows program name plus stored form (`MkCommander v3.7.17`, from
`tauri.conf.json` and reinforced via `setTitle` in `main.js`).
`node scripts/check-version.mjs` verifies that all version locations
(Cargo, Tauri config/title, npm + lockfiles, About text, installer names
in the docs) agree; see `CHANGELOG.md`.

## 1. Stack and design principles

| Layer | Technology |
| --- | --- |
| Shell / packaging | Tauri 2 (Windows 10/11 x64) |
| UI | HTML + CSS + vanilla ES modules, no framework or bundler |
| Rendering host | System WebView2 (Microsoft Edge) |
| Backend | Rust (stable, MSVC), Tokio async runtime |
| Persistence | JSON file + Windows DPAPI for passwords |
| PDF | Bundled `pdfjs-dist` (vendored into `src/vendor`) |
| Archives | `zip`, `tar`, `flate2`, `bzip2`, `sevenz-rust`; 7-Zip/WinRAR CLI fallback |
| FTP/FTPS | `suppaftp` + `native-tls` (schannel) |
| SFTP | `ssh2` (libssh2 with the Windows CNG crypto backend) |
| Trash | `trash` crate (Windows Shell) |

Principles:

- All filesystem, archive, network, and persistence work happens in Rust.
  The WebView only renders and keeps interaction state (selection, marks,
  filter, dialogs).
- Blocking work is moved off the UI thread with `tauri::async_runtime::
  spawn_blocking` or dedicated workers; progress is streamed to the frontend
  through Tauri events.
- Paths are validated at every trust boundary (archive names, sync relative
  paths, remote paths).
- The UI language is English. The `Ext` column header is kept.

## 2. Project layout

```text
MkCommander/
├─ package.json                 Tauri CLI + pdfjs-dist, npm scripts
├─ scripts/vendor.mjs           copies pdf.js into src/vendor
├─ src/                         Frontend
│  ├─ index.html                DOM skeleton, menu bar, panes, status bar
│  ├─ styles.css                Theme and layout
│  ├─ js/api.js                 invoke() wrapper
│  ├─ js/menubar.js             Classic top menu bar wired to app actions
│  ├─ js/main.js                App controller, shortcuts, transfers, dialogs
│  ├─ js/panes.js               Pane model: local/remote/archive, sorting, marks
│  ├─ js/preview.js             Text/image/PDF/audio/video preview
│  ├─ js/dialogs.js             Promise-based modal dialogs
│  ├─ js/i18n.js                JSON locales (en fallback), t(), applyI18n()
│  ├─ locales/                  en.json (base), de.json, further languages;
│  │                              en/de also embedded into the binary (fallback)
│  ├─ js/util.js                Formatting, icons, wildcard matching, paths
│  └─ vendor/                   pdf.min.mjs, pdf.worker.min.mjs
├─ src-tauri/
│  ├─ Cargo.toml
│  ├─ build.rs
│  ├─ tauri.conf.json           Window, CSP, asset protocol, bundle targets
│  ├─ capabilities/default.json
│  ├─ icons/
│  ├─ locales/                  bundle-resource mirror of src/locales/*.json
│  └─ src/
│     ├─ main.rs                Tauri entry point
│     ├─ lib.rs                 Builder, window restore/persist, command registry
│     ├─ state.rs               AppState: settings, remote session, cancellations
│     ├─ settings.rs            JSON settings + DPAPI
│     ├─ fs_ops.rs              Listing, drives, mkdir, rename, copy/move/delete,
│     │                         properties, path predicates, file equality
│     ├─ util.rs                Path safety, copy/move/delete primitives,
│     │                         sizes, timestamps, remote path helpers
│     ├─ search.rs              Wildcard name/content search with cancellation
│     ├─ rename.rs              Multi-rename tokens and two-phase apply
│     ├─ archive.rs             Archive index, safe extraction, ZIP creation
│     ├─ preview.rs             Text decoding/encoding, text pair diff
│     ├─ shell.rs               Shell integration, system beep, open_url
     ├─ mise.rs                mise detection, search, command execution/install
│     ├─ sync.rs                Local scan, sync selections and copy
│     ├─ dialogs.rs             Native pickers, home dir, intro video, file stamp
│     ├─ locales.rs             Locale discovery; en/de embedded in the binary
     └─ remote/mod.rs          FTP/FTPS/SFTP sessions, transfers, scan/sync
└─ docs/
   ├─ TECHNICAL.md               this file
   ├─ DEVIATIONS.md              deliberate differences to the Java original
   └─ REWRITE-PLAN.md            original analysis and milestone plan
```

## 3. Backend modules

### 3.1 `lib.rs`

- Builds the Tauri app, registers `tauri_plugin_dialog`, manages `AppState`.
- Restores window position/size/maximized state in `setup`, clamped to visible
  monitors (minimum 320×200 restore guard; UI minimum is 640×420).
- Persists geometry on `CloseRequested`.
- Registers every command (see section 5).

### 3.2 `state.rs`

`AppState` contains:

- `settings: Arc<Mutex<Settings>>` – loaded once at startup.
- `remote: Arc<Mutex<Option<RemoteConnection>>>` – at most one remote session.
- `cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>` – used by
  search and transfers.

### 3.3 `settings.rs`

- JSON at `%APPDATA%\MkCommander\settings.json`, written atomically through a
  temporary file + rename.
- Loads tolerantly: invalid JSON falls back to defaults.
- Passwords in `profiles[].password` and `last_connection.password` are
  encrypted with DPAPI (`CryptProtectData`) before writing and decrypted on
  load. The stored format is `dpapi:<base64>`; if DPAPI fails the value is
  written as `plain:<password>` so the failure is explicit.
- Commands: `settings_get`, `settings_set`, `profile_save`, `profile_delete`,
  `last_connection_get`, `last_connection_save`, `directories_save`.
- `directories.show_hidden` is a global persisted flag (both panes share it,
  like the sort settings). Older settings files without the field deserialize
  to `true` (historical default: hidden files shown).

### 3.4 `fs_ops.rs`

- `list_local(path, show_hidden)` returns `EntryDto` items with `path`, `name`,
  `directory`, `size`, `modifiedMs`, `modified`, `extension`, `baseName`, and
  `hidden`.
- `list_drives()` enumerates `A:`–`Z:` and reads volume labels with
  `GetVolumeInformationW`. The DTO `label` is the full display text
  (`C:\ (System)`); the drive dropdown shows only the root (`C:\`) while
  closed and the full label in the open list. The same worker threads also
  return the drive type (`GetDriveTypeW` mapped to `kind`: fixed,
  removable, network, cdrom, ramdisk, unknown) and free/total space
  (`GetDiskFreeSpaceExW`, `freeBytes`/`totalBytes`, `None` when
  unavailable); the 200 ms label deadline applies to all of it. The
  frontend re-reads the list dynamically (`refreshDrives`, deduped and
  throttled) on drive-menu open, window focus, pane refresh and a 30 s
  timer, re-rendering the drive selectors only on changes.
- `create_folder`, `rename_path`, `properties`, `path_exists`,
  `is_directory`, `parent_path`, `directory_size`, `files_equal`.
- `copy_entries` / `move_entries` accept `sources`, `target_dir`,
  `overwrite` (all), `overwrite_paths`, and `skip_paths`; `transfer_conflicts`
  reports the sources whose top-level target already exists. They build a
  job list, emit `transfer-progress`, and return
  `TransferResult { completed, skipped, errors }`. The frontend always
  confirms copy/move/upload/download/delete first (entry list dialog),
  asks per conflict (Overwrite / Overwrite all / Skip / Skip all / Cancel),
  and clears the source pane's marks only after an error-free transfer or
  delete; cancel/error keeps the marks. `remote_upload` / `remote_download`
  take the same `skip_paths`, and `remote_path_exists` checks a remote
  target by listing its parent directory.
- `delete_to_trash` uses the Windows Recycle Bin; `delete_permanent` is used
  only for internal move clean-up and remote flows.

### 3.5 `util.rs`

Path and file primitives shared by the other modules:

- `absolute` + `lexical_normalize` for stable comparisons.
- `copy_path`: rejects source == target and copying a directory into itself,
  copies symlinks as symlinks, and does not traverse links.
- `move_path`: rename first, cross-volume copy+delete fallback, preserves
  timestamps.
- `delete_path`: removes symlinks themselves, never their targets.
- `safe_join`, `normalize_archive_name`, `unsafe_archive_name` implement
  Zip-Slip protection (absolute paths, drive letters, `..`, empty segments).
- `directory_size`, `files_equal`, `is_hidden`, remote path helpers.

### 3.6 `search.rs`

- Recursive walk with `walkdir`, wildcard matching (`*`, `?`, `*.*` = `*`),
  optional content search (UTF-8, line based), optional directories.
- Emits `search-progress` events and checks an atomic cancellation flag per
  directory. `search_cancel` sets the flag.
- Returns `SearchResult { path, name, directory, relative }`.

### 3.7 `rename.rs`

- Token expansion: `[N]` name, `[E]` extension, `[C]` counter, `[C:n]` padded
  counter; optional search/replace; case-insensitive conflict detection.
- `multirename_preview` returns `RenamePair` values.
- `multirename_apply` validates the preview against the selection and applies
  renames in two phases (temporary names first) to support cycles and rolls
  back on failure.

### 3.8 `archive.rs`

- Detects format by extension: ZIP, TAR, TAR.GZ, TAR.BZ2, GZ, 7z; unknown
  archive extensions go through an installed 7-Zip (`7z.exe`) or WinRAR
  (`WinRAR.exe`) CLI.
- Keeps an in-memory `HashMap<session_id, ArchiveSession>` with the index,
  materialized temp directory, and cleanup flag.
- `archive_open` returns `session_id`, `name`, `root`, `entries`, `file_count`.
- `archive_list` browses a directory inside the open archive.
- `archive_extract_entries` validates and normalizes names, drops selections
  covered by a selected parent folder, refuses to overwrite unless `replace`
  is set, and counts extracted top-level items.
- `archive_extract_zip` extracts a whole ZIP from a local panel.
- `archive_create_zip` packs local files/folders and prevents the output file
  from including itself.
- `archive_extract_entry_temp` extracts one entry to a temp file for nested
  archive browsing.
- `archive_close` removes temporary materializations.

### 3.9 `preview.rs`

- `preview_info` classifies a path into text/image/pdf/audio/video/unsupported
  based on extension.
- `read_text_preview` reads up to 2 MB and decodes UTF-8 BOM, UTF-16 LE/BE,
  UTF-8, then Windows-1252; `.bat`/`.cmd` prefer Windows-1252 for legacy files.
- `read_text_pair` loads two text files (max 5 MB each) and computes an aligned
  line diff: common prefix/suffix runs, unique-line anchors, and a bounded LCS
  fallback. `rows` carries `same`/`changed`/`added`/`removed` kinds with
  left/right line indices, so an inserted line only marks that row and the
  following identical lines stay equal.

### 3.10 `shell.rs`

- `open_default` uses the Windows shell association.
- `open_shell` (Enter/double-click) and `execute_shell_file` use `cmd /c start`
  for `.exe`, `.bat`, `.cmd`, `.com`, `.lnk`.
- `open_in_editor` explicitly opens text files in Notepad on Windows and never
  executes shell files. This is the F4 path.
- `open_with` opens the “Open with” dialog; `reveal_in_explorer` selects the
  file in Explorer.
- `open_properties` normalizes the path first (`normalize_shell_path`:
  absolute, `.`/`..` and duplicate separators resolved lexically, `\\?\`
  verbatim prefix stripped, existence checked) and then opens the Windows
  properties sheet via `ShellExecuteExW` with `SEE_MASK_INVOKEIDLIST` and the
  foreground window as parent, falling back to `SHObjectProperties`. Both
  failures are logged and returned with their exact Win32 error codes; the
  frontend shows them under the localized `properties.openFailed` title.
- `system_beep` is the last-resort success sound.

### 3.11 `sync.rs`

- `scan_local_files(root)` walks a tree and returns `SyncFileDto` items with
  relative path, directory flag, size, and modified time.
- `sync_copy_local(left_root, right_root, selections, left_to_right)` copies
  only the selected rows, creates parent directories, and overwrites existing
  destination files. It never deletes anything.

### 3.12 `remote/mod.rs`

- `RemoteConnection` wraps `suppaftp::FtpStream`, `NativeTlsFtpStream`, or an
  `ssh2::Sftp` session.
- FTP: passive mode with EPSV on IPv6 control connections and PASV on IPv4,
  UTF-8, binary transfers, timeouts, size queries.
- Remote listings prefer MLSD (parsed per RFC 3659: `type`, `size`, `modify`)
  and fall back to classic LIST when MLSD is unsupported or unparseable.
  Unparseable non-empty responses return a clear error instead of an empty
  pane; only genuinely empty directories return an empty list. If the default
  `/` start directory cannot be listed, the login directory (`PWD` /
  `realpath(".")`) is used.
- FTPS: `native-tls`/schannel with certificate verification.
- SFTP: password auth; the host key is checked against
  `~/.ssh/known_hosts` with `CheckResult::Match` required. `Mismatch`,
  `NotFound`, and `Failure` abort the connection.
- Transfers stream bytes and emit `remote-progress`; uploads create missing
  parent directories, downloads recurse into remote directories.
- `remote_scan` mirrors a remote tree into `SyncFileDto` values.
- `remote_sync_transfer` copies selected rows in one direction and creates
  parent folders.
- Remote delete is recursive and permanent.

### 3.13 `dialogs.rs`

Native folder/file/save dialogs via `tauri-plugin-dialog`, plus
`home_directory`, `intro_video_path` (`intro.mp4` next to the executable or in
the working directory), and `file_stamp` (modified time + size) used by the F4
remote watcher.

## 4. Frontend modules

### 4.1 `index.html` and `styles.css`

- Window title (`MkCommander v3.2.0` in the OS title bar, set in
  `tauri.conf.json` and via `setTitle` at startup), classic menu bar
  (`#menubar`), two `.pane` sections,
  status bar, context menu container, and `<dialog>` modals (one per open
  dialog, so nested dialogs stack). There are no top/function button bars:
  every former button now lives in the menu bar (see `js/menubar.js`).
- Menu categorization rule (also in the header comment of `js/menubar.js`):
  **File** = operations on the selected entry/entries; **Edit** =
  selection/marking; **View** = pane/list display state; **Connections** =
  remote session lifecycle; **Tools** = operations beyond a single entry and
  integrations (find, compare, synchronize, mise, terminal); **Help** =
  documentation/about only. New features go into exactly one category by
  this order, with one unique mnemonic letter per menu.
- Each pane has a drive selector (with per-type icon) and a drive letter
  bar right of it (icon + letter for every present drive, click switches,
  current drive highlighted, horizontally scrollable), plus browse/parent/
  refresh buttons and filter input in the toolbar row, and its own path
  row directly underneath (editable path input plus the selected drive's
  free/used space with usage bar), a remote badge, sortable header
  (`Name`, `Ext`, `Size`, `Modified`), virtualized list body, preview
  panel, and footer.
- Dark frame / grey panel / yellow button theme with a green preview toggle.

### 4.2 `api.js`

Thin wrapper over `window.__TAURI__.core.invoke`.

### 4.3 `panes.js`

`Pane` owns one side:

- Modes: `local`, `remote`, `archive`; `navigate`, `enter`, `goUp`, `refresh`,
  `openArchive`, archive history/step-out, remote listing.
- Sorting (`..` first, then folders, then files; global column/direction),
  filtering, multi-selection, marks per mode.
- Virtual list rendering with spacer + absolutely positioned rows, keyboard
  navigation, context menu hook, status/footer updates.
- Parent-focus restoration after leaving a folder.

### 4.4 `preview.js`

- Text rendering with encoding label, image via `convertFileSrc`, PDF.js with
  page controls and zoom, audio/video elements with play/pause.
- Image viewer zoom: `imageState` holds the shown `<img>`, its natural size
  and the current factor (clamped 10 % - 800 %); `applyImageZoom()` sets
  explicit pixel dimensions and adjusts `scrollLeft`/`scrollTop` so the
  point under the anchor (mouse pointer, pinch midpoint, viewport centre)
  stays fixed. Inputs: `+`/`=`/`-` and numpad via `handlePreviewKey`, wheel
  (non-passive, pointer-anchored), two-finger pinch (`touchstart`/
  `touchmove`, one finger pans through native scrolling) and `0`/
  double-click for the zoom toggle (zoom in anchored at the click while
  the image fits, back to fit once enlarged) and left-button pointer
  panning while the image overflows the viewer (scroll offsets, so wheel
  and key zoom keep the same geometry). The factor is shown in
  `.preview-zoom`.
- Preview replaces the list in the opposite pane; “Show file list” closes it.
- Remote preview uses a downloaded temp file cached by remote path.
- Keyboard: `focusableControls()` lists the preview-panel stops (head
  button, PDF prev/next, media, unsupported button, then the content area);
  `handlePreviewKey()` scrolls text/other content with arrows/Page/Home/End
  and turns PDF pages (`prevPdfPage`/`nextPdfPage`). Tab cycling
  (source list ↔ preview stops) and F3/Escape close with focus restore live
  in `main.js` (`cyclePreviewFocus`, `previewPaneForFocus`).

### 4.5 `main.js`

- App bootstrap: settings, drives, initial panes, event listeners.
- Global keyboard handling (Tab, F2–F8, Delete, Alt+F7, Ctrl+F/A/M/R/D,
  Alt+W, Alt+T for the active pane's terminal, Alt+F4 to quit with a
  confirmation dialog (plain F4 keeps editing), Space, arrows,
  PageUp/Down, Home/End, Escape, context menu).
  Ctrl+F opens the slim profile picker (`showProfilePicker`, saved
  profiles only, no auto-connect; the full Connect dialog from the
  Connections menu is unchanged); Ctrl+D disconnects only when a remote
  session is active and otherwise falls through unhandled. After a
  connect, the status text reads `Connected to <protocol>: <host>` and
  the status-extra shows `Ctrl+D disconnects — <remote path>`.
- Quick search: a letter/digit typed while the list has focus opens a small
  search bar at the active pane's bottom edge and jumps to the first entry
  whose name starts with the typed prefix (case-insensitive). Backspace
  edits, Escape keeps the selection and closes, Enter opens the entry;
  navigation keys, pane switches and pane reloads close it. Dialogs, text
  fields and open menus never trigger it.
- Copy/move orchestration, overwrite confirmation and conflict checks,
  progress overlay, remote transfer directions, archive pack/extract.
- F3 preview toggle semantics and automatic-preview state (off at startup,
  the first F3 enables it).
- Edit watchers (`editWatchers`): `watchRemoteEdit` polls a downloaded
  remote file, uploads it back and refreshes the remote pane after saves;
  `watchLocalEdit` polls `file_stamp` (modified time + size) of a locally
  edited file and calls `refreshEditedFile`, which refreshes every local
  pane showing that folder (`preserveKey` keeps the cursor; separators are
  unified before comparing `dirname()` with the pane path) and re-renders
  an open preview of the file as soon as the editor saves. On window
  focus, `onWindowFocus` re-checks all local watchers immediately and
  re-lists the active local folder, refreshing only when the entry
  signature changed (no flicker, selection preserved).
- File/folder context menu (`showContextMenu`, right-click or Menu key /
  Shift+F10, immediate keyboard focus) in fixed groups separated by lines:
  open/edit/print/favorite/view, open-with/copy-path/show-in-explorer,
  clipboard cut/copy (CF_HDROP via `clipboard_set_files`)/pack/extract,
  shortcut/delete/rename/copy/move, then pane actions; Properties (Windows
  shell dialog for local entries, built-in dialog for remote/archive) is
  always the final entry. Ctrl+V pastes the clipboard file list
  (`clipboard_get_files`: CF_HDROP + Preferred DropEffect) into the active
  local pane, moving instead of copying when the content was cut.
  Pasting never prompts on name conflicts: the backend renumbers
  colliding destinations (`Murat - 1`, `Datei - 2.txt`, next free number
  wins, batch-aware) when `renameConflicts` is set and reports the count
  in `TransferResult.renamed`; F5/F6 copy/move keep the overwrite prompt.
  Only pasting a folder into itself/a descendant is skipped.
  Printing first shows an in-app preview/confirmation dialog
  (`showPrintPreview`); only after confirming is the shell print verb
  invoked, falling back to opening text files in the editor when no verb
  is registered (localized dialog instead of raw errors); PDFs get the
  same default-app offer, and images skip the shell print verb entirely
  (it triggers an internal-error popup in the Windows Photos print flow)
  and open in the default app instead. Ctrl+C copies the selection to
  the file clipboard (`copySelectionToClipboard`); Ctrl+V/Ctrl+Insert/
  Shift+Insert
  paste it back. Saved favorites
  also appear as direct-jump entries at the end of the File menu
  (rebuilt by `syncFavoritesMenu` in menubar.js on every menu open;
  entries carry their own mnemonic letters).
  A free-field right-click (or Menu key in a folder without entries) opens
  the folder menu (`showFolderContextMenu`): Paste/New folder/New file
  (local only; name prompt + `create_empty_file`, or
  `create_empty_file_unique` when the localized default name is confirmed
  unchanged - it appends `1`, `2`, ... before the extension on collisions),
  pane actions, and the
  current folder's Properties last. The mise dialog can be minimized via
  its title-bar `_` button (a real close with preserved state: the job,
  packages and console output survive in the detached element and are
  rehydrated into a fresh dialog on restore via the floating chip -
  pulsing on completion - or by reopening the menu entry), and
  its Path-install footer action runs the user-PATH shims script in
  PowerShell (`mise_path_install`). Each pane owns an independent
  terminal (`views` keyed by pane in terminal.js; output routed by
  session id; the backend keeps one PTY session per half in a
  `HashMap` in `state.terminal` - opening/closing one never touches
  the other; Tab pane switching focuses the target pane's open
  terminal via `focusTerminalForPane`): Tools → Terminal toggles only the active pane's view, the
  other pane's terminal stays visible and running, and the head Close
  button terminates just that pane's session (`closeTerminalSession`);
  output keeps accumulating in xterm while a view is hidden. When `git` is missing, the Git bar
  offers a winget installation (`install_git`, Git.Git) and retries the
  original command once afterwards; `git_program` also probes the
  standard Git install locations. Mise installation now prefers the
  official PowerShell installer (`irm https://mise.run/powershell | iex`,
  winget only as fallback) and prepends the located mise directory to
  the process PATH afterwards.
  Entries that cannot work for the entry/mode (Print/Edit/Lister for
  folders, local-only actions outside local panes, Delete/Rename in
  archives) are hidden. Every entry carries a unique localized mnemonic
  letter (enforced for all `context.*` label keys by check-locales).
  Favorites persist in `settings.favorites` (`favorite_add`/`favorite_remove`)
  and are managed/opened from Tools → Favorites.
- F4 local/remote editing and the remote change watcher.
- Connection dialog with profiles and last-connection reconnect. Both the
  dialog connect and `reconnectLast()` target the currently active pane
  (`connectRemote` resolves the target from `activePane`); the saved
  `last_connection.pane` field is informational only and must not force a
  side or move focus.
- Search dialog with progress/stop/jump, multi-rename dialog, properties,
  content compare, directory sync (local and remote), error/confirmation
  dialogs, success sound.
- Directory sync dialogs use `loadTextDiff`/`renderTextDiff` to show the
  aligned line diff when a row exists on both sides and is double-clicked.

### 4.6 `dialogs.js` and `util.js`

- `openModal`, `showError`, `showConfirm`, `showPrompt` return Promises and
  support keyboard handling (Enter/Escape, focus trap). Scroll-only dialogs
  (no fields, scrollable body, e.g. Help → Keyboard shortcuts) focus the
  body on open; ArrowUp/Down scroll it line-wise, PageUp/PageDown page-wise,
  Home/End jump to top/bottom, and Enter activates the primary button.
- Footer buttons carry unique underlined mnemonics (`data-mnemonic`, pinned
  via the optional `mnemonic` button field or auto-assigned per dialog).
  Alt+letter always triggers the button while its dialog is open; a plain
  letter does so only outside text fields. Handling is scoped to the dialog
  element and stopped there, so background pane/menu shortcuts never fire
  behind an open dialog. The progress window (`#modal`) follows the same
  rule for its Close button. Its **Background** button (mnemonic `B`,
  `backgroundProgress()` in `main.js`) closes the modal without cancelling
  the backend transfer: progress keeps updating the status bar, Tools →
  Background transfer… reopens the dialog, and completion/error handling of
  the running operation is unchanged.
- Each `openModal` call creates its own `<dialog>` element and `isDialogOpen()`
  checks whether any modal is open. Nested confirmations therefore stack above
  their parent instead of reusing or closing it.
- Every dialog (including the progress window) is draggable by its title bar.
  One delegated `mousedown`/`mousemove`/`mouseup` handler on `document`
  translates the dialog, clamps it to the viewport, and suppresses text
  selection while dragging without affecting input fields.
- Utilities: HTML escaping, byte formatting, timestamps, extension/basename,
  category file icons, wildcard matching, drive detection, path joining,
  debounce.

## 5. Command and event interface

Commands are registered in `lib.rs` with `tauri::generate_handler!`. Arguments
are camelCase in JavaScript and snake_case in Rust (Tauri converts them).

Groups:

- Filesystem: `list_local`, `list_drives`, `create_folder`, `rename_path`,
  `copy_entries`, `move_entries`, `delete_to_trash`, `delete_permanent`,
  `properties`, `path_exists`, `is_directory`, `parent_path`,
  `directory_size`, `files_equal`.
- Dialogs/shell: `pick_folder`, `pick_file`, `save_file`, `home_directory`,
  `intro_video_path`, `file_stamp`, `open_default`, `open_shell`, `open_with`,
  `reveal_in_explorer`, `open_in_editor`, `execute_shell_file`, `system_beep`.
- Search/rename: `search`, `search_cancel`, `multirename_preview`,
  `multirename_apply`.
- Archives: `archive_open`, `archive_list`, `archive_close`,
  `archive_extract_entries`, `archive_extract_entry_temp`,
  `archive_extract_zip`, `archive_create_zip`.
- Preview: `preview_info`, `is_text_file`, `read_text_preview`,
  `read_text_pair`.
- Sync: `scan_local_files`, `sync_copy_local`, `remote_scan`,
  `remote_sync_transfer`.
- Remote: `remote_connect`, `remote_disconnect`, `remote_info`, `remote_list`,
  `remote_mkdir`, `remote_rename`, `remote_delete`, `remote_download`,
  `remote_upload`, `remote_download_file`, `remote_upload_file`, `remote_size`,
  `remote_temp_path`, remote path helpers.
- Settings: `settings_get`, `settings_set`, `profile_save`, `profile_delete`,
  `last_connection_get`, `last_connection_save`, `directories_save`.
- mise: `mise_status`, `mise_search`, `mise_run`, `mise_cancel`,
  `mise_install`, `mise_open_site`. Only an allowlist of mise subcommands is
  accepted; output is streamed via the `mise-output` event (`jobId`, `stream`,
  `line`) and commands run in `spawn_blocking` with cancellation support.
- Terminal/Git: `terminal_open`, `terminal_write`, `terminal_close`,
  `git_exec`, `git_context`. `git_exec` runs an allowlisted composed Git
  command (single argv entries, no shell) in the target pane's directory via
  the shared process runner and streams progress on `mise-output` matched by
  job id; `git_context` reports current branch/branches/tags/remotes (no
  longer needed by the bar, whose flag lists are now a fixed per-command
  configuration). The Git bars live at the bottom of each pane
  (`clone-bar` in `index.html`, composed in `panes.js`) as
  [action dropdown] → [text field with the full editable command] →
  [▶ run button] → [output dialog]. `GIT_ACTIONS` in `panes.js` holds the
  28 fixed actions in workflow order with their command templates
  (`git clone Link`, `git commit -m "Nachricht"`, …); selecting one
  prefills the text field unless the user edited it manually
  (`applyGitTemplate` compares against the last prefill). Execution
  tokenizes the text field quote-aware (`tokenizeGitCommand`), blocks
  while a placeholder token (`Link`/`Branchname`/`Nachricht`) is still
  present (status hint + red highlight), and runs only via the ▶ button.
  Unchanged placeholders are also drawn in red by a transparent-input
  overlay (`.git-input-highlight`, identical font/padding/line-height,
  scroll-synced); after each run the bar state resets (dropdown back to
  its placeholder, force-refill) so reselection always refills.
  After every run, `showGitOutputDialog` shows the full stdout/stderr
  (command + working directory in the title, scrollable monospace,
  Copy/Close, “Command executed successfully (exit code 0).” for silent
  successes, exit-code line on failure). The backend
  `validate_git_args` mirrors the same allowlist as the security
  boundary. Independent interactive PTY PowerShell sessions per pane half
  (`terminal.rs` via `portable-pty`, stored by session id in a `HashMap` in
  `AppState`): keystrokes go raw to the PTY (exactly once per
  keystroke via xterm.js `onData`), raw output bytes stream base64-encoded
  via the `terminal-output` event and are rendered by vendored xterm.js
  (`src/vendor/xterm`, copied by `scripts/vendor.mjs`), which handles
  ANSI/VT, prompt redraws and `cls`/`clear` natively. A streaming
  `TextDecoder` prevents replacement characters at chunk borders; the
  FitAddon plus `terminal_resize` keep the PTY size in sync. The line
  console (`createConsole` in `src/js/terminal.js`) is used by the mise
  dialog only. Each pane owns its own terminal panel and view; the active
  pane's directory is passed as `cwd`; toggling only adds a `terminal-open`
  class to that pane without touching the other half's session (Escape
  hides the active view when no dialog is open). Tab inside a terminal is
  intercepted by xterm's custom key handler: it stops the event, sends
  nothing to the PTY and calls `switchPane()`, which moves focus to the
  other half's terminal (or file list) via `focusTerminalForPane`.

Events:

| Event | Payload |
| --- | --- |
| `transfer-progress` | `current`, `index`, `total`, `doneBytes`, `totalBytes`, `finished` |
| `remote-progress` | same shape with `operation` (`upload`/`download`) |
| `search-progress` | `searchId`, `visited`, `matches`, `finished` |
| `mise-output` | `jobId`, `stream` (`stdout`/`stderr`/`info`), `line` |

Startup profiling: set `MKCOMMANDER_PROFILE=1` before `npm run dev` to print
`[profile]` timings to stderr. `list_local` reports read+metadata and sort
phases; `list_drives` reports candidate count and received labels. Volume
labels are fetched in parallel with a 200 ms budget — a suspended network
drive (e.g. a sleeping NAS) shows without a label instead of blocking startup
for seconds. `list_local` uses one metadata access per entry via
`DirEntry::metadata()` (cached `WIN32_FIND_DATA` on Windows; symlink targets
are resolved only for links) and a cached sort key. Both panes load in
parallel; `list_local`/`list_drives` run via `spawn_blocking`.

## 6. Security

- **Password storage:** DPAPI per Windows user; stored as `dpapi:<base64>`.
  The `plain:` fallback is explicit and documented. No custom cryptography.
- **SFTP host keys:** mandatory `known_hosts` verification; unknown or changed
  keys abort the connection.
- **FTPS:** certificate validation stays enabled; no “accept any” override.
- **Archives:** Zip-Slip, absolute path, drive letter, and `..` rejection;
  archive panels are read-only; existing files are not overwritten unless the
  user confirms.
- **Path operations:** source == target and directory-into-itself checks;
  symlinks are copied/deleted as links, never traversed.
- **Remote delete:** permanent, always behind a confirmation dialog.
- **Shell:** F4 never executes `.exe/.bat/.cmd/.com/.lnk`; execution only
  happens on Enter/double-click.
- **WebView:** CSP restricts sources; the asset protocol is enabled for local
  previews. No remote content is loaded into the app.

## 7. Build and packaging

See `README.md` for prerequisites. Key commands:

```powershell
npm install
npm run vendor
cargo test --manifest-path src-tauri\Cargo.toml
npm run build
```

`src/vendor/` is generated by `npm run vendor` and is excluded from version
control. The `predev`/`prebuild` scripts refresh it automatically, so a fresh
clone only needs `npm install`.

`npm run build` runs `tauri build`, producing:

- `src-tauri/target/release/mkcommander.exe` and the Tauri launcher
  `MkCommander.exe` app.
- `src-tauri/target/release/bundle/nsis/MkCommander_3.7.17_x64-setup.exe`.
- `src-tauri/target/release/bundle/msi/MkCommander_3.7.17_x64_en-US.msi`.
- `src-tauri/target/release/bundle/msix/MkCommander_3.7.17.0_x64.msix` (and
  `.msixupload`) via `scripts/build-msix.ps1` — MSIX for the Microsoft
  Store with the Partner Center identity (`ConanCobra.MkCommander`,
  publisher `CN=A4CCD9A1-BC58-4C2D-960C-DD76DDB8D1C9`, package family
  `ConanCobra.MkCommander_y4g9nsne36t6g`).

Tauri config highlights:

- `frontendDist: "../src"` (no frontend build step).
- Window 1280×780, minimum 640×420, resizable, restored geometry.
- Asset protocol enabled with scope `**` for local previews.
- CSP allows `self`, `asset:`, `http://asset.localhost`, `data:`, `blob:`,
  and `ws:`-free IPC only.

Rust profile: `opt-level = "s"`, `lto = true`, `codegen-units = 1`,
`strip = true`, `panic = "abort"`.

## 8. Tests

Rust tests (`cargo test`) cover:

- File copy/move/delete, identical source/target, recursive copy protection,
  symlink semantics (`util`).
- ZIP creation/extraction, folder indexing, Zip-Slip rejection (`archive`).
- Multi-rename token expansion and cyclic rename two-phase apply (`rename`).
- Wildcard matching (`search`).
- Text decoding (UTF-8, UTF-16, Windows-1252), text detection, and the aligned
  line diff (`preview`).
- Settings JSON round-trip with password handling (`settings`).
- Remote path normalization, entry metadata, MLSD/LIST parsing, `.`/`..`
  filtering, and IPv6/EPSV mode selection (`remote`).

The suite currently contains 29 Rust tests. There are no automated UI tests.
Manual smoke tests are described in `docs/REWRITE-PLAN.md` and the final
delivery report.

## 9. Known limitations and technical debt

- Only one remote connection at a time; no connection manager tabs.
- No remote-to-remote transfer, persistent queue, resume, or bandwidth limits.
- FTP over IPv6 requires EPSV support in the server (RFC 2428); IPv4 keeps the
  classic PASV command for compatibility.
- SFTP supports password authentication only (no key files/agent).
- Local copy/move run in Rust but still emit progress per file rather than
  per byte.
- Text search assumes UTF-8; binary content is not searched.
- Detailed text comparison is limited to 5 MB per file.
- Remote preview caches are not evicted during the session.
- Archive formats other than ZIP/TAR/GZ/7z depend on 7-Zip/WinRAR being
  installed.
- WebView2 determines which audio/video codecs play in-panel; others fall back
  to the system player.
- No code signing; the installer is unsigned.
- No automated UI/integration tests.

## 10. Relationship to the Java original

The Java project `../CsCommander` was only read, never modified. All functional
areas were mapped in `docs/REWRITE-PLAN.md`; deliberate differences are listed
in `docs/DEVIATIONS.md`. The dormant Java classes `RemoteBrowserWindow` and
`WindowsWindowFrame` had no callers and were not ported.
