# MkCommander

MkCommander is a native dual-pane file manager for Windows 10/11 (x64). It is a
complete rewrite of the JavaFX project **CsCommander** as a Rust + Tauri 2
application with an HTML/CSS/JavaScript user interface. It needs no Java
runtime and does not bundle Electron; the UI runs in the system WebView2.

Source code and issue tracker: <https://github.com/conancobra/MkCommander>

## Features

### File management

- Two independent local panels with the classic commander layout.
- Copy (F5) and move (F6) between panels, create folders (F7), rename (F2),
  delete (F8/Delete; local files go to the Windows Recycle Bin). Copy, move,
  upload/download and delete always ask first (Total Commander style, with
  an entry list); existing destination files prompt per file with
  Overwrite / Overwrite all / Skip / Skip all / Cancel. The confirming
  button of delete/remove dialogs is highlighted in red. After a successful
  copy/move/transfer/delete the marks are cleared automatically; on cancel
  or error they stay.
- Multi-select, independent marks (Space or a click on the entry's icon;
  marked names are shown in red), select
  all (Ctrl+A), mark all visible (Ctrl+M).
- Sort by **Name**, **Ext**, **Size**, or **Modified**. The column and
  direction are global and remembered across folders and restarts.
- Drive selector with follow rule: if the other panel already shows the
  selected drive, its current folder is adopted; otherwise the last folder used
  on that drive is restored. Every drive carries a type icon (hard disk,
  removable/USB, network, CD/DVD, RAM disk) in the selector and the open
  list; closed, the selector shows icon + short root (`C:\`), the open list
  shows the full label (`C:\ (System)`), and a drive letter bar right of the
  dropdown shows icon + letter (`C:`) for every present drive (click to
  switch; the current drive is highlighted). The display stays in sync on
  every navigation, and the drive list refreshes dynamically when drives are
  connected or removed.
- Path bar on its own row under the drive selector: editable path field
  plus the selected drive's free/used space (e.g. â€œFree: 42.1 GB Â· Used:
  188.9 GB of 231.0 GBâ€) with a usage bar, updated on drive changes and
  file operations.
- Folder picker, parent button (Backspace/â†‘) and refresh (Ctrl+R).
- When leaving a folder, the cursor returns to the folder you came from.
- Hidden files are shown by default and can be toggled.
- Swap panes and refresh both panes from the **View** menu.
- Context menu (right-click or Menu key/Shift+F10), grouped with separators:
  Open/Edit/Print/Add to favorites/View (Lister) â€“
  Open withâ€¦/Copy path/Show in Explorer â€“ Cut/Copy (to the Windows
  clipboard as files)/Pack ZIP/Extract â€“ Create shortcut/Delete/Rename/
  Copy/Move to other pane â€“ pane actions â€“ and **Properties** (Windows
  dialog for local entries) always as the very last entry. Entries that do
  not apply (e.g. Print, Edit, or Lister view for folders; local-only
  actions in remote/archive panes) are hidden. Every entry has a unique
  underlined mnemonic letter (localized) that activates it directly from
  the keyboard. Favorites added here are managed and opened via
  **Tools â†’ Favoritesâ€¦** or **Ctrl+Shift+F** (adding shows a status
  confirmation with the total number of saved favorites); while favorites
  exist they also appear as direct-jump entries at the end of the **File**
  menu. Printing first shows a preview/confirmation dialog (text content
  for text files) and only then uses the Windows print verb; for text
  files without a print verb, opening them in the editor is offered
  instead. PDFs without a registered print verb offer opening in the
  default app, and images open in the default app for printing there
  (the shell print verb makes the Windows Photos print flow fail with an
  internal-error popup).
- Right-click (or the Menu key in an empty folder) on a free field opens
  the folder context menu: Paste (enabled when the clipboard holds files),
  New folder, New file (name prompt; the untouched default name is
  auto-numbered on collisions - `new_file1.txt`, `new_file2.txt`, ... - so
  nothing is ever overwritten),
  hidden-files toggle, Refresh, and Properties of the current
  folder last. **Ctrl+C** copies the selected entries to the Windows file
  clipboard, and **Ctrl+V**, **Ctrl+Insert** or **Shift+Insert** pastes the clipboard file list into the active
  local folder â€” copying it, or moving it (deleting the sources) when it was cut.
  Name collisions never ask to overwrite: a duplicate gets the next free
  numbered name automatically (`Murat - 1`, `Murat - 2`, â€¦; files keep their
  extension, e.g. `Datei - 1.txt`) â€” also when pasting back into the same
  folder, for single items and selections alike.

### Preview (F3)

- Automatic preview is **off** at startup; navigating through files shows
  nothing in the opposite panel until F3 is pressed.
- F3 on a file opens its preview in the opposite panel and enables automatic
  preview. Pressing F3 again on a previewed file closes the preview and turns
  automatic preview off; the next F3 turns it back on and opens the preview.
- Text preview with encoding detection (UTF-8, UTF-8 BOM, UTF-16, Windows-1252),
  2 MB limit, read-only; `.bat`/`.cmd` are treated as text.
- Image preview (PNG, JPEG, GIF, BMP, WebP) using the Tauri asset protocol.
  Small images keep their natural size, large images are fitted. Zoom in/out
  with `+`/`-` (also numpad and `=`), the mouse wheel (centered on the
  pointer) or a two-finger pinch; drag with the left mouse button (or one
  finger) scrolls a zoomed image. A double-click zooms in (anchored at the
  click) and another one resets to fit; `0` also resets. The current zoom
  factor (10 % - 800 %) is shown in the preview head.
- PDF preview with page navigation and zoom, rendered by the bundled PDF.js.
- Audio and video playback in the panel with play/pause (Alt+W). Formats the
  WebView2 cannot decode fall back to the system player.
- Remote files are downloaded to a temporary file and cached per remote path.
- Archive entries are not previewed directly; copy them out first.
- Keyboard in the preview: while a preview is open, Tab cycles through the
  preview controls (show-list button, PDF previous/next page, media
  controls) and the preview area, then back to the source file list
  (Shift+Tab reverses) instead of switching panes. Arrow/Page/Home/End keys
  scroll the content or turn PDF pages; F3 (or Escape) inside the preview
  closes it and returns focus to the file list.

### Editor (F4)

- Opens text-like files in a plain editor. On Windows, Notepad is preferred.
- `.bat`, `.cmd`, `.exe`, `.com`, and `.lnk` are **never** executed by F4.
- The edited file is watched: as soon as the editor saves - or the window
  regains focus after editing in an external program - the pane listing
  (size, modified date) and an open preview of that file update
  automatically. Returning to the window also re-reads the active folder
  when its content changed. No manual refresh needed; the selection stays.
- Remote files are downloaded to a temporary file, watched for changes, and
  uploaded back automatically.

### Archives

- Browse ZIP, TAR, TAR.GZ, TAR.BZ2, GZ, and 7z archives in place (read-only).
- Other formats (RAR, ISO, CAB, â€¦) can be browsed and extracted through an
  installed 7-Zip or WinRAR command-line tool.
- Safe extraction with Zip-Slip, absolute-path, drive-path and `..` checks.
- Extract selected entries, extract a whole ZIP from a local panel, or create a
  ZIP archive from the selection (local files only). Existing files are not
  overwritten silently. The ZIP save dialog suggests a name derived from the
  selection: a folder keeps its name (`Murat` â†’ `Murat.zip`), a file drops its
  extension (`Murat.txt` â†’ `Murat.zip`), and several entries (whole folder
  content) use the containing folder's name. Extraction dialogs start in the
  opposite panel's directory.
- Nested archives can be opened through a temporary extraction.

### FTP / FTPS / SFTP

- Browse FTP, explicit FTPS, or SFTP in either panel. Only **one** remote
  connection exists at a time; connecting again reuses the selected panel and
  resets the previous one.
- The **FTP** button in the top bar opens the full connection dialog.
  Ctrl+F opens a slim saved-profile picker instead (choose a profile,
  Enter/click connects; Escape cancels â€” nothing connects automatically).
  Connections always open in the currently active pane (left or right)
  without forcing a previously saved side. After connecting, the status
  bar shows `Connected to FTP: <host>` and a `Ctrl+D disconnects` hint;
  Ctrl+D disconnects an active connection and is not blocked otherwise.
- Password authentication; SFTP always verifies the host key against the
  user's OpenSSH `~/.ssh/known_hosts` file.
- FTPS verifies the server certificate.
- FTP and FTPS use EPSV (extended passive mode) over IPv6 and classic PASV
  over IPv4, so servers that reject PASV on IPv6 connections work.
- Directory listings support both MLSD and LIST; parsing failures are reported
  instead of showing an empty panel, and an inaccessible `/` falls back to the
  login directory (`PWD` / `realpath(".")`).
- Upload and download files and directories with byte progress and a
  cancel/close action, plus remote mkdir, rename, and recursive delete.
- Remote delete is permanent and asks for confirmation.
- Remote-to-remote transfer is intentionally not supported.

If a remote directory cannot be listed, MkCommander shows the server response
(for example a permission error or an unsupported listing format) instead of an
empty pane. FTP servers that do not implement EPSV cannot use IPv6 data
connections; use IPv4 in that case.

### Search, rename, compare

- Find files by wildcard name (`*`, `?`, `*.*` = `*`), optionally searching
  file contents (UTF-8), including directories, with progress and a Stop
  button. Double-click a result to jump to it.
- Multi-rename with `[N]`, `[E]`, `[C]`, `[C:n]`, search/replace, live preview,
  collision validation, and a two-phase apply.
- Compare files by content (recursive, byte-wise) and inspect a line-based
  side-by-side diff up to 5 MB. Inserted, removed, or changed lines are
  highlighted individually; following identical lines stay aligned and equal.
- Compare and synchronize local directories, or a local directory with a
  remote directory, with per-row direction and summary. Double-click a file
  present on both sides to inspect its line differences.

### mise â€” Global Tool Manager

- **Tools â†’ Mise packagesâ€¦** opens a modal dialog.
- Live package search while typing (via `mise search` in the Rust backend);
  results show tool name, description, and URL.
- Selecting a package and pressing Enter runs `mise use -g <package>`; the CLI
  output streams into the dialog's console area.
- One-click actions for `mise upgrade`, `mise install`, `mise outdated`,
  `mise ls -g`, `mise doctor`, `mise self-update`, `mise prune`, and
  `mise cache clear` â€” no typing required. Running commands can be cancelled.
- The **_** button at the top right minimizes the dialog: mise commands keep
  running in the background, the main window stays usable, and the floating
  â€œShow miseâ€ chip (pulsing when a job finishes) brings the dialog back.
- **Path install** adds `%LOCALAPPDATA%\mise\shims` to the persistent user
  PATH and activates mise for PowerShell.
- If mise is not installed, MkCommander tries to install it automatically
  via the official PowerShell installer (`irm https://mise.run/powershell |
  iex`, winget as fallback) and refreshes the PATH afterwards. If that
  fails, it shows a direct link to <https://mise.jdx.dev>.

### Integrated terminal

- **Tools â†’ Terminal** (or **Alt+T**) toggles the terminal view of the
  currently active pane (left or right, following the active panel focus).
  Each pane owns
  an independent terminal: opening the terminal in the other pane starts
  a second one there without touching the first, and both can be visible
  and running at the same time. Switching panes with Tab passes keyboard
  focus to the target pane's open terminal. Toggling again (or Escape) only hides
  that pane's view â€” a running command and its session keep going in the
  background and reappear live when toggled back on. The terminal's own
  Close button terminates that pane's session.
- The terminal is a real interactive PowerShell session (PTY) in the
  active pane's current directory: type directly in the terminal view â€”
  echo, prompt, Ctrl+C, arrow-key editing/history, Tab completion and
  interactive programs work like in a console; `cls`/`clear` empties the
  view including scrollback.
- Each pane has a compact Git bar at its bottom: action dropdown â†’
  text field with the full editable command â†’ â–¶ run button. The dropdown
  lists 28 actions in workflow order (from â€œClone repository locallyâ€
  through â€œDiscard all unstaged changesâ€); selecting one
  prefills the text field with its template (`git clone Link`,
  `git commit -m "Nachricht"`, â€¦) without overwriting manual edits.
  Clicking â–¶ warns first if a placeholder (`Link`, `Branchname`,
  `Nachricht`) is still unchanged, otherwise runs the tokenized command
  in the pane's directory. After **every** run an output dialog shows
  the full stdout/stderr with a success/error hint (copyable,
  scrollable; silent commands report â€œCommand executed successfully
  (exit code 0)â€). Progress appears in the status bar and the pane
  refreshes when finished. The backend re-validates every argv against
  a strict allowlist.

### Miscellaneous

- Success sound after completed operations (bundled MP3 with WebAudio and
  system-beep fallbacks).
- UI languages: English (`en.json`, default) and German (`de.json`) ship in
  `locales/` (also embedded under `src/locales/`, bundled as installer
  resources, packed into the MSIX package, and embedded into the binary as
  a fallback so packaged Store builds always show real texts); switch via
  the language selector in the status bar â€” the choice is saved in the
  settings.
  Additional languages: copy any `*.json` file from `locales/`, translate
  its values, and drop it as e.g. `fr.json` next to the executable (or into
  the project `locales/` folder when running from source) â€” it appears in
  the selector automatically. Missing keys or invalid files fall back to
  English.
- Status bar for all actions and modal error dialogs.
- All internal dialogs can be moved by dragging their title bar; their position
  is clamped to the visible window area.
- Window geometry, position, and maximized state are persisted and clamped to
  visible monitors (minimum 640Ã—420).
- Optional intro video (`intro.mp4` next to the executable or in the working
  directory).
- Dark frame, grey panels, dark toolbars, yellow buttons, green active preview
  button.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Tab | Switch active panel |
| F2 | Rename |
| F3 | Preview / close preview |
| F4 | Edit text file |
| Alt+F4 | Quit MkCommander (confirmation dialog) |
| F5 | Copy to other panel |
| F6 | Move to other panel |
| F7 | New folder |
| F8 / Delete | Delete |
| Enter | Open / enter folder |
| Letter/digit (list focused) | Quick search: jump to the first entry starting with the typed text (Backspace edits, Esc closes, Enter opens) |
| Backspace | Parent folder |
| Space | Mark and move down |
| Ctrl+A | Select all |
| Ctrl+M | Mark all visible |
| Ctrl+R | Refresh active panel |
| Alt+F7 | Find files |
| Ctrl+F | Connect to a saved profile (picker dialog) |
| Ctrl+D | Disconnect remote connection (when connected) |
| Alt+W | Play/pause preview media |
| Alt+T | Open/toggle terminal (active pane) |
| â† / â†’ | Previous / next panel (when list focused) |
| Alt+F10 | Open menu bar (then arrow keys + Enter, or underlined letters) |
| Alt+<underlined letter> | In dialogs: trigger the marked button (e.g. Alt+C = Connect); inside menus the underlined letters work the same way |
| Alt+<underlined initial> | Open the menu whose title initial is underlined (localized per language; items likewise navigate by their underlined letter) |

All commands are also available in the top menu bar (File, Edit, View,
Connections, Tools, Help). Help â†’ Keyboard shortcutsâ€¦ lists every shortcut,
Help â†’ Aboutâ€¦ summarizes the program, and Help â†’ Developerâ€¦ shows the
developer's contact details (mail and website links open externally); the
underlined letter in each menu title and item is its mnemonic.

## Download and install

Release builds produce:

- `MkCommander.exe` â€“ standalone executable (WebView2 runtime required, which
  is present on current Windows 10/11 systems).
- `MkCommander_3.7.18_x64-setup.exe` â€“ NSIS installer.
- `MkCommander_3.7.18_x64_en-US.msi` â€“ MSI installer.
- `MkCommander_3.7.18.0_x64.msix` / `.msixupload` â€“ MSIX package (Microsoft
  Store format; identity `ConanCobra.MkCommander`, publisher
  `CN=A4CCD9A1-BC58-4C2D-960C-DD76DDB8D1C9`), created from the release EXE
  via `scripts/build-msix.ps1` (not part of `npm run build`).

Current version: **3.7.18** (SemVer in Cargo/npm/Tauri, shown in the window
title bar as `MkCommander v3.7.18`).
Versioning rule: versions are only bumped on explicit instruction â€” then
the patch version increments by 1 (3.7.18 â†’ 3.7.18 â†’ â€¦); see `CHANGELOG.md`.

Build outputs live under `src-tauri/target/release/` and
`src-tauri/target/release/bundle/`.

## Build from source

Prerequisites:

- Rust (stable, MSVC toolchain) and the Visual Studio C++ Build Tools with the
  Windows SDK.
- Node.js 20+ and npm.
- WebView2 runtime (preinstalled on Windows 11 and current Windows 10).

```powershell
npm install
npm run vendor          # optional: dev and build run it automatically
cargo test --manifest-path src-tauri\Cargo.toml
npm run build           # cargo + Tauri release build, NSIS and MSI
```

`src/vendor/` is generated from `pdfjs-dist` and is not tracked by Git. The
`predev` and `prebuild` npm scripts refresh it automatically; run
`npm run vendor` manually only after changing the PDF.js version.

During development, `npm run dev` starts the app with hot reload. The frontend
is plain HTML/CSS/JS; no bundler is involved.

## Configuration and security

Settings are stored as JSON in `%APPDATA%\MkCommander\settings.json`:

- Directories, last folder per drive, sort column and direction, and whether
  hidden files are shown (`show_hidden`).
- Window position, size, and maximized state.
- Connection profiles and the last connection.

Passwords are encrypted with the Windows Data Protection API (DPAPI, per user)
before they are written. They are never stored in plain text unless DPAPI is
unavailable (then they are explicitly marked `plain:`). This is a deliberate
improvement over the reference Java application, which stored passwords
unencrypted in Java Preferences.

The app does not collect telemetry and does not access the network except for
the remote connections you start.

## Documentation

- [Technical documentation](docs/TECHNICAL.md)
- [Deviations from the original CsCommander](docs/DEVIATIONS.md)
- [Rewrite analysis and plan](docs/REWRITE-PLAN.md)
- [Contributing](CONTRIBUTING.md)
- [Third-party notices](THIRD-PARTY-NOTICES.md)
- [Privacy policy](privacy-policy.html)

## Known limitations

- No remote-to-remote transfer, transfer queue, or resume.
- Only one remote connection at a time.
- SFTP supports password authentication only.
- Text search assumes UTF-8; detailed text comparison is limited to 5 MB.
- Video formats depend on WebView2 codecs; unsupported formats open in the
  system player.
- RAR/ISO/CAB and similar formats need an installed 7-Zip or WinRAR for
  browsing/extraction.
- Remote preview caches are not evicted during the session.
