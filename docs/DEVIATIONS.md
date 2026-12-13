# Deviations from the original CsCommander

MkCommander is a full rewrite of CsCommander (JavaFX 27 / Java 27) as a
Rust + Tauri 2 application. This document lists every deliberate functional
difference, why it exists, and whether a feature was lost. Features that were
only present in dead legacy classes are called out separately.

## 1. Platform and runtime

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| Runtime | Java 27 + JavaFX, packaged with jpackage or a fat JAR | Native Rust executable, system WebView2, no JVM | Requirement: no Java dependency, lower memory use |
| Platforms | Windows and Linux | Windows 10/11 x64 | Target specified by the rewrite request |
| UI toolkit | JavaFX controls | HTML/CSS/vanilla JS | Small footprint, no Electron/bundler |
| Update mechanism | Manual downloads | Manual downloads (no auto-updater) | No signing infrastructure; not requested |

Nothing is lost on the supported platform.

## 2. Preview

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| PDF | Apache PDFBox, rendered in JavaFX | PDF.js in WebView2, page-by-page with zoom | Removes a native PDF dependency, keeps page navigation |
| Videos | JavaFX Media for MP4; optional libVLC for AVI/WMV/ASF | HTML5 `<video>` for codecs WebView2 supports; otherwise open in the system player | Avoids bundling libVLC (size/licensing); playback of unsupported formats remains possible externally |
| Images | JavaFX Image | `<img>` via Tauri asset protocol | Equivalent fit/native-size behaviour |
| File icons | Extracted Explorer icons per type | Category icons drawn as inline SVG | WebView2 cannot embed HICONs without a native icon bridge; categories keep the list readable |
| Text encoding | Charset detection incl. BOM/UTF-16/Windows-1252 | Same set implemented natively | Feature parity |

Residual difference: exotic codecs that neither WebView2 nor the system player
supports cannot be previewed. The original only supported them when libVLC was
installed, so the supported set is comparable.

## 3. Archives

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| Native formats | Arcana (ZIP, RAR, ISO, TAR, 7z, …) | Native ZIP, TAR, TAR.GZ, TAR.BZ2, GZ, 7z | Maintained crates with clear licensing; no abandoned archive library |
| Other formats | Arcana | Installed 7-Zip or WinRAR CLI fallback | Most systems that open RAR/ISO/CAB already have one of these tools |
| Archive browsing | Read-only index | Read-only index; nested archives open via a temp extraction | Same behaviour |
| Extraction | Whole-archive temp extraction in some flows | Entry-based extraction with collision prompts; whole-ZIP extraction from a local panel | Avoids unnecessary full extraction; security checks preserved |

Residual difference: browsing RAR/ISO/CAB/etc. requires an installed 7-Zip or
WinRAR. Without one, MkCommander reports a clear error. ZIP/TAR/GZ/7z always
work.

## 4. FTP / FTPS / SFTP

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| FTP/FTPS | Apache Commons Net | `suppaftp` + `native-tls` (schannel) | Pure Rust stack |
| SFTP | sshj | `ssh2` (libssh2, Windows CNG crypto) | Stable C library binding with no OpenSSL/Perl build chain |
| Host-key check | `known_hosts` required | `known_hosts` required (`CheckResult::Match`) | Security parity |
| Authentication | Password | Password | Key/agent auth was not in the original UI |
| Concurrent connections | One | One | Behaviour preserved |
| IPv6 data channel | PASV only; IPv6 servers reject it with `425` | EPSV on IPv6, PASV on IPv4 | RFC 2428; keeps IPv4 server compatibility |
| Directory listing | LIST via Commons Net `listFiles()` | MLSD preferred, LIST fallback, explicit errors | Structured metadata; no silent empty panels |
| Remote-to-remote | Not supported | Not supported | Carried over limitation |
| Resume / queue | Not supported | Not supported | Carried over limitation |

No feature is lost; the only difference is the underlying library.

## 5. Local file operations

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| Copy/move execution | On the JavaFX thread (UI blocked) | Rust backend with progress events | Fixes the largest piece of technical debt |
| Delete | Recycle Bin | Recycle Bin (`trash` crate) | Same user-visible behaviour |
| Symlinks | Copied as links, not traversed | Same | Preserved |
| Source == target / recursive copy | Rejected | Rejected | Preserved |
| Sorting | Global column/direction | Global column/direction, persisted | Preserved |

## 6. Settings and secrets

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| Storage | `java.util.prefs.Preferences` | JSON at `%APPDATA%\MkCommander\settings.json` | No JVM; readable and backup-friendly |
| Passwords | Plain text in Preferences | Windows DPAPI encrypted (`dpapi:` prefix) | Security improvement |
| DPAPI unavailable | n/a | Explicit `plain:` prefix fallback | Never hides the weaker mode |
| Portable settings | Not carried across machines | Not carried across machines | Preserved |

This is the only intentional security strengthening. Users who copy the JSON
to another Windows account must re-enter passwords.

## 7. UI and interaction

| Area | Original | MkCommander | Reason |
| --- | --- | --- | --- |
| Layout | JavaFX `SplitPane`, classic dual pane | CSS grid/flex dual pane | Preserved look and behaviour |
| Theme | Dark frame, grey panels, yellow buttons, green F3 | Same palette and accents | Preserved |
| Column header | `Ext` | `Ext` | Required |
| Dialogs | JavaFX dialogs | DOM `<dialog>` modals + native Windows pickers; one `<dialog>` per open modal, draggable by the title bar | Native pickers for files/folders; nested confirmations stack instead of replacing the parent |
| Intro video | Property, working dir, next to app, resource | `intro.mp4` next to the executable or in the working directory | Resource lookup is JVM-specific |
| Hidden files | Visible by default, toggle in context menu | Visible by default, toggle in toolbar and context menu | Same default, more discoverable |
| Sound | Bundled MP3 + fallbacks | Same approach via HTML5 Audio/WebAudio + system beep | Parity |

Residual difference: drag-and-drop between panes was **not** part of the
original Java application and is not implemented here either.

## 8. Intentionally not ported

| Class | Reason |
| --- | --- |
| `RemoteBrowserWindow` | Legacy separate FTP window with no callers; the dual-pane remote view covers the feature |
| `WindowsWindowFrame` | Dormant native window-frame repair for JavaFX; Tauri handles window decorations |

No user-facing command, shortcut, or workflow depended on these classes.

## 9. Carried-over limitations

These limitations exist in both applications and are documented rather than
hidden:

- One remote connection at a time.
- No remote-to-remote transfer.
- No transfer queue, resume, or background scheduling.
- FTP over IPv6 requires EPSV support in the server (RFC 2428).
- SFTP password authentication only.
- Text search assumes UTF-8.
- Detailed text comparison limited to 5 MB per file.
- Remote preview cache is not evicted during a session.
- No automated UI tests.

## 10. Summary

Every feature listed in the analysis of the Java original is present in
MkCommander, with the following justified substitutions:

- PDFBox → PDF.js
- JavaFX Media/libVLC → HTML5 media + system player fallback
- Arcana → native ZIP/TAR/GZ/7z + 7-Zip/WinRAR CLI fallback
- Explorer icon extraction → category icons
- Java Preferences → JSON + DPAPI

The two dead classes `RemoteBrowserWindow` and `WindowsWindowFrame` were not
ported.
