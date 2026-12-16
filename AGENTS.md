# AGENTS.md

Instructions for AI coding agents and maintainers working on MkCommander.

## 1. Read this first

- `README.md` – user-facing features, shortcuts, build steps, limitations.
- `docs/TECHNICAL.md` – architecture, module responsibilities, commands,
  security notes, technical debt.
- `docs/DEVIATIONS.md` – deliberate differences to the Java reference
  application CsCommander.
- `CONTRIBUTING.md` – contribution rules.

MkCommander is a Rust + Tauri 2 desktop application. The UI is plain
HTML/CSS/JavaScript in `src/`; all filesystem, archive, network, and
persistence work lives in `src-tauri/src/`. There is no Java and no Electron.
UI text is English; German code comments are acceptable.

The adjacent Java project `../CsCommander` is a read-only reference. Never
modify it.

## 2. Build, test, run

Run commands from the project root (the directory containing `package.json`).

| Task | Command |
| --- | --- |
| Install frontend deps | `npm install` |
| Vendor PDF.js | `npm run vendor` (also runs automatically before `dev`/`build`) |
| Rust tests | `cargo test --manifest-path src-tauri\Cargo.toml` |
| Type-check/compile | `cargo check --manifest-path src-tauri\Cargo.toml` |
| Run from source | `npm run dev` |
| Release build (EXE + MSI + NSIS) | `npm run build` |

Outputs:

- `src-tauri/target/release/mkcommander.exe` (and Tauri launcher)
- `src-tauri/target/release/bundle/nsis/MkCommander_3.7.14_x64-setup.exe`
- `src-tauri/target/release/bundle/msi/MkCommander_3.7.14_x64_en-US.msi`
- MSIX (Store) package via `scripts/build-msix.ps1` from the release EXE
  (not part of `npm run build`; identity `ConanCobra.MkCommander`,
  publisher `CN=A4CCD9A1-BC58-4C2D-960C-DD76DDB8D1C9`)

Versioning: plain SemVer `X.Y.Z` (currently **3.7.14**). **Do not bump
versions or create releases/tags on routine changes — only when the user
explicitly asks for it.** When asked, increment the **patch** component
by 1 (3.7.13 → 3.7.14 → 3.7.15 …), never the minor component for routine
changes. On each version bump
update `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` (version and
window `title`), `package.json` (and the lockfile root entries), the About
text in `js/menubar.js`, the `setTitle("MkCommander v…")` call in
`js/main.js`, the installer file names in the docs, add a
`CHANGELOG.md` entry, and run `node scripts/check-version.mjs`.

Prerequisites: Rust stable with MSVC, Visual Studio C++ Build Tools + Windows
SDK, Node.js 20+, WebView2 runtime.

During iterative work, start the app from source with `npm run dev` after each
change. Do **not** rebuild the release EXE/installers after every change; run
`npm run build` only when the user explicitly asks for a new release build.

PowerShell scripts in this project must be invoked with:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File <script>
```

## 3. Architecture map

Frontend (`src/`):

- `js/main.js` – app controller, keyboard shortcuts, transfers, dialogs,
  remote flows, context menu, sound, preview toggle semantics.
- `js/panes.js` – one pane: local/remote/archive modes, sorting, filtering,
  marks, navigation, virtual list.
- `js/preview.js` – text/image/PDF/audio/video preview.
- `js/dialogs.js` – Promise-based modal dialogs.
- `js/api.js` – `invoke()` wrapper.
- `js/util.js` – formatting, icons, wildcards, path helpers.
- `index.html` / `styles.css` – DOM skeleton and theme.
- `vendor/` – generated PDF.js files (do not edit).

Backend (`src-tauri/src/`):

- `lib.rs` – builder, window restore/persist, command registration.
- `state.rs` – settings, single remote session, cancellation flags.
- `settings.rs` – JSON settings + Windows DPAPI.
- `fs_ops.rs` – listing, drives, mkdir, rename, copy/move/delete, properties.
- `util.rs` – path safety and file primitives.
- `search.rs` – wildcard/content search with progress and cancel.
- `rename.rs` – multi-rename tokens and two-phase apply.
- `archive.rs` – archive index, safe extraction, ZIP creation.
- `preview.rs` – text decoding and text-pair diff.
- `shell.rs` – shell integration, editor, system beep.
- `sync.rs` – local scan and sync copy.
- `remote/mod.rs` – FTP/FTPS/SFTP sessions, transfers, scan/sync.
- `dialogs.rs` – native pickers, home dir, intro video, file stamp.

## 4. Invariants and project rules

### UI

- All user-visible strings must be English.
- **Localization sync rule (mandatory):** No new hardcoded UI text in
  code. Every new/changed user-visible string is a key in
  `src/locales/en.json` (the base language) AND in every other language
  file in `src/locales/` (currently `de.json`) plus the project-root
  `locales/` copies and the `src-tauri/locales/` bundle-resource mirror.
  Code accesses strings only via `t("key", params)`
  (`src/js/i18n.js`) or `data-i18n*` attributes. After touching locales,
  run `node scripts/sync-locales.mjs` (copies `src/locales/` → `locales/`
  and `src-tauri/locales/`)
  and `node scripts/check-locales.mjs` (key parity + copy sync) before
  finishing. Missing keys fall back to English at runtime, but a change
  is not done until all shipped language files carry the key.
- Keep the column header `Ext` (not `Extension`).
- Keep the classic dual-pane layout and the dark frame / yellow-button style.
- Every `openModal()` call creates its own `<dialog>`; keep nested dialogs
  stackable and draggable by their title bar.
- Drive selection: if the other pane already shows the selected drive, adopt
  its current directory instead of this pane's saved directory for that drive.

### F3 preview

- `automaticPreviewEnabled` starts as `false`; the first F3 opens the preview
  and enables automatic preview.
- F3 on a file shown in the opposite pane closes the preview and disables
  automatic preview.
- The next F3 re-enables automatic preview and opens the preview.
- Local previews are shown in the opposite pane.
- Remote previews are downloaded to a temp file and cached by remote path.
- Archive entries are not previewed directly; the user must copy them local.

### F4 editor

- F4 must never execute `.bat`, `.cmd`, `.exe`, `.com`, or `.lnk` files.
- Text files are opened in a plain editor (Notepad on Windows).
- `Enter` / double-click may execute shell files; F4 must not.
- Remote F4 downloads to a temp file and polls for changes before uploading.

### FTP / FTPS / SFTP

- Only one remote connection is supported at a time.
- Connecting in the other pane closes/resets the previous remote pane.
- Do not run network operations on the UI thread; use `spawn_blocking` and
  emit progress events.
- Do not update UI from background threads; progress is delivered via events.
- Remote deletes are permanent; keep the confirmation.
- Remote-to-remote transfers are intentionally unsupported.
- Keep SFTP host-key verification enabled (`known_hosts`).
- Keep FTPS certificate verification enabled.
- FTP must use EPSV for IPv6 control connections; PASV cannot carry an IPv6
  address and servers reject it with `425`. IPv4 keeps PASV for compatibility.
- Remote listings prefer MLSD (RFC 3659) and fall back to LIST. Report CWD,
  MLSD, and LIST failures to the UI; never silently show an empty panel for a
  non-empty listing. If `/` is not listable, retry the login directory.

### Local file operations

- Keep `util::copy_path` / `move_path` / `delete_path` behind tests.
- Reject source == target and copying a directory into itself.
- Preserve symlink semantics: copy links as links, do not traverse them when
  deleting.
- Local delete through the UI uses the Recycle Bin; remote delete is permanent.
- Sort column and direction are global (one setting shared by both panes and
  every directory), stored in settings as `sort_column`/`sort_direction`.
- When navigating to the parent folder, the cursor returns to the folder that
  was left.

### Archives

- Keep path-traversal and Zip-Slip checks.
- Reject absolute paths, drive-letter paths, and `..` segments.
- Archive browsing is read-only.
- ZIP creation supports local files only.
- Extraction refuses to overwrite unless the user confirms.

### Preferences and secrets

- Settings live in `%APPDATA%\MkCommander\settings.json`.
- Passwords are DPAPI-encrypted; do not weaken this. The explicit `plain:`
  fallback exists only for environments without DPAPI.
- Do not commit credentials, private paths, or user files.

### Tauri

- Update `src-tauri/capabilities/default.json` when adding a plugin
  permission.
- Keep the CSP strict; add only the sources a feature needs.
- Asset protocol is enabled for local previews; do not load remote web content.
- Register new commands in `lib.rs` and keep JS parameter names camelCase.

## 5. Where to make common changes

| Change | Location |
| --- | --- |
| Toolbar button / shortcut | `index.html`, `main.js` (`wireUi`, `wireKeyboard`) |
| File list columns / sorting | `panes.js` |
| Marking / selection | `panes.js` (`toggleMark`, `selectedEntries`, `selectedPaths`) |
| Local copy/move/delete | `main.js` (`copyOrMove`, `deleteSelected`), `fs_ops.rs` |
| Preview type/renderer | `preview.rs`, `js/preview.js` |
| FTP/SFTP operations | `remote/mod.rs` |
| FTP UI | `main.js` (`showConnectionDialog`, `connectRemote`) |
| Archive browse/extract/ZIP | `archive.rs`, `main.js`, `panes.js` |
| Find files | `search.rs`, `main.js` (`showFindDialog`) |
| Multi-rename | `rename.rs`, `main.js` (`showMultiRename`) |
| Sync/compare | `sync.rs`, `remote/mod.rs`, `main.js` |
| Styling | `src/styles.css` |
| Sound | `main.js` (`playSuccessSound`), `shell.rs` (`system_beep`) |
| Settings | `settings.rs`, `lib.rs` window persistence |

## 6. Coding conventions

- Rust edition 2021, 4-space indentation, `rustfmt` style.
- Use `Result<T, String>` at command boundaries with clear user-facing
  messages.
- Prefer small, testable helpers in service modules; keep `lib.rs` thin.
- Use `tauri::async_runtime`/`spawn_blocking` for blocking work.
- Frontend: ES modules, no framework, no bundler, no new npm dependencies
  unless necessary.
- Keep changes minimal and consistent with the surrounding code.

## 7. Testing and verification

Before finishing a change:

1. `cargo check --manifest-path src-tauri\Cargo.toml` succeeds.
2. `cargo test --manifest-path src-tauri\Cargo.toml` passes.
3. `npm run build` succeeds when packaging behaviour changed.
4. Manual smoke test:
   - start from source or built EXE,
   - switch panels with Tab,
   - F3 preview on/off,
   - F4 on a `.bat` (must open editor, not execute),
   - F5/F6 on a temp file,
   - F7/F8,
   - archive browse/extract if touched,
   - FTP/FTPS/SFTP connect/download/upload if touched,
   - sound on success,
   - close the app and confirm window geometry persistence.
5. No generated artifacts or secrets are staged.

## 8. Known technical debt

See `docs/TECHNICAL.md` section 9 for the full list. Highlights:

- One remote connection at a time; no queue, resume, or remote-to-remote.
- SFTP password auth only; no key/agent support.
- Text search assumes UTF-8.
- Detail text compare limited to 5 MB.
- Remote preview cache is not evicted.
- No automated UI/integration tests.
- Installer is unsigned.

## 9. Definition of done

A task is done when:

- the requested behaviour is implemented,
- the build and tests pass,
- documentation is updated if behaviour or commands changed,
- no generated artifacts or secrets are staged,
- the final response states what was changed, what was tested, and any
  remaining limitations.
