# Changelog

## Versioning rule

Plain SemVer `X.Y.Z` (currently 3.7.19): versions are only bumped and
released on explicit instruction — then the **patch** component increments
by 1 (3.7.0 → 3.7.1 → ... → 3.7.18); stored and displayed forms are identical.
(Earlier entries 3.00–3.07 used a two-digit display scheme.) On each bump update
`src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `package.json`
(+ lockfile root entries), the About text in `src/js/menubar.js`, installer
file names in the docs, and add an entry below.

## 3.7.19

- **FTP overwrite skip fixed:** "Skip all" in the overwrite dialog now
  also skips the currently selected conflict (not only the remaining ones),
  so identical FTP->local copies are not re-downloaded.
- **FTP cancel no longer destroys local files:** downloads go to a temporary
  file/folder and are moved into place only on success; cancelling leaves the
  existing local file/folder intact.
- **FTP cancel no longer desyncs/crashes the session:** cancelling a
  mid-transfer FTP operation drops the desynced connection instead of
  reusing it, preventing freezes/crashes on the next remote action
  (reconnect required after cancel).

## 3.7.18

- **FTP copy progress (local target):** downloading/uploading over FTP now
  shows transfer info like local copies - total size (computed up front,
  including directories), total progress bar/bytes and a per-file progress
  bar/bytes with the current file name.
- **FTP transfer cancel fixed:** Cancel/Escape on an FTP transfer now
  actually cancels the backend operation (the remote session mutex is
  released) instead of only closing the dialog while the transfer kept
  running in the background and blocking/freezing the app. Remote
  transfer dialogs show Cancel (no unsafe backgrounding).
- **Overwrite dialog layout:** the overwrite-confirm dialog is wider and
  its buttons wrap, so long localized labels (e.g. German
  "Alle überschreiben") are no longer cut off.

## 3.7.17

- **Alt+F4** now works reliably: it opens a confirmation dialog with a red
  Quit button and actually closes the app (the window close permission was
  missing), with a visible localized error instead of a silent no-op.
  Plain F4 still edits the active file.
- Synchronize dialog: ArrowRight inside the table jumps straight to the
  Synchronize button, and the focused row control keeps its focus (and
  stays scrolled into view) when the table is rebuilt after a direction
  change - no more losing focus/Tab until the dialog is reopened.

## 3.7.16

- Dialog polish: the delete confirmation starts with focus on the
  Delete button; rename preselects only the file name (extension kept)
  and its confirm button is red; copy/move (F5/F6) confirmations focus
  the green Copy/Move button; the Ctrl+F profile picker and the Connect
  dialog focus the green Connect button; Find files has a green Search
  button; Synchronize directories and Multi-rename use red action
  buttons. Tab focus inside dialogs shows a light yellow frame.
- Shift+Insert pastes the clipboard file list like Ctrl+V / Ctrl+Insert.
- Pack ZIP suggests a name derived from the selection (folder name, file
  stem, or the containing folder for whole contents); extraction dialogs
  start in the opposite panel's directory.

## 3.7.15

- The edited file's state updates immediately after saving: the local edit
  watcher refreshes the listing and an open preview as soon as the editor
  saves, and returning to the window re-checks edited files and re-reads
  the active folder when it changed - no more stale size/date until a
  manual refresh (selection is preserved).
- Free-field **New file**: when the default name is confirmed unchanged and
  already exists, the new file is created with an appended number before
  the extension (`new_file1.txt`, `new_file2.txt`, ...) instead of failing;
  custom names keep the strict existence check.
- Pane header redesign: the path field moved to its own row under the
  toolbar, every drive shows a type icon (hard disk, removable/USB,
  network, CD/DVD, RAM disk) in the selector and dropdown, a drive letter
  bar right of the dropdown lists all present drives (click to switch,
  current highlighted), and the path row shows the selected drive's
  free/used space with a usage bar. The drive list refreshes dynamically
  when drives are connected/removed and after file operations.

## 3.7.14

- **Alt+T** opens/toggles the active pane's terminal, mirroring the
  existing Alt+W media shortcut. It takes precedence over the Tools menu
  mnemonic (which shared the T key).
- F3 image viewer: a double-click now toggles between zoom-in (anchored at
  the click position) and fit-to-window, and holding the left mouse button
  pans an enlarged image; mouse-wheel and `+`/`-` zoom are unchanged.
- Properties on files/folders (right-click or Menu key): the Windows
  properties sheet is opened via `ShellExecuteEx` with
  `SEE_MASK_INVOKEIDLIST` and the foreground window as parent, with
  `SHObjectProperties` as direct fallback. Paths are normalized to clean
  absolute Windows paths and checked first; failures log and show the
  exact Win32 error codes under a localized title
  (`properties.openFailed`) instead of the hardcoded English message.

## 3.7.13

- Independent terminals per pane half: left and right each own their PTY
  session, xterm view and state (backend sessions stored by id in a
  `HashMap`), so opening, using or closing one terminal never stops,
  restarts or blocks the other. Tab inside a terminal switches the focused
  half - to the other terminal or its file list - instead of sending a tab
  to the shell, and the target pane's open terminal receives focus on every
  pane switch.
- Left-click on a file/folder icon marks or unmarks the entry exactly like
  Space; the row is updated in place, so double-click still opens it.
- F3 image viewer zoom: `+`/`=` and numpad `+` zoom in, `-`/numpad `-` zoom
  out, the mouse wheel zooms around the pointer, two-finger pinch zooms and
  one-finger drag pans on touch screens, `0` or double-click resets to fit.
  The factor is limited to 10 % - 800 % and shown in the preview head.

## 3.7.12

- Mise installation now prefers the official PowerShell installer
  (`irm https://mise.run/powershell | iex`, winget only as fallback),
  refreshes the PATH afterwards and also locates installer-placed
  binaries under `%LOCALAPPDATA%\mise\bin`.
- Free-field context menu gained **New file**: a name prompt with a
  localized default, validation and existence checks, creates the empty
  file in the current folder and focuses it.
- Git bar: when `git` is missing, a localized dialog offers installing
  it via winget (`Git.Git`); the original command is then retried once.
  `git_program` also probes the standard Git install locations.
- The mise dialog can be minimized with its title-bar `_` button:
  minimizing is a real close with preserved state (running job, packages,
  console output), so the main window stays fully operable; a floating
  chip (pulsing on completion) or reopening restores the window with its
  full history. New **Path install** button adds the mise shims to the
  persistent user PATH and activates mise for PowerShell.
- Tools → Terminal now only hides/shows the terminal view: running
  commands and the PTY session continue in the background (the head
  Close button still terminates the session), and there is no yellow
  focus frame around the terminal area anymore.

## 3.7.11

- Entry context menu rebuilt in fixed groups (open/edit/print/favorites/
  lister, open-with/copy-path/show-in-explorer, clipboard cut/copy/pack/
  extract, shortcut/delete/rename/copy/move, pane actions), with
  Properties always as the very last entry. Entries that cannot work for
  the entry or pane mode are hidden. Every entry carries a unique
  localized mnemonic (enforced for all context-menu labels by
  check-locales); the menu opens by right-click or Menu key/Shift+F10
  with immediate keyboard focus.
- Shell actions: printing via the Windows print verb after an in-app
  preview/confirmation dialog (text files fall back to the editor when no
  print verb is registered, PDFs get a default-app offer, images open in
  the default app instead of triggering the Photos internal-error popup);
  Cut/Copy put a real CF_HDROP file list on the Windows clipboard,
  Copy path copies the full path(s) as text, Create shortcut writes a
  `.lnk` next to the target, and local Properties opens the Windows
  properties dialog (remote/archive keep the built-in dialog).
- Favorites: context-menu entry plus Tools → Favorites dialog and
  Ctrl+Shift+F; while favorites exist they also appear as direct-jump
  entries at the end of the File menu. Adding shows a status confirmation
  including the total number saved.
- Pasting (Ctrl+V, Ctrl+Insert, free-field menu): reads the clipboard
  file list and copies it into the active local folder - or moves it,
  deleting the sources, when cut. Name collisions never prompt: the
  destination gets the next free numbered name (`Murat - 1`,
  `Datei - 2.txt`), also when pasting back into the same folder.
- Free-field context menu: right-clicking an empty list area (or the
  Menu key in an empty folder) opens the folder menu - Paste (enabled
  when the clipboard holds files), New folder, pane actions, and the
  current folder's Properties last, with its own mnemonics.
- Ctrl+C now copies the selected entries to the file clipboard.

## 3.7.10

- Drive selector: replaced the native select with a custom dropdown -
  closed it shows only the short root (`C:\`), the open list shows the
  full label (`C:\ (System)`); the display now stays in sync on every
  navigation, not only on drive changes. Fully keyboard operable
  (arrows/Enter/Escape, click-outside closes). Drive labels in the open
  list use the `C:\ (System)` format.
- Destructive confirmations: the confirm button of delete/remove dialogs
  is highlighted red (local Recycle-Bin delete included, now also
  localized via `common.delete`); Cancel stays neutral.
- File/folder context menu mnemonics: every entry carries a unique
  underlined letter (localized in en/de, enforced by check-locales) and
  opens/activates by letter key; arrows/Enter/Escape unchanged.
- F3 preview keyboard control: while a preview is open, Tab cycles
  source list -> preview controls (show-list, PDF prev/next, media,
  open-with-default) -> preview area -> back to the source list
  (Shift+Tab reverses) instead of switching panes. Arrow/Page/Home/End
  keys scroll text/other content and turn PDF pages; F3 (or Escape)
  inside the preview closes it and restores focus to the source list.
- Store/MSIX locale fix: en/de are now also embedded into the binary
  (backend `locale_read` fallback) and the CSP allows the frontend asset
  fetch (`connect-src 'self'`), so the packaged Store build no longer
  shows raw JSON keys when the external `locales/` folder is not found.
  `locales/*.json` is bundled as a Tauri resource (new
  `src-tauri/locales/` mirror kept in sync by the locale tooling) and
  copied into the MSIX package next to the EXE.

## 3.7.9

- JSON-based localization: all UI texts (menus, buttons, dialogs,
  pop-ups, status messages and the 28 Git actions) moved into
  `src/locales/en.json` (base/default) and `de.json` (full German
  template), mirrored to the project-root `locales/` folder. Missing
  keys or invalid files fall back to English. Language selector in the
  status bar (bottom right) plus Help → Language submenu; the choice
  persists in the settings. Additional languages can be dropped in as
  JSON files and are discovered automatically.
- Menu mnemonics are localized too: keyboard letters derive from the
  underlined letter of the translated label, kept unique per menu,
  including umlauts. The Language submenu is fully keyboard driven
  (arrow keys move inside it, Right opens it from the Language entry,
  mnemonic letters activate entries, edit actions are own focusable
  rows); English stays the protected base (not editable, never
  overridden by external files), other languages can be edited in the
  default editor and reloaded in place.
- Sync tooling: `scripts/sync-locales.mjs` and
  `scripts/check-locales.mjs` plus a mandatory sync rule in AGENTS.md -
  every new UI string must land in all language files.

## 3.7.8

- Git action dropdown labels switched from German to English (all 28
  actions); templates, placeholders, order and behavior unchanged.
- Fixed dropdown reselection after a run: state resets cleanly after
  every execution (dropdown back to its placeholder, force-refill), so
  selecting an action — including the same one again — reliably refills
  the text field instead of staying frozen on a manual-edit state.
- Unchanged template placeholders (`Link`, `Branchname`, `"Nachricht"`)
  are highlighted in red via a transparent-input overlay with identical
  font/padding/line-height metrics; replaced text returns to normal
  color automatically.

## 3.7.7

- Git bar rebuilt as a fixed 16-command workflow bar (clone, init,
  remote add, status, add, commit, push, pull, fetch, branch, checkout,
  merge, log, diff, stash, reset) with exactly three controls plus a
  ▶ run button: command dropdown, middle text field, flags dropdown.
  Data-driven per command/flag (allowedFlags, textMode argument_before_
  flag/argument_after_flag/no_argument, textRequired, placeholder,
  quoteText, validate) with strict pre-run validation and a live preview
  of the composed command including quoting. Enter in the text field no
  longer executes; only the ▶ button does.
- Flag lists cleaned to the fixed specification: clone/init/remote add
  offer no options, branch has no `-b`, checkout only `-b`, plus
  `branch -v`, `status -b`, `commit -a`, `fetch --tags`, `log -p`,
  `diff --name-only`, `stash apply`, `reset --`. All dropdown labels are
  pure flags/keywords without placeholder text. The backend allowlist
  mirrors the same combinations.
- Info-only commands (status, log, diff, branch without -d/-D/-m,
  stash list) open a modal output dialog with the full stdout/stderr,
  copy button and close via Escape.

## 3.7.6

- Ctrl+F opens a slim saved-profile picker (arrow keys + Enter, mouse
  click/double-click, Escape cancels; nothing connects automatically).
  The full Connect dialog from the Connections menu is unchanged.
- After connecting, the status bar shows `Connected to <protocol>:
  <host>` with a `Ctrl+D disconnects` hint; Ctrl+D disconnects an active
  remote session and is not blocked when none is active.
- Removed the mark gutter column left of "Name" — the lists now have
  only Name, Ext, Size and Modified; marked names stay red.

## 3.7.5

- Integrated terminal rebuilt as a real interactive PTY session rendered
  with vendored xterm.js: direct typing, native echo/prompt redraws,
  Ctrl+C, arrow-key editing/history, Tab completion and clean `cls`
  (including scrollback); raw bytes stream base64-encoded and are decoded
  with a streaming `TextDecoder`, window resize syncs to the PTY.
  Fixed the pipe-closed failure (os error 232) by keeping the PTY master
  in the session, normalizing the working directory, and reporting a
  dead shell once with Enter-to-restart instead of per keystroke.
- Copy/move, FTP upload/download and delete (local and remote) always
  confirm first with an entry-list dialog (Total Commander style);
  existing destination files prompt per file with Overwrite /
  Overwrite all / Skip / Skip all / Cancel.
- Marks are cleared automatically after a successful copy/move/transfer
  or delete; on cancel or error they stay. Move deletes only the
  successfully transferred originals.

## 3.7.4

- Git bar: URL field disabled for link-less commands (fetch/pull/push/
  status/branch/tag), options dropdown disabled when only "(keine)" is
  selectable, new `git status`/`branch`/`tag` commands.

## 3.7.3

- Privacy policy page (`privacy-policy.html`) covering local-only processing,
  user-initiated network connections, and the absence of telemetry/ads.

## 3.7.2

- MSIX identity corrected to the Partner Center reservation
  (`ConanCobra.MkCommander`, publisher
  `CN=A4CCD9A1-BC58-4C2D-960C-DD76DDB8D1C9`); MSIX package rebuilt.

## 3.7.1

- Version numbering corrected to patch increments (3.7.0 → 3.7.1) and the
  MSIX/publisher name set to ConanCobra; packages rebuilt accordingly.

## 3.07

- Store-compatible MSIX package built from the release EXE via
  `scripts/build-msix.ps1` (`.msix` and `.msixupload`).

## 3.06

- Developer dialog links (e-mail and website) are now bright and clearly
  readable on the grey dialog background, with visible hover/focus states.

## 3.05

- Help → Developer… dialog with the developer's contact details; mail and
  website links open externally.
- mise dialog: exact Tab order Search → package list → action buttons
  (Shift+Tab backwards); arrow/page navigation works from both the search
  field and the focused list.

## 3.04

- Transfers can be moved to the background from the progress dialog
  (Background button, mnemonic B): the dialog closes, the operation keeps
  running, progress continues in the status bar, and Tools → Background
  transfer… reopens it. Local copies now show the progress dialog too.

## 3.03

- Resizable mise dialog (larger default size, minimum dimensions, drag
  grip in the bottom-right corner) and PageUp/PageDown paging in the
  package list.

## 3.02

- Window title bar shows the program name plus the current version
  (`MkCommander v3.2.0`).

## 3.01

- Fixed dialog keyboard navigation: Tab/Shift+Tab cycle reliably inside
  every window (the scrollable body is a regular tab stop in scroll-only
  dialogs such as Help → Keyboard shortcuts), and ArrowUp/Down, PageUp/
  PageDown and Home/End scroll long dialog content from the moment a
  window opens, without prior mouse interaction.

## 3.00

- Classic top menu bar (File, Edit, View, Connections, Tools, Help) with
  Alt+F10 and underlined mnemonics; former top and function button bars
  removed.
- Menu dropdowns use a single shared keyboard/mouse highlight state
  (yellow), and dialog buttons carry underlined mnemonic letters.
- Integrated terminal opens in the currently active pane (left or right).
- Three-part Git bar under each pane with dynamic, context-aware options.
- mise GUI: live package search, global install, update commands and
  automatic installation with setup fallback link.
- FTP connects into the currently active pane; hidden-files state is synced
  between button, both panes and persisted across restarts.
- Faster startup: drive labels with timeout, single metadata pass per
  entry, parallel pane loading.
