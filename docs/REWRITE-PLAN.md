# MkCommander – Analyse und technischer Umsetzungsplan

> **Status (13. Dezember 2026):** Dieses Dokument ist die ursprüngliche Analyse
> und der Umsetzungsplan. Der aktuelle Implementierungsstand steht in
> `README.md` und `docs/TECHNICAL.md`; bewusste Abweichungen sind in
> `docs/DEVIATIONS.md` dokumentiert.

Stand: 12. Dezember 2026  
Quellprojekt (unverändert, nur gelesen): `../CsCommander` (JavaFX 27 / Java 27)  
Zielprojekt: `MkCommander` (Rust + Tauri 2, Windows 10/11 x64)

---

## 1. Analyse des Bestands

### 1.1 Umfang

Das Java-Projekt besteht aus ca. 5.000 Zeilen Quellcode:

| Datei | Zeilen | Aufgabe |
| --- | ---: | --- |
| `CsCommanderApp.java` | 3.225 | Hauptfenster, beide Panels, Dialoge, Transfer-, Sync-, Such- und Archiv-Flows |
| `MediaPreview.java` | 517 | Text-/Bild-/PDF-/Audio-/Video-Vorschau |
| `RemoteBrowserWindow.java` | 441 | Legacy-FTP-Fenster (ungenutzt) |
| `RemoteConnectionService.java` | 300 | FTP/FTPS/SFTP |
| `ArchiveService.java` | 229 | Archivindex, Extraktion, ZIP-Erzeugung |
| `LibVlcPlayer.java` | 139 | optionale libVLC-Anbindung |
| `SoundPlayer.java` | 131 | Erfolgston mit Fallbacks |
| `MultiRenameService.java` | 113 | Batch-Umbenennung |
| `FileSearchService.java` | 97 | Namens- und Inhaltssuche |
| `WindowsWindowFrame.java` | 96 | ungenutzte native Fensterreparatur |
| `FileIcons.java` | 88 | gecachte System-Icons |
| `FileOperations.java` | 82 | lokale Kopier-/Verschiebe-/Löschoperationen |
| Tests | 78 | 5 Tests für Dateioperationen, 2 für ZIP |

### 1.2 Architektur (Ist)

- JavaFX-`Application` mit einem Fenster, `BorderPane` + `SplitPane` und zwei
  `FilePane`-Instanzen.
- Jedes `FilePane` kennt genau drei Zustände: **lokal**, **remote**
  (FTP/FTPS/SFTP) oder **Archiv** (schreibgeschützt).
- `CsCommanderApp` hält den globalen Zustand: aktives Panel, eine einzige
  Remote-Verbindung (`ftpPane`), automatische Vorschau, gewählte Funktion,
  Statuszeile, Fenstergeometrie.
- Hintergrundarbeit über JavaFX-`Task` und Daemon-Threads; UI-Updates über
  `Platform.runLater`.
- Persistenz über `java.util.prefs.Preferences` unter `com.cscommander`:
  Verzeichnisse, Laufwerksverzeichnisse, Sortierung, Fenstergeometrie,
  FTP-Profile und letzte Verbindung (Passwörter unverschlüsselt).
- Der Portable-Build ist BAT + Fat JAR; jpackage erzeugt zusätzlich
  App-Image/MSI. Der Quellordner enthält keine `intro.mp4`.

### 1.3 Funktionsinventar (muss übernommen werden)

**Dateiverwaltung**
- Zwei unabhängige lokale Panels, Paneltausch, Tab-Wechsel.
- Laufwerksauswahl inkl. Regel: Zeigt das andere Panel dasselbe Laufwerk,
  wird dessen Verzeichnis übernommen; sonst das gespeicherte
  Laufwerksverzeichnis.
- Pfadfeld (Direkteingabe), Ordnerauswahl (`…`), Elternverzeichnis (`↑`),
  Refresh (`↻`), Filterfeld.
- Tabelle mit `Name`, `Ext`, `Size`, `Modified`; Ordner blau, Markierungen rot,
  aktives Panel gelblich; `..`-Zeile; Sortierung `..` → Ordner → Dateien,
  global gespeicherte Spalte/Richtung.
- Mehrfachauswahl, Markierungen unabhängig von der Auswahl (Space, Klick auf
  die linke Icon-Fläche), getrennte Markierungsmengen für lokal/remote/Archiv.
- Kopieren/Move zwischen Panels, Überschreibbestätigung je Eintrag,
  Erfolgston, Statusmeldung.
- Neuer Ordner (F7), Löschen (F8/Delete) lokal in den Papierkorb, remote
  endgültig mit Bestätigung.
- Umbenennen einzeln, Properties-Dialog.
- Kontextmenü: Open, Open with…, Share/Show in Explorer, View in opposite
  pane, Edit (F4), Rename, Properties, Toggle hidden files.
- Versteckte Dateien standardmäßig sichtbar, umschaltbar.
- Fokus bleibt beim Verlassen eines Ordners auf diesem Ordner (lokal, remote,
  Archiv).
- Dateiausführung: Enter/Doppelklick startet `.exe/.bat/.cmd/.com/.lnk` über
  `cmd /c start`; andere Dateien über die Systemzuordnung.
- F4 öffnet Textdateien im Editor (Windows: Notepad) und führt sie **nie**
  aus; Remote-Dateien werden geladen, beobachtet und bei Änderung
  zurückgeladen.

**Vorschau (F3, automatisch standardmäßig an)**
- Vorschau im gegenüberliegenden Panel; Kopf mit „Show file list“.
- Text (2-MB-Limit, Encoding-Erkennung inkl. BOM, UTF-16, Windows-1252,
  `.bat` als Windows-1252), Bild (nicht vergrößern), PDF (seitenweise),
  Audio/Video mit Play/Pause und `Alt+W`.
- F3 auf bereits angezeigter Datei schließt Vorschau und deaktiviert
  Auto-Vorschau; nächstes F3 aktiviert sie wieder.
- Remote-Dateien werden in Temp-Dateien geladen und pro Remote-Pfad gecacht;
  Archiveinträge werden nicht direkt angezeigt.

**Archive**
- Browsen (schreibgeschützt) für viele Formate, sichere Pfadprüfung
  (Zip-Slip, absolute Pfade, Laufwerkspfade, `..`).
- Extraktion ausgewählter Einträge / des ganzen ZIP, Kollisionsprüfung.
- ZIP-Erzeugung lokaler Dateien/Ordner, Selbstaufnahme verhindern.
- Verschachtelte Archive über temporäre Extraktion öffnen.

**FTP/FTPS/SFTP**
- Eine Verbindung gleichzeitig; Verbindungsaufbau im anderen Panel setzt das
  alte Panel zurück.
- Profile speichern/löschen, letzte Verbindung per `Ctrl+F` wiederherstellen.
- Passive FTP-Verbindung, UTF-8, binär, 15 s Timeouts; FTPS mit
  Zertifikatsprüfung; SFTP mit Passwort und `known_hosts`-Prüfung.
- Upload/Download inkl. Verzeichnissen, Mkdir, Rename, rekursives Löschen,
  Fortschritt in Bytes, Geschwindigkeit, Abbruch (schließt Verbindung).
- Remote-Löschen endgültig; kein Remote-zu-Remote-Transfer.

**Suche / Multi-Rename**
- Rekursive Namenssuche mit `*`/`?`-Wildcards (`*.*` = `*`), optional
  Inhaltsuche (UTF-8, zeilenweise), optional Verzeichnisse, Stop-Button,
  Fortschritt, „Go to“/Doppelklick.
- Multi-Rename mit `[N]`, `[E]`, `[C]`, `[C:n]`, Suche/Ersetzen, Live-Vorschau,
  Validierung, zweiphasiges Umbenennen mit Rollback.

**Vergleich/Synchronisation**
- `File Sync`: byteweiser rekursiver Vergleich, Zustände Identical /
  Different content / Left only / Right only, Detailvergleich ≤ 5 MB Text mit
  rot markierten Unterschiedszeilen.
- `Directory Sync` lokal: Identical / Different (size) / Different (date) /
  Left only / Right only, Richtung global und pro Zeile, Optionen
  (Unterverzeichnisse, leere Ordner, Datum ignorieren, Inhaltsvergleich),
  kopiert nur Auswahl, löscht nichts.
- `Directory Sync` lokal↔remote: FTP only / Local only / Different (size) /
  Check (date) / Identical, Richtung, Parent-Ordner anlegen, überschreiben.
- Ergebnisdialoge mit Auswahl, Zusammenfassung, Fortschritt.

**Sonstiges**
- Erfolgston (gebündelte MP3, Fallback Downloads-Ordner, generierter
  Zweiklang, Systemton).
- Statuszeile für alle Aktionen, modale Fehlerdialoge.
- Fenstergeometrie inkl. Maximiert-Zustand, auf sichtbaren Bildschirm
  begrenzt, Mindestgröße 640×420.
- Intro-Video optional (Property, Arbeitsverzeichnis, neben der Anwendung,
  Ressource).
- Styling: dunkler Rahmen, graue Panels, dunkle Toolbars, gelbe Buttons,
  grüner aktiver F3-Button.

### 1.4 Abhängigkeiten (Ist)

JavaFX (controls/media/swing), PDFBox, Commons Net, sshj, JNA (libVLC + Win32),
Arcana (Archive), JUnit. Keine Datenbank, kein Logging-Framework.

### 1.5 Sicherheit / technische Schulden (Ist)

- Passwörter unverschlüsselt in Preferences.
- Remote-Löschen endgültig, lokaler Papierkorb.
- Zip-Slip-Schutz, Symlink-Semantik.
- Lokale Kopien/ZIP blockieren den UI-Thread.
- Nur eine Remote-Verbindung, kein Resume, keine Queue.
- Keine UI-/Integrationstests.

---

## 2. Zielarchitektur (Rust + Tauri 2)

### 2.1 Grundsätze

- **Rust-Backend besitzt alle Dateisystem-, Netzwerk-, Archiv- und
  Persistenzoperationen.** Das Webview enthält nur Präsentation und
  Interaktionszustand.
- **Keine Java-/JVM-/Electron-Abhängigkeit.** Tauri nutzt den System-WebView2.
- **Asynchrone, nicht blockierende Kommandos** für Netzwerk, Suche, Archiv und
  große Dateioperationen; UI bleibt reaktionsfähig (behebt die größte
  technische Schuld des Originals).
- **Strikte Pfadvalidierung** an jeder Grenze (Archive, Sync, Remote).
- **Ein zentraler AppState** mit zwei Pane-Modellen und optional einer
  Remote-Session, per `Mutex`/`RwLock` geschützt.
- **Konfiguration als JSON** im Tauri-App-Config-Verzeichnis; Passwörter
  zusätzlich mit Windows DPAPI (pro Benutzer) verschlüsselt. Das ist eine
  bewusste Verbesserung gegenüber dem unverschlüsselten Java-Original und wird
  dokumentiert.

### 2.2 Technologie-Mapping

| Bestand | Neu |
| --- | --- |
| JavaFX UI | HTML + CSS + Vanilla JS (kein Framework, minimale Ressourcen) |
| `java.nio.file` | `std::fs`, `walkdir`, `same-file` |
| Papierkorb (`Desktop.moveToTrash`) | `trash`-Crate (Windows Shell) |
| JavaFX Media / libVLC | HTML5 `<audio>`/`<video>` via Tauri-Asset-Protokoll; Systemplayer-Fallback |
| PDFBox | `pdfjs-dist` im Webview, seitenweise gerendert |
| Bildvorschau | Webview `<img>` über Asset-Protokoll, Fit-in-Container |
| Commons Net FTP/FTPS | `suppaftp` + `native-tls` |
| sshj SFTP | `russh` + `russh-sftp` (pure Rust, `known_hosts`-Prüfung) |
| Arcana | `zip`, `tar`, `flate2`, `sevenz-rust`; Fallback auf installiertes 7-Zip |
| JNA / WindowsFrame | nicht nötig (Tauri-Fenster); Legacy-Klassen entfallen |
| Preferences | `serde` + JSON + DPAPI |
| JavaFX Task | `tauri::async_runtime` + `tokio`, Events für Fortschritt |
| SoundPlayer | HTML5-`Audio` mit gebündelter MP3 + WebAudio-Fallback |

### 2.3 Projektstruktur

```text
MkCommander/
├─ package.json                  Tauri CLI, pdfjs-dist, Build-Skripte
├─ README.md                     Nutzerdokumentation
├─ docs/
│  ├─ REWRITE-PLAN.md            diese Analyse
│  ├─ TECHNICAL.md               Architektur der neuen App
│  └─ DEVIATIONS.md              bewusste Abweichungen
├─ src/                          Frontend (HTML/CSS/JS)
│  ├─ index.html
│  ├─ styles.css
│  ├─ main.js
│  ├─ js/
│  │  ├─ api.js                  Tauri-Command-Wrapper
│  │  ├─ panes.js                Dual-Pane-Logik
│  │  ├─ dialogs.js              DOM-Dialoge
│  │  ├─ preview.js              Text/Bild/PDF/Media
│  │  ├─ sync.js                 Vergleich/Sync-UI
│  │  └─ util.js
│  └─ assets/                    Icons, boing.mp3
├─ src-tauri/
│  ├─ Cargo.toml
│  ├─ build.rs
│  ├─ tauri.conf.json
│  ├─ capabilities/default.json
│  ├─ icons/
│  └─ src/
│     ├─ main.rs                 Einstieg
│     ├─ lib.rs                  Builder, State, Command-Registrierung
│     ├─ state.rs                AppState, PaneState, Einstellungen
│     ├─ settings.rs             JSON + DPAPI
│     ├─ fs_ops.rs               Listing, Kopieren, Verschieben, Löschen, Rename
│     ├─ search.rs               Namens-/Inhaltssuche
│     ├─ rename.rs               Multi-Rename
│     ├─ archive.rs              Index, Extract, ZIP
│     ├─ remote/
│     │  ├─ mod.rs               gemeinsame Typen + Session
│     │  ├─ ftp.rs               FTP/FTPS
│     │  └─ sftp.rs              SFTP
│     ├─ preview.rs              Textdekodierung, Metadaten
│     ├─ sync.rs                 Vergleich/Sync-Berechnung
│     ├─ shell.rs                Windows-Integration
│     └─ util.rs                 Größen, Pfade, Sicherheit
└─ tests/ (Rust-Integrationstests in src-tauri/tests)
```

### 2.4 Datenmodell

```rust
struct FileEntry {
    path: Option<PathBuf>,
    remote_path: Option<String>,
    archive_path: Option<String>,
    name: String,
    directory: bool,
    size: u64,
    modified: Option<i64>,
}

enum PaneMode { Local, Remote, Archive }

struct PaneState {
    current_dir: PathBuf,
    remote_dir: String,
    archive: Option<ArchiveSession>,
    sort_column: SortColumn,
    sort_direction: SortDirection,
    show_hidden: bool,
    marked: HashSet<String>,
}
```

Der Frontend-Zustand spiegelt die Einträge; Sortierung/Markierung wird im
Frontend gehalten und bei Bedarf persistiert, Dateioperationen werden im
Backend erneut validiert.

### 2.5 Tauri-Kommandos (Auszug)

- `list_local(path, show_hidden)`, `list_drives()`, `reveal_in_explorer`,
  `open_default`, `open_with`, `open_in_editor`, `open_shell`, `properties`.
- `copy_paths`, `move_paths`, `delete_local`, `create_folder`, `rename_path`,
  `path_exists`, `parent_of`, `set_marked` (nur Persistenz).
- `search_start`, `search_cancel`, `search_progress` (Event).
- `multirename_preview`, `multirename_apply`.
- `archive_open`, `archive_list`, `archive_extract_entries`, `archive_extract_zip`,
  `archive_create_zip`, `archive_close`.
- `remote_connect`, `remote_disconnect`, `remote_list`, `remote_chdir`,
  `remote_download`, `remote_upload`, `remote_mkdir`, `remote_delete`,
  `remote_rename`, `remote_download_dir`, `remote_upload_dir`,
  `remote_dir_size`, `remote_progress` (Event).
- `sync_scan_local`, `sync_scan_remote`, `sync_scan_compare`,
  `sync_copy_local`, `sync_transfer_remote`, `files_mismatch`, `read_text_pair`.
- `settings_load`, `settings_save`, `profile_save`, `profile_delete`,
  `last_connection_get/save`.
- `read_text_preview`, `save_preview_temp` (Remote), `preview_supported`.

### 2.6 UI-Umsetzung

- Klassisches Dual-Pane-Layout mit dunklem Rahmen, grauen Listen, dunklen
  Toolbars, gelben Buttons, grünem F3-Button.
- Panels als `<section>` mit Pfadleiste, Filter, `<table>` (virtualisiert bei
  großen Verzeichnissen über inkrementelles Rendering).
- Vorschau ersetzt die Tabelle im gegenüberliegenden Panel und bietet den
  „Show file list“-Knopf.
- Alle Dialoge als modale `<dialog>`-Elemente (Verbindung, Profile, Suche,
  Multi-Rename, Properties, Sync, Inhaltsvergleich, Bestätigungen).
- Statuszeile unten, Erfolgston bei denselben Ereignissen wie im Original.
- Tastaturbelegung 1:1 (F3–F8, Delete, Alt+F7, Ctrl+F, Alt+W, Enter,
  Backspace/↑, Tab, Space, Kontextmenü).
- Kontextmenü als DOM-Menü an der Mausposition.

---

## 3. Bewusste Abweichungen und Begründungen

| Bereich | Original | Neu | Begründung |
| --- | --- | --- | --- |
| PDF | PDFBox nativ | PDF.js im Webview | Keine native PDF-Abhängigkeit; gleiche seitenweise Funktion |
| Video | JavaFX + optional libVLC | HTML5-Video; Systemplayer-Fallback | WebView2 unterstützt MP4/WebM; AVI/WMV sind proprietär. Kein libVLC-Bundling (Lizenz/Größe). Funktion „Film ansehen“ bleibt über Systemplayer erhalten |
| RAR/ISO/CAB/… | Arcana | ZIP/TAR/GZ/7z nativ; sonst installiertes 7-Zip/WinRAR per CLI | Keine lizenzkritischen oder aufgegebenen Archive-Crates; Fallback dokumentiert |
| Datei-Icons | Explorer-Icons pro Typ | Kategorie-Icons (SVG) | Webview kann keine HICONs direkt zeichnen; kein zusätzliches natives Icon-Backend nötig |
| Passwörter | unverschlüsselt | DPAPI-verschlüsselt | Sicherheitsverbesserung |
| Lokale Kopien | blockierend | asynchron mit Fortschritt | Behebt technische Schuld, Verhalten bleibt |
| Legacy-Klassen | `RemoteBrowserWindow`, `WindowsWindowFrame` | entfallen | Im Original ungenutzt; keine Funktion geht verloren |
| Intro-Video | optional | optional über `intro.mp4` neben der EXE | gleiche Suchreihenfolge, ohne Java-Ressourcenpfad |

Alle übrigen Funktionen werden vollständig übernommen. Nicht übernommen
werden ausschließlich tote Legacy-Klassen ohne Aufrufer.

---

## 4. Umsetzungsmeilensteine

1. **M0 – Gerüst**: Cargo/Tauri-Projekt, Fenster, State, Settings, Build.
2. **M1 – Lokale Panels**: Listing, Navigation, Laufwerke, Filter, Sortierung,
   Markierungen, Tastatur, Kontextmenü, Statuszeile.
3. **M2 – Dateioperationen**: Copy/Move/Delete (Papierkorb), Mkdir, Rename,
   Properties, Shell-Integration, Erfolgston.
4. **M3 – Vorschau**: Text (Encoding), Bild, PDF, Audio/Video, F3-Logik,
   Remote-Temp-Vorschau.
5. **M4 – Suche & Multi-Rename** inkl. Fortschritt/Abbruch und Rollback.
6. **M5 – Archive**: Index/Browse, sichere Extraktion, ZIP-Erzeugung,
   verschachtelte Archive.
7. **M6 – Remote**: FTP/FTPS/SFTP, Profile, Reconnect, Transferfortschritt,
   Remote-Operationen.
8. **M7 – Vergleich/Sync**: lokal-lokal, lokal-remote, Inhaltsvergleich,
   Detaildiff.
9. **M8 – Feinschliff**: Styling, Fenstergeometrie, DPI, Fehlerdialoge,
   Portable-Hinweise.
10. **M9 – Tests & Paketierung**: Unit-/Integrationstests, Release-Build,
    NSIS/MSI, Dokumentation, portable ZIP.

Nach jedem Meilenstein: `cargo test`, `cargo clippy`, Frontend-Syntaxprüfung,
Build; Fehler sofort beheben.

---

## 5. Testplan

**Rust-Unit-/Integrationstests**
- Kopieren/Move/Löschen, identische Quelle/Ziel, Kopie in sich selbst,
  Symlink-Semantik.
- ZIP erzeugen/entpacken, Zip-Slip, absolute Pfade, Laufwerkspfade.
- TAR/GZ-Index und Extraktion.
- Multi-Rename-Tokens, Kollisionen, Rollback.
- Wildcard-Suche, Inhaltsuche, Abbruch.
- Sortierung, Größenformatierung, Encoding-Erkennung.
- Sync-Zustände und Pfadvalidierung.
- Settings-Roundtrip inkl. DPAPI (Windows).

**Manuelle Smoke-Tests (Windows 11)**
- Start, Panelwechsel, F3/F4/F5/F6/F7/F8, Suche, Multi-Rename,
  Archiv-Browse/-Extraktion, ZIP-Erzeugung, Verzeichnis- und Dateivergleich,
  FTP/FTPS/SFTP gegen Testserver (soweit verfügbar), Ton, Fenster schließen.

**Build-Nachweis**
- `cargo test --release`
- `npm run tauri build` → EXE + NSIS/MSI-Installer
- Start der gebauten EXE ohne installierte JVM.

---

## 6. Risiken

| Risiko | Gegenmaßnahme |
| --- | --- |
| Rust/MSVC-Toolchain fehlt auf dem Build-Rechner | Installation über `winget` (Rustup + VS Build Tools C++), danach Verifikation |
| SFTP-Crate-Komplexität | `russh` pure Rust; Host-Key-Prüfung gegen `known_hosts`; UI nur Passwort wie im Original |
| WebView2-Codec-Grenzen | dokumentierter Systemplayer-Fallback |
| Archivformat-Vielfalt | native Kernformate + 7-Zip-Fallback + klare Fehlermeldung |
| Große Verzeichnisse | inkrementelles Rendering, asynchrone Backend-Listings |
| Keine echten FTP-Testserver | Protokollcode mit Unit-Tests für Pfad-/Fehlerlogik; manueller Test dokumentiert |

---

## 7. Definition of Done

- Alle in 1.3 gelisteten Funktionen sind implementiert oder als begründete
  Abweichung in `docs/DEVIATIONS.md` dokumentiert.
- `cargo test` und `cargo clippy` laufen fehlerfrei.
- Release-Build erzeugt `MkCommander.exe` und einen Windows-Installer.
- Das Java-Projekt `../CsCommander` bleibt unverändert.
- README und technische Dokumentation beschreiben Build, Funktionen,
  Sicherheit und Grenzen.
