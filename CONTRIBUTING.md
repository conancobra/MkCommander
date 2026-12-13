# Contributing

Read [AGENTS.md](AGENTS.md) and [docs/TECHNICAL.md](docs/TECHNICAL.md) before
changing architecture or behaviour.

- Build with `npm run build`; test with
  `cargo test --manifest-path src-tauri\Cargo.toml`.
- Keep filesystem, archive, and network logic in the Rust service modules so it
  stays testable; the WebView holds presentation and interaction state only.
- Never commit credentials, private paths, or user files.
- Add tests for destructive operations and path edge cases.
- Keep user-visible strings in English. The column header is `Ext`.
- F4 must never execute `.bat`, `.cmd`, `.exe`, `.com`, or `.lnk` files. Text
  files are opened in a plain editor.
- Preserve archive path-traversal and Zip-Slip checks.
- Keep SFTP `known_hosts` verification and FTPS certificate verification
  enabled.
- FTP over IPv6 must use EPSV; keep PASV for IPv4 compatibility.
- Remote listings prefer MLSD and fall back to LIST. Report CWD, MLSD, and LIST
  failures to the UI; never silently return an empty panel for a non-empty
  listing.
- Keep one `<dialog>` per `openModal()` call so nested confirmations stack, and
  keep dialogs draggable by their title bar.
- Passwords stay DPAPI-encrypted; do not weaken the storage format.
- Do not load remote web content into the WebView; keep the CSP strict.
- `src/vendor/` contains generated PDF.js files; regenerate with
  `npm run vendor` instead of editing them.
- Do not copy proprietary source code or assets from other file managers.
- Update `README.md`, `docs/TECHNICAL.md`, and `FINAL_REPORT.md` when commands,
  architecture, user-visible behaviour, or security-relevant behaviour
  changes.
