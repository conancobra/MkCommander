# Third-party notices

MkCommander is built with Rust and Tauri 2 and uses the Microsoft Edge WebView2
runtime provided by Windows. The application does not bundle Electron, Java,
VLC, or 7-Zip.

## Components

- **Tauri / WRY / TAO** – MIT or Apache-2.0. <https://tauri.app>
- **WebView2** – Microsoft Edge WebView2 Runtime, distributed by Microsoft as
  part of Windows. <https://developer.microsoft.com/microsoft-edge/webview2/>
- **PDF.js (`pdfjs-dist`)** – Apache License 2.0.
  <https://github.com/mozilla/pdf.js> The minified browser build is vendored in
  `src/vendor/`.
- **Rust crates** – see `src-tauri/Cargo.toml` and `Cargo.lock` for the exact
  dependency list and versions. Each crate is distributed under its own
  license (predominantly MIT or Apache-2.0). Notable components:
  - `suppaftp` (FTP/FTPS client), `ssh2`/libssh2 (SFTP), `native-tls`/
    `schannel` (TLS)
  - `zip`, `tar`, `flate2`, `bzip2`, `sevenz-rust` (archives)
  - `trash` (Windows Recycle Bin integration)
  - `walkdir`, `serde`, `serde_json`, `tokio`, `encoding_rs`, `chrono`,
    `regex`, `filetime`, `dirs`, `base64`, `windows-sys`

## Optional external tools

Browsing or extracting RAR, ISO, CAB, and similar formats uses an installed
**7-Zip** (<https://www.7-zip.org>) or **WinRAR**
(<https://www.rarlab.com>) command-line executable. These tools are not
included with MkCommander and remain subject to their own licenses.

Video files that WebView2 cannot decode are opened with the user's default
system player; no media framework is bundled.

## Fonts and icons

The UI uses the system font stack (`Segoe UI`, `Tahoma`, `sans-serif`). File
icons are generated inline SVG category icons; no third-party icon set is
bundled.
