// MkCommander frontend application wiring.
import { appWindow, convertFileSrc, invoke, listen } from "./api.js";
import { openModal, promptText, showConfirm, showError, showListConfirm, showMessage, showOverwritePrompt, modal, isDialogOpen } from "./dialogs.js";
import { initMenuBar } from "./menubar.js";
import { openMiseDialog } from "./mise.js";
import { Pane } from "./panes.js";
import {
    basename,
    debounce,
    driveOf,
    escapeHtml,
    formatSize,
    isArchiveName,
    previewKindForName,
} from "./util.js";

const SHELL_EXTENSIONS = ["exe", "bat", "cmd", "com", "lnk", "msi", "ps1"];

function joinLocal(directory, name) {
    const base = String(directory || "").replace(/[\\/]+$/, "");
    return `${base}\\${name}`;
}

function joinRemote(directory, name) {
    const base = String(directory || "").replace(/\/+$/, "");
    return `${base}/${name}`;
}

function extensionOf(name) {
    const index = String(name).lastIndexOf(".");
    return index > 0 ? String(name).slice(index + 1).toLowerCase() : "";
}

function currentTimestamp() {
    return Date.now();
}

class MkCommander {
    constructor() {
        this.settings = null;
        this.drives = [];
        this.sortColumn = "name";
        this.sortAsc = true;
        // Automatische Vorschau startet deaktiviert; erst F3 aktiviert sie.
        this.automaticPreviewEnabled = false;
        this.activePane = null;
        this.leftPane = null;
        this.rightPane = null;
        this.audioContext = null;
        this.progress = null;
        this.searchState = null;
        this.remotePreviewCache = new Map();
        this.editWatchers = new Map();
        this.saveDirectories = debounce(() => this.persistDirectories(), 500);
        this.contextMenuOpen = false;
        this.miseStatus = null;
        this.cloneJobs = new Map();
        this.quickSearch = null;
        this.backgroundTransfer = null;
        this.showHiddenFiles = true;
    }

    async start() {
        // Window title bar shows the program name plus the current version.
        appWindow.setTitle("MkCommander v3.7.8").catch(() => {});
        // Startup-Phasen messen (DevTools-Konsole). Aktivieren mit:
        // localStorage.setItem("mkc-profile", "1") vor dem Start.
        const profile = window.localStorage?.getItem("mkc-profile") === "1";
        const profileStart = performance.now();
        const profileMark = (label) => {
            if (profile) console.log(`[profile] ${label}: ${Math.round(performance.now() - profileStart)} ms`);
        };

        // Settings und Laufwerke unabhaengig voneinander parallel laden,
        // statt sie nacheinander zu erwarten.
        [this.settings, this.drives] = await Promise.all([
            invoke("settings_get"),
            invoke("list_drives"),
        ]);
        profileMark("settings+drives");
        const directories = this.settings.directories || {};
        this.sortColumn = directories.sort_column || "name";
        this.sortAsc = (directories.sort_direction || "asc") !== "desc";
        // Persistierter Hidden-Files-Zustand (frueherer Bestand ohne Feld
        // wird vom Backend mit dem historischen Default "shown" geliefert).
        this.showHiddenFiles = directories.show_hidden !== false;

        this.leftPane = new Pane("left", this);
        this.rightPane = new Pane("right", this);
        this.leftPane.body.tabIndex = 0;
        this.rightPane.body.tabIndex = 0;

        await this.initializePanes();
        profileMark("panes initialized");
        this.wireUi();
        this.wireKeyboard();
        await this.listenForProgress();
        this.updateSortIndicators();
        this.setActivePane(this.leftPane);
        this.updateRemoteUi();
        this.updateHiddenFilesUi();
        this.setStatus("Ready");
        this.checkMiseAvailability();
        this.maybeShowIntro();
    }

    async initializePanes() {
        const home = await invoke("home_directory");
        const fallback = this.drives[0]?.root || home;
        let left = this.settings.directories.left || home;
        let right = this.settings.directories.right || home;
        const [leftOk, rightOk] = await Promise.all([
            invoke("is_directory", { path: left }),
            invoke("is_directory", { path: right }),
        ]);
        if (!leftOk) left = fallback;
        if (!rightOk) right = fallback;
        // Beide Panes parallel laden; das Rust-Backend arbeitet dafuer mit
        // spawn_blocking, sodass die Scans wirklich gleichzeitig laufen.
        await Promise.all([
            this.leftPane.navigate(left),
            this.rightPane.navigate(right),
        ]);
        this.leftPane.updateDriveOptions();
        this.rightPane.updateDriveOptions();
        if (this.settings.directories.drives) {
            this.drives.forEach((drive) => {
                if (!this.settings.directories.drives[drive.root]) {
                    this.settings.directories.drives[drive.root] = drive.root;
                }
            });
        }
    }

    wireUi() {
        initMenuBar(this);
        document.addEventListener("click", (event) => {
            const menu = document.getElementById("context-menu");
            if (menu && !menu.classList.contains("hidden") && !menu.contains(event.target)) {
                menu.classList.add("hidden");
                this.contextMenuOpen = false;
                modal.open = false;
            }
        });
        // Maus und Tastatur teilen sich genau eine Markierung: Beim Bewegen
        // der Maus wandert die .focused-Klasse auf den Eintrag unter dem
        // Cursor, statt einen zweiten Eintrag zusätzlich zu markieren.
        const contextMenu = document.getElementById("context-menu");
        contextMenu?.addEventListener("mousemove", (event) => {
            const item = event.target.closest(".menu-item:not(.disabled)");
            if (!item) return;
            contextMenu.querySelectorAll(".menu-item.focused").forEach((el) => {
                if (el !== item) el.classList.remove("focused", "active");
            });
            if (!item.classList.contains("focused")) item.classList.add("focused");
        });
        // Native WebView2-Kontextmenü (Zurück, Aktualisieren, Speichern unter,
        // Drucken, Untersuchen ...) komplett unterdrücken. Der Capture-Guard
        // läuft vor allen anderen Handlern; ohne ihn öffnet WebView2 beim
        // Drücken der Menütaste zusätzlich sein eigenes Menü und stiehlt den
        // Fokus. Das eigene Menü wird über mousedown (rechte Maustaste) bzw.
        // die Menütaste geöffnet, daher wird hier nichts blockiert, was wir
        // noch brauchen.
        const suppressNativeContextMenu = (event) => {
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        window.addEventListener("contextmenu", suppressNativeContextMenu, true);
        document.addEventListener("contextmenu", suppressNativeContextMenu, true);
        window.addEventListener("resize", () => this.updateSortIndicators());
    }

    switchPane() {
        this.setActivePane(this.activePane === this.leftPane ? this.rightPane : this.leftPane);
    }

    showMiseDialog() {
        openMiseDialog().catch((error) => this.reportError("mise", error));
    }

    async checkMiseAvailability() {
        try {
            const status = await invoke("mise_status");
            this.miseStatus = status;
            if (!status?.installed) {
                const element = document.querySelector("#statusbar .status-text");
                if (element && element.textContent === "Ready") {
                    this.setStatus("Ready — mise is not installed. Open Mise to install it.");
                }
            }
        } catch {
            // mise is optional; a failed probe must not disturb startup.
        }
    }

    refreshBoth() {
        this.leftPane?.refresh();
        this.rightPane?.refresh();
        this.setStatus("Both panes refreshed.");
    }

    swapPanes() {
        if (!this.leftPane || !this.rightPane) return;
        const host = document.getElementById("panes");
        host.appendChild(this.leftPane.el);
        [this.leftPane, this.rightPane] = [this.rightPane, this.leftPane];
        const side = this.leftPane.side;
        this.leftPane.side = this.rightPane.side;
        this.rightPane.side = side;
        this.setActivePane(this.leftPane);
        this.persistDirectories();
        this.setStatus("Panes swapped.");
    }

    wireKeyboard() {
        document.addEventListener("keydown", (event) => {
            const menu = document.getElementById("context-menu");
            const menuOpen = menu && !menu.classList.contains("hidden");

            if (menuOpen) {
                const menuItems = Array.from(menu.querySelectorAll(".menu-item:not(.disabled)"));
                // Solange das Menü offen ist, gehören alle Navigations- und
                // Aktions-Tasten dem Menü – nicht der darunterliegenden Liste.
                event.preventDefault();
                event.stopPropagation();
                if (menuItems.length > 0) {
                    let currentIndex = menuItems.findIndex(el => el.classList.contains("focused"));
                    if (currentIndex < 0) currentIndex = 0;
                    const highlight = (index) => {
                        // Erst alle Markierungen entfernen, damit nie ein
                        // zuvor besuchter Eintrag markiert bleibt.
                        menuItems.forEach((el) => el.classList.remove("focused", "active"));
                        menuItems[index].classList.add("focused");
                        // DOM-Fokus mitziehen, damit ArrowUp/Down/Enter auch
                        // bei nativer WebView2-Fokusverwaltung im Menü bleiben.
                        menuItems[index].focus();
                    };
                    const closeMenu = () => {
                        menu.classList.add("hidden");
                        this.contextMenuOpen = false;
                        modal.open = false;
                        this.activePane?.body.focus();
                    };

                    if (event.key === "ArrowDown") {
                        highlight((currentIndex + 1) % menuItems.length);
                        return;
                    } else if (event.key === "ArrowUp") {
                        highlight((currentIndex - 1 + menuItems.length) % menuItems.length);
                        return;
                    } else if (event.key === "Enter" || event.key === " ") {
                        const focused = menuItems[currentIndex];
                        closeMenu();
                        if (focused) focused.click();
                        return;
                    } else if (event.key === "Escape") {
                        closeMenu();
                        return;
                    }
                } else if (event.key === "Escape") {
                    menu.classList.add("hidden");
                    this.contextMenuOpen = false;
                    modal.open = false;
                    this.activePane?.body.focus();
                    return;
                }
            }

            const tag = event.target.tagName;
            const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
            if (event.key === "Tab") {
                event.preventDefault();
                if (!isDialogOpen()) this.switchPane();
                return;
            }
            if (isDialogOpen()) return;
            if (typing) return;

            const pane = this.activePane;
            if (!pane) return;
            const ctrl = event.ctrlKey || event.metaKey;
            let handled = true;

            // Quick search (incremental prefix search in the active pane
            // list): typing while the list has focus opens a small search
            // bar at the pane's bottom edge and jumps to the first entry
            // whose name starts with the typed text. Dialogs, text fields
            // and menus are excluded by the guards above; the menubar's
            // capture handler stops its keys before they reach this code.
            const printable = event.key.length === 1 && event.key !== " "
                && !ctrl && !event.altKey;
            if (this.quickSearch) {
                const qsPane = this.quickSearch.pane;
                if (event.key === "Escape") {
                    event.preventDefault();
                    this.closeQuickSearch();
                    return;
                }
                if (event.key === "Enter") {
                    event.preventDefault();
                    this.closeQuickSearch();
                    qsPane.enter();
                    return;
                }
                if (event.key === "Backspace") {
                    event.preventDefault();
                    this.quickSearch.query = this.quickSearch.query.slice(0, -1);
                    if (this.quickSearch.query) this.updateQuickSearch();
                    else this.closeQuickSearch();
                    return;
                }
                if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End"].includes(event.key)) {
                    this.closeQuickSearch();
                    // Fall through: normal list navigation below.
                } else if (printable) {
                    event.preventDefault();
                    this.quickSearch.query += event.key;
                    this.updateQuickSearch();
                    return;
                }
            } else if (printable && (event.target === pane.body || pane.body.contains(event.target))) {
                event.preventDefault();
                this.startQuickSearch(pane, event.key);
                return;
            }

            if (ctrl && event.key.toLowerCase() === "f") {
                this.showProfilePicker();
            } else if (ctrl && event.key.toLowerCase() === "d") {
                const remote = this.remotePane();
                if (remote) {
                    this.disconnectRemote(remote);
                } else {
                    // No active connection: do not block Ctrl+D, leave it
                    // to its normal/default meaning.
                    handled = false;
                }
            } else if (event.altKey && event.key === "F7") {
                this.showFindDialog();
            } else if (event.altKey && event.key.toLowerCase() === "w") {
                const target = this.otherPane(pane).preview.isOpen
                    ? this.otherPane(pane)
                    : pane;
                if (!target.preview.togglePlayback()) {
                    this.toggleAutomaticPreview();
                }
            } else if (ctrl && event.key.toLowerCase() === "a") {
                pane.selectAll();
            } else if (ctrl && event.key.toLowerCase() === "m") {
                pane.markAllVisible();
            } else if (ctrl && event.key.toLowerCase() === "r") {
                pane.refresh();
            } else if (event.key === "F2") {
                this.renameSelected();
            } else if (event.key === "F3") {
                this.previewFocused();
            } else if (event.key === "F4") {
                this.editFocused();
            } else if (event.key === "F5") {
                this.copyOrMove(false);
            } else if (event.key === "F6") {
                this.copyOrMove(true);
            } else if (event.key === "F7") {
                this.createFolder();
            } else if (event.key === "F8" || event.key === "Delete") {
                this.deleteSelected();
            } else if (event.key === "Enter") {
                pane.enter();
            } else if (event.key === "Backspace") {
                pane.goUp();
            } else if (event.key === " ") {
                pane.toggleMark(pane.selectedIndex);
                pane.moveSelection(1);
            } else if (event.key === "ArrowUp") {
                pane.moveSelection(-1, event.shiftKey);
            } else if (event.key === "ArrowDown") {
                pane.moveSelection(1, event.shiftKey);
            } else if (event.key === "PageUp") {
                pane.pageStep(-1, event.shiftKey);
            } else if (event.key === "PageDown") {
                pane.pageStep(1, event.shiftKey);
            } else if (event.key === "Home") {
                pane.focusFirst();
            } else if (event.key === "End") {
                pane.focusLast();
            } else if (event.key === "Escape") {
                this.otherPane(pane).preview.close();
                pane.preview.close();
                document.getElementById("context-menu").classList.add("hidden");
                this.contextMenuOpen = false;
                modal.open = false;
                handled = false;
            } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                // Menütaste / Shift+F10: eigenes Menü am selektierten Eintrag
                // öffnen. showContextMenu() fokussiert den ersten Eintrag.
                event.preventDefault();
                event.stopPropagation();
                const row = pane.rows.querySelector(`.file-row[data-index="${pane.selectedIndex}"]`);
                const rect = row?.getBoundingClientRect();
                this.showContextMenu(pane, rect ? rect.left + 80 : 200, rect ? rect.top + 20 : 200);
                handled = false;
            } else if (event.altKey && event.key.toLowerCase() === "f7") {
                this.showFindDialog();
            } else {
                handled = false;
            }
            if (handled) event.preventDefault();
        });
    }

    async listenForProgress() {
        await listen("transfer-progress", (event) => {
            const payload = event.payload || {};
            this.updateProgress(payload.current, payload.doneBytes, payload.totalBytes, payload.finished);
        });
        await listen("remote-progress", (event) => {
            const payload = event.payload || {};
            this.updateProgress(payload.current, payload.doneBytes, payload.totalBytes, payload.finished);
        });
        // Git-clone progress reuses the shared output event channel; each
        // running clone registers its own handler by job id (see panes.js).
        await listen("mise-output", (event) => {
            const payload = event.payload || {};
            this.cloneJobs?.get(payload.jobId)?.(payload);
        });
        await listen("search-progress", (event) => {
            const payload = event.payload || {};
            if (this.searchState && payload.searchId === this.searchState.id && this.searchProgressElement) {
                this.searchProgressElement.textContent = `${payload.scanned} item(s) scanned, ${payload.found} match(es)${payload.finished ? " — finished" : " ..."}`;
            }
        });
    }

    setActivePane(pane) {
        if (!pane) return;
        if (this.quickSearch && this.quickSearch.pane !== pane) this.closeQuickSearch();
        this.activePane = pane;
        this.leftPane?.setActive(pane === this.leftPane);
        this.rightPane?.setActive(pane === this.rightPane);
        pane.body.focus();
        const statusExtra = document.querySelector("#statusbar .status-extra");
        if (statusExtra) {
            const remote = this.remotePane();
            statusExtra.textContent = remote
                ? `Ctrl+D disconnects — ${remote.displayPath()}`
                : pane.displayPath();
        }
    }

    otherPane(pane) {
        return pane === this.leftPane ? this.rightPane : this.leftPane;
    }

    ensureQuickSearchBar(pane) {
        let bar = pane.el.querySelector(".quick-search");
        if (!bar) {
            bar = document.createElement("div");
            bar.className = "quick-search hidden";
            bar.innerHTML = '<span class="quick-search-text"></span>';
            const cloneBar = pane.el.querySelector(".clone-bar");
            if (cloneBar) cloneBar.before(bar);
            else pane.el.appendChild(bar);
        }
        return bar;
    }

    startQuickSearch(pane, initialChar) {
        this.closeQuickSearch();
        this.quickSearch = { pane, query: initialChar };
        this.updateQuickSearch();
    }

    updateQuickSearch() {
        const qs = this.quickSearch;
        if (!qs) return;
        const bar = this.ensureQuickSearchBar(qs.pane);
        bar.querySelector(".quick-search-text").textContent = qs.query;
        const needle = qs.query.toLowerCase();
        const index = qs.pane.entries.findIndex(
            (entry) => !entry.parent && entry.name.toLowerCase().startsWith(needle),
        );
        bar.classList.toggle("no-match", index < 0);
        bar.classList.remove("hidden");
        if (index >= 0) qs.pane.selectIndex(index);
    }

    closeQuickSearch() {
        if (!this.quickSearch) return;
        this.quickSearch.pane?.el?.querySelector(".quick-search")?.classList.add("hidden");
        this.quickSearch = null;
    }

    remotePane() {
        if (this.leftPane?.mode === "remote") return this.leftPane;
        if (this.rightPane?.mode === "remote") return this.rightPane;
        return null;
    }

    setStatus(message, isError = false) {
        const element = document.querySelector("#statusbar .status-text");
        if (!element) return;
        element.textContent = message;
        element.style.color = isError ? "#ff9b95" : "";
    }

    reportError(title, error) {
        const message = String(error?.message || error || "Unknown error");
        this.setStatus(message, true);
        showError(title, message);
    }

    updateRemoteUi() {
        const remote = this.remotePane();
        document.getElementById("btn-disconnect")?.classList.toggle("hidden", !remote);
        document.getElementById("btn-connect")?.classList.toggle("secondary", Boolean(remote));
        const statusExtra = document.querySelector("#statusbar .status-extra");
        if (statusExtra) {
            statusExtra.textContent = remote
                ? `Ctrl+D disconnects — ${remote.displayPath()}`
                : (this.activePane?.displayPath?.() || "");
        }
        this.refreshMenuBar?.();
    }

    rememberDirectory(pane, path) {
        if (!this.settings) return;
        const directories = this.settings.directories;
        directories[pane.side] = path;
        const drive = driveOf(path);
        if (drive) {
            directories.drives = directories.drives || {};
            directories.drives[drive] = path;
        }
        this.saveDirectories();
    }

    async persistDirectories() {
        try {
            const directory = this.settings.directories;
            await invoke("directories_save", {
                left: this.leftPane?.mode === "local" ? this.leftPane.localPath : directory.left,
                right: this.rightPane?.mode === "local" ? this.rightPane.localPath : directory.right,
                drives: directory.drives || {},
                sortColumn: this.sortColumn,
                sortDirection: this.sortAsc ? "asc" : "desc",
                showHidden: this.showHiddenFiles,
            });
        } catch (error) {
            console.error("Could not save directories", error);
        }
    }

    setSort(column) {
        if (this.sortColumn === column) {
            this.sortAsc = !this.sortAsc;
        } else {
            this.sortColumn = column;
            this.sortAsc = true;
        }
        for (const pane of [this.leftPane, this.rightPane]) {
            pane.rebuildView({ preserveKey: pane.currentKey() });
        }
        this.updateSortIndicators();
        this.saveDirectories();
    }

    updateSortIndicators() {
        for (const pane of [this.leftPane, this.rightPane]) {
            if (!pane) continue;
            pane.el.querySelectorAll(".list-header [data-col]").forEach((header) => {
                header.classList.remove("sort-asc", "sort-desc");
                if (header.dataset.col === this.sortColumn) {
                    header.classList.add(this.sortAsc ? "sort-asc" : "sort-desc");
                }
            });
        }
    }

    async changeDrive(pane, root) {
        if (!root) return;
        const other = this.otherPane(pane);
        let target = null;
        if (other.mode === "local" && driveOf(other.localPath) === root) {
            target = other.localPath;
        } else {
            target = this.settings.directories.drives?.[root] || root;
        }
        this.setActivePane(pane);
        await pane.navigate(target);
    }

    onSelectionChanged(pane, entry) {
        if (pane !== this.activePane) return;
        if (!this.automaticPreviewEnabled) return;
        const other = this.otherPane(pane);
        if (!entry || entry.parent || entry.directory || pane.mode !== "local") {
            if (other.preview.isOpen) other.preview.close();
            return;
        }
        const kind = previewKindForName(entry.name);
        if (kind === "unknown") {
            if (other.preview.isOpen) other.preview.close();
            return;
        }
        other.preview.show({
            key: entry.path,
            path: entry.path,
            name: entry.name,
            auto: true,
        });
    }

    toggleAutomaticPreview() {
        this.automaticPreviewEnabled = !this.automaticPreviewEnabled;
        if (this.automaticPreviewEnabled) {
            this.onSelectionChanged(this.activePane, this.activePane.selectedEntry());
            this.setStatus("Automatic preview enabled.");
        } else {
            this.otherPane(this.activePane).preview.close();
            this.setStatus("Automatic preview disabled.");
        }
    }

    async previewFocused() {
        const pane = this.activePane;
        const other = this.otherPane(pane);
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus("Select a file to preview.");
            return;
        }
        if (entry.directory) {
            this.setStatus("Folders cannot be previewed.");
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus("Archive items cannot be previewed directly. Copy them to a local panel first.");
            return;
        }
        if (pane.mode === "remote") {
            const key = entry.path;
            let localPath = this.remotePreviewCache.get(key);
            if (!localPath) {
                try {
                    this.setStatus(`Downloading ${entry.name} for preview ...`);
                    localPath = await invoke("remote_temp_path", { remotePath: key });
                    await invoke("remote_download_file", { remotePath: key, localPath });
                    this.remotePreviewCache.set(key, localPath);
                } catch (error) {
                    this.reportError("Preview download failed", error);
                    return;
                }
            }
            if (other.preview.isShowing(key)) {
                other.preview.close();
                this.automaticPreviewEnabled = false;
                this.setStatus("Preview closed. Automatic preview is off.");
                return;
            }
            this.automaticPreviewEnabled = true;
            other.preview.show({ key, path: localPath, name: entry.name, remote: true });
            this.setStatus(`Preview: ${entry.name}`);
            return;
        }

        if (other.preview.isShowing(entry.path)) {
            other.preview.close();
            this.automaticPreviewEnabled = false;
            this.setStatus("Preview closed. Automatic preview is off.");
            return;
        }
        this.automaticPreviewEnabled = true;
        other.preview.show({ key: entry.path, path: entry.path, name: entry.name });
        this.setStatus(`Preview: ${entry.name}`);
    }

    async editFocused() {
        const pane = this.activePane;
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus("Select a file to edit.");
            return;
        }
        if (entry.directory) {
            this.setStatus("Folders cannot be edited.");
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus("Archive items are read-only. Copy the file out of the archive first.");
            return;
        }
        if (pane.mode === "local") {
            try {
                await invoke("open_in_editor", { path: entry.path });
                this.setStatus(`Editing: ${entry.name}`);
            } catch (error) {
                this.reportError("Editor could not be started", error);
            }
            return;
        }
        try {
            this.setStatus(`Downloading ${entry.name} for editing ...`);
            const localPath = await invoke("remote_temp_path", { remotePath: entry.path });
            await invoke("remote_download_file", { remotePath: entry.path, localPath });
            await invoke("open_in_editor", { path: localPath });
            this.watchRemoteEdit(entry.path, localPath);
            this.setStatus(`Editing ${entry.name}. Changes are uploaded automatically.`);
        } catch (error) {
            this.reportError("Remote file could not be opened for editing", error);
        }
    }

    watchRemoteEdit(remotePath, localPath) {
        const existing = this.editWatchers.get(remotePath);
        if (existing) clearInterval(existing.timer);
        const watcher = { timer: null, uploadTimer: null, last: null };
        invoke("file_stamp", { path: localPath })
            .then((stamp) => {
                watcher.last = stamp;
            })
            .catch(() => {});
        watcher.timer = setInterval(async () => {
            try {
                const stamp = await invoke("file_stamp", { path: localPath });
                if (
                    watcher.last &&
                    (stamp[0] !== watcher.last[0] || stamp[1] !== watcher.last[1])
                ) {
                    watcher.last = stamp;
                    clearTimeout(watcher.uploadTimer);
                    watcher.uploadTimer = setTimeout(async () => {
                        try {
                            await invoke("remote_upload_file", { localPath, remotePath });
                            this.setStatus(`Uploaded ${basename(remotePath)} back to the server.`);
                            this.playSuccessSound();
                            const pane = this.remotePane();
                            if (pane) pane.refresh({ preserveKey: remotePath });
                        } catch (error) {
                            this.setStatus(`Remote save failed: ${error}`, true);
                        }
                    }, 900);
                }
            } catch {
                clearInterval(watcher.timer);
                this.editWatchers.delete(remotePath);
            }
        }, 1500);
        this.editWatchers.set(remotePath, watcher);
    }

    stopEditWatchers() {
        for (const watcher of this.editWatchers.values()) {
            clearInterval(watcher.timer);
            clearTimeout(watcher.uploadTimer);
        }
        this.editWatchers.clear();
    }

    async openEntry(pane, entry) {
        if (entry.directory) {
            if (pane.mode === "archive") await pane.navigateArchive(entry.path);
            else await pane.navigate(entry.path);
            return;
        }
        if (pane.mode === "local") {
            if (isArchiveName(entry.name)) {
                try {
                    await pane.openArchive(entry.path);
                } catch (error) {
                    this.reportError("Archive could not be opened", error);
                }
                return;
            }
            try {
                const extension = extensionOf(entry.name);
                if (SHELL_EXTENSIONS.includes(extension)) {
                    await invoke("execute_shell_file", { path: entry.path });
                } else {
                    await invoke("open_default", { path: entry.path });
                }
                this.setStatus(`Opening: ${entry.name}`);
            } catch (error) {
                this.reportError("File could not be opened", error);
            }
            return;
        }
        if (pane.mode === "remote") {
            try {
                this.setStatus(`Downloading ${entry.name} ...`);
                const localPath = await invoke("remote_temp_path", { remotePath: entry.path });
                await invoke("remote_download_file", { remotePath: entry.path, localPath });
                await invoke("open_default", { path: localPath });
                this.setStatus(`Opened ${entry.name} from the remote server.`);
            } catch (error) {
                this.reportError("Remote file could not be opened", error);
            }
            return;
        }
        if (pane.mode === "archive") {
            if (isArchiveName(entry.name)) {
                try {
                    const temporary = await invoke("archive_extract_entry_temp", {
                        sessionId: pane.archive.sessionId,
                        entry: entry.path,
                    });
                    await pane.openArchive(temporary);
                } catch (error) {
                    this.reportError("Nested archive could not be opened", error);
                }
            } else {
                this.setStatus("Archive items are read-only. Use Copy or Extract to get the file.");
            }
        }
    }

    showProgress(title, message) {
        if (modal.open) modal.close();
        modal.style.width = "440px";
        modal.className = "";
        modal.innerHTML = `
            <div class="dialog-title">${escapeHtml(title)}</div>
            <div class="dialog-body">
                <p class="progress-message">${escapeHtml(message)}</p>
                <div class="progress-track"><div class="progress-fill"></div></div>
                <div class="progress-label"></div>
            </div>
            <div class="dialog-buttons"><button type="button" class="secondary" id="progress-background" data-mnemonic="b"><u>B</u>ackground</button><button type="button" class="secondary" id="progress-close" data-mnemonic="c"><u>C</u>lose</button></div>`;
        modal.showModal();
        this.backgroundTransfer = null;
        this.refreshMenuBar?.();
        this.progress = {
            title,
            dialog: modal,
            fill: modal.querySelector(".progress-fill"),
            label: modal.querySelector(".progress-label"),
            message: modal.querySelector(".progress-message"),
        };
        modal.querySelector("#progress-close").addEventListener("click", () => {
            this.closeProgress();
        });
        modal.querySelector("#progress-background").addEventListener("click", () => {
            this.backgroundProgress();
        });
    }

    updateProgress(current, done, total, finished) {
        if (!this.progress) return;
        const doneBytes = Number(done) || 0;
        const totalBytes = Number(total) || 0;
        const percent = totalBytes > 0 ? Math.min(100, (doneBytes / totalBytes) * 100) : finished ? 100 : 10;
        if (this.progress.fill) this.progress.fill.style.width = `${percent}%`;
        if (this.progress.message && current) {
            this.progress.message.textContent = current;
        }
        const label = totalBytes > 0
            ? `${formatSize(doneBytes)} / ${formatSize(totalBytes)}`
            : finished
              ? "Finished"
              : "";
        if (this.progress.label) this.progress.label.textContent = label;

        if (this.backgroundTransfer) {
            this.backgroundTransfer.current = current || this.backgroundTransfer.current;
            this.backgroundTransfer.label = label;
            this.backgroundTransfer.percent = percent;
            if (finished) {
                this.backgroundTransfer = null;
                this.refreshMenuBar?.();
            } else if (Math.round(percent) !== this._lastBackgroundPercent) {
                this._lastBackgroundPercent = Math.round(percent);
                this.setStatus(`Background ${this.progress.title}: ${label || `${Math.round(percent)}%`}`);
            }
        }
    }

    // Moves the running transfer to the background: the modal closes, the
    // operation keeps running in the backend, and Tools -> Background
    // transfer (or the status line) shows progress again on demand.
    backgroundProgress() {
        if (!this.progress) return;
        this.backgroundTransfer = {
            title: this.progress.title || "Transfer",
            current: this.progress.message?.textContent || "",
            label: this.progress.label?.textContent || "",
            percent: Number.parseFloat(this.progress.fill?.style.width || "0") || 0,
        };
        this._lastBackgroundPercent = Math.round(this.backgroundTransfer.percent);
        if (this.progress.dialog?.open) {
            this.progress.dialog.close();
        }
        this.refreshMenuBar?.();
        this.setStatus(`Background ${this.backgroundTransfer.title}: running in the background.`);
        this.activePane?.body?.focus?.({ preventScroll: true });
    }

    reopenProgress() {
        if (!this.backgroundTransfer || !this.progress) return;
        const bg = this.backgroundTransfer;
        this.showProgress(bg.title, bg.current || "Preparing transfer ...");
        if (this.progress.fill) this.progress.fill.style.width = `${bg.percent}%`;
        if (this.progress.label) this.progress.label.textContent = bg.label;
        if (this.progress.message && bg.current) this.progress.message.textContent = bg.current;
    }

    closeProgress() {
        if (this.progress?.dialog?.open) {
            this.progress.dialog.close();
        }
        this.progress = null;
        this.backgroundTransfer = null;
        this._lastBackgroundPercent = -1;
        this.refreshMenuBar?.();
    }

    // Total Commander style overwrite decision for a list of conflicts
    // ({ name, sourcePath, targetPath }): asks per file unless the user
    // picks Overwrite all / Skip all. Returns null on Cancel/Escape,
    // otherwise the skip/overwrite path lists for the backend commands.
    async askOverwriteConflicts(conflicts) {
        const skipPaths = [];
        const overwritePaths = [];
        let overwriteAll = false;
        let skipAll = false;
        for (let index = 0; index < conflicts.length; index++) {
            const conflict = conflicts[index];
            if (overwriteAll) continue;
            if (skipAll) {
                skipPaths.push(conflict.sourcePath);
                continue;
            }
            const choice = await showOverwritePrompt({ ...conflict, index, total: conflicts.length });
            if (choice === "overwrite") overwritePaths.push(conflict.sourcePath);
            else if (choice === "overwriteAll") overwriteAll = true;
            else if (choice === "skip") skipPaths.push(conflict.sourcePath);
            else if (choice === "skipAll") skipAll = true;
            else return null;
        }
        return { skipPaths, overwritePaths, overwriteAll };
    }

    // Entries of a transfer that actually succeeded: not skipped by the
    // user and not named in the backend error list ("<path>: <error>").
    successfulEntries(entries, result, skipPaths) {
        const skipped = new Set(skipPaths || []);
        const errors = result?.errors || [];
        return entries.filter((entry) => !skipped.has(entry.path)
            && !errors.some((error) => String(error).startsWith(`${entry.path}:`)));
    }

    async copyOrMove(move) {
        const source = this.activePane;
        const target = this.otherPane(source);
        const entries = source.selectedEntries();
        if (!entries.length) {
            this.setStatus("Select one or more items first.");
            return;
        }
        if (target.mode === "archive") {
            this.setStatus("Archive panels are read-only. Choose a local or remote target panel.");
            return;
        }
        if (source.mode === "archive" && target.mode !== "local") {
            this.setStatus("Archive items can only be extracted to a local panel.");
            return;
        }
        if (source.mode === "remote" && target.mode === "remote") {
            this.setStatus("Remote-to-remote transfer is not supported. Use a local panel as the destination.");
            return;
        }
        if (source.mode === "local" && target.mode === "local" && source.localPath === target.localPath) {
            const same = entries.some((entry) => joinLocal(target.localPath, entry.name) === entry.path);
            if (same) {
                this.setStatus("Source and destination are identical.");
                return;
            }
        }

        try {
            if (source.mode === "archive") {
                const confirmed = await showListConfirm(
                    move ? "Move archive items" : "Copy archive items",
                    `${entries.length} item(s) will be extracted to ${target.localPath}. Continue?`,
                    entries.map((entry) => entry.name),
                    { okLabel: move ? "Move" : "Copy" },
                );
                if (!confirmed) return;
                await this.extractArchiveEntries(source, target.localPath, entries, move ? "Moving" : "Copying");
            } else if (target.mode === "remote") {
                const confirmed = await showListConfirm(
                    move ? "Move to remote" : "Upload",
                    `${entries.length} item(s) will be ${move ? "moved" : "uploaded"} to ${target.displayPath()}.${move ? " The local originals are deleted after a successful upload." : ""} Continue?`,
                    entries.map((entry) => entry.name),
                    { okLabel: move ? "Move" : "Upload" },
                );
                if (!confirmed) return;
                const conflicts = [];
                for (const entry of entries) {
                    const remoteTarget = joinRemote(target.remoteDir, entry.name);
                    let exists = false;
                    try {
                        exists = await invoke("remote_path_exists", { path: remoteTarget });
                    } catch {
                        exists = false;
                    }
                    if (exists) {
                        conflicts.push({ name: entry.name, sourcePath: entry.path, targetPath: remoteTarget });
                    }
                }
                let skipPaths = [];
                if (conflicts.length) {
                    const decision = await this.askOverwriteConflicts(conflicts);
                    if (!decision) return;
                    skipPaths = decision.skipPaths;
                }
                this.showProgress(move ? "Moving to remote" : "Uploading", "Preparing upload ...");
                const result = await invoke("remote_upload", {
                    localPaths: entries.map((entry) => entry.path),
                    remoteDir: target.remoteDir,
                    skipPaths,
                });
                this.closeProgress();
                const succeeded = this.successfulEntries(entries, result, skipPaths);
                if (move && succeeded.length) {
                    await invoke("delete_permanent", { paths: succeeded.map((entry) => entry.path) });
                }
                if (result.errors?.length) {
                    await showError("Some items could not be uploaded", result.errors.join("\n"));
                } else {
                    source.clearMarks({ silent: true });
                }
                this.setStatus(`${result.completed} item(s) uploaded${result.skipped ? `, ${result.skipped} skipped` : ""}.`);
            } else if (source.mode === "remote") {
                const confirmed = await showListConfirm(
                    move ? "Move from remote" : "Download",
                    `${entries.length} item(s) will be ${move ? "moved" : "downloaded"} to ${target.localPath}.${move ? " The remote originals are deleted after a successful download." : ""} Continue?`,
                    entries.map((entry) => entry.name),
                    { okLabel: move ? "Move" : "Download", danger: move },
                );
                if (!confirmed) return;
                const conflicts = [];
                for (const entry of entries) {
                    const localTarget = joinLocal(target.localPath, entry.name);
                    if (await invoke("path_exists", { path: localTarget })) {
                        conflicts.push({ name: entry.name, sourcePath: entry.path, targetPath: localTarget });
                    }
                }
                let skipPaths = [];
                if (conflicts.length) {
                    const decision = await this.askOverwriteConflicts(conflicts);
                    if (!decision) return;
                    skipPaths = decision.skipPaths;
                }
                this.showProgress(move ? "Moving from remote" : "Downloading", "Preparing download ...");
                const result = await invoke("remote_download", {
                    remotePaths: entries.map((entry) => entry.path),
                    targetDir: target.localPath,
                    skipPaths,
                });
                this.closeProgress();
                const succeeded = this.successfulEntries(entries, result, skipPaths);
                if (move && succeeded.length) {
                    await invoke("remote_delete", { paths: succeeded.map((entry) => entry.path) });
                }
                if (result.errors?.length) {
                    await showError("Some items could not be downloaded", result.errors.join("\n"));
                } else {
                    source.clearMarks({ silent: true });
                }
                this.setStatus(`${result.completed} item(s) downloaded${result.skipped ? `, ${result.skipped} skipped` : ""}.`);
            } else {
                const confirmed = await showListConfirm(
                    move ? "Move" : "Copy",
                    `${entries.length} item(s) will be ${move ? "moved" : "copied"} to ${target.localPath}. Continue?`,
                    entries.map((entry) => entry.name),
                    { okLabel: move ? "Move" : "Copy" },
                );
                if (!confirmed) return;
                const conflictSources = await invoke("transfer_conflicts", {
                    sources: entries.map((entry) => entry.path),
                    targetDir: target.localPath,
                });
                const byPath = new Map(entries.map((entry) => [entry.path, entry]));
                const conflicts = (conflictSources || [])
                    .map((sourcePath) => {
                        const entry = byPath.get(sourcePath);
                        return entry
                            ? { name: entry.name, sourcePath, targetPath: joinLocal(target.localPath, entry.name) }
                            : null;
                    })
                    .filter(Boolean);
                let decision = { skipPaths: [], overwritePaths: [], overwriteAll: false };
                if (conflicts.length) {
                    decision = await this.askOverwriteConflicts(conflicts);
                    if (!decision) return;
                }
                const command = move ? "move_entries" : "copy_entries";
                this.showProgress(move ? "Moving" : "Copying", "Preparing transfer ...");
                const result = await invoke(command, {
                    sources: entries.map((entry) => entry.path),
                    targetDir: target.localPath,
                    overwrite: decision.overwriteAll,
                    overwritePaths: decision.overwritePaths,
                    skipPaths: decision.skipPaths,
                });
                this.closeProgress();
                if (result.errors?.length) {
                    await showError("Some items could not be transferred", result.errors.join("\n"));
                } else {
                    source.clearMarks({ silent: true });
                }
                this.setStatus(`${result.completed} item(s) ${move ? "moved" : "copied"}${result.skipped ? `, ${result.skipped} skipped` : ""}.`);
            }
            this.playSuccessSound();
            await target.refresh();
            await source.refresh();
            this.updateRemoteUi();
        } catch (error) {
            this.closeProgress();
            this.reportError(move ? "Move failed" : "Copy failed", error);
        }
    }

    async extractArchiveEntries(source, destination, entries, verb = "Extracting") {
        const extractable = entries.filter((entry) => !entry.parent);
        const conflicts = [];
        for (const entry of extractable) {
            if (await invoke("path_exists", { path: joinLocal(destination, entry.name) })) {
                conflicts.push({ name: entry.name, sourcePath: entry.path, targetPath: joinLocal(destination, entry.name) });
            }
        }
        let activeEntries = extractable;
        if (conflicts.length) {
            const decision = await this.askOverwriteConflicts(conflicts);
            if (!decision) return;
            const skipped = new Set(decision.skipPaths);
            activeEntries = extractable.filter((entry) => !skipped.has(entry.path));
            if (!activeEntries.length) {
                this.setStatus("Nothing extracted — all conflicting items were skipped.");
                return;
            }
        }
        this.showProgress(`${verb} archive items`, `Extracting ${activeEntries.length} item(s) ...`);
        const payload = {
            sessionId: source.archive.sessionId,
            entries: activeEntries.map((entry) => entry.path),
            destination,
            replace: false,
        };
        try {
            const count = await invoke("archive_extract_entries", payload);
            this.closeProgress();
            this.setStatus(`${count} archive item(s) extracted to ${destination}.`);
        } catch (error) {
            this.closeProgress();
            if (String(error).includes("already exists")) {
                const confirmed = await showConfirm(
                    "Overwrite existing items",
                    "Some items already exist at the destination. Overwrite them?",
                    { danger: true, okLabel: "Overwrite" },
                );
                if (!confirmed) return;
                this.showProgress(`${verb} archive items`, "Extracting ...");
                try {
                    const count = await invoke("archive_extract_entries", { ...payload, replace: true });
                    this.closeProgress();
                    this.setStatus(`${count} archive item(s) extracted to ${destination}.`);
                } catch (retryError) {
                    this.closeProgress();
                    throw retryError;
                }
            } else {
                throw error;
            }
        }
        source.clearMarks({ silent: true });
        this.playSuccessSound();
        await this.otherPane(source).refresh();
    }

    async deleteSelected() {
        const pane = this.activePane;
        const entries = pane.selectedEntries();
        if (!entries.length) {
            this.setStatus("Select one or more items to delete.");
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus("Archive items are read-only.");
            return;
        }
        try {
            if (pane.mode === "remote") {
                const confirmed = await showListConfirm(
                    "Delete remote items",
                    `${entries.length} remote item(s) will be deleted permanently. This cannot be undone. Continue?`,
                    entries.map((entry) => entry.name),
                    { danger: true, okLabel: "Delete permanently" },
                );
                if (!confirmed) return;
                this.showProgress("Deleting remote items", "Deleting ...");
                const count = await invoke("remote_delete", { paths: entries.map((entry) => entry.path) });
                this.closeProgress();
                pane.clearMarks({ silent: true });
                this.setStatus(`${count} remote item(s) deleted.`);
            } else {
                const confirmed = await showListConfirm(
                    "Delete items",
                    `${entries.length} item(s) will be moved to the Windows Recycle Bin. Continue?`,
                    entries.map((entry) => entry.name),
                    { okLabel: "Delete" },
                );
                if (!confirmed) return;
                const count = await invoke("delete_to_trash", { paths: entries.map((entry) => entry.path) });
                pane.clearMarks({ silent: true });
                this.setStatus(`${count} item(s) moved to the Recycle Bin.`);
            }
            this.playSuccessSound();
            await pane.refresh();
        } catch (error) {
            this.closeProgress();
            this.reportError("Delete failed", error);
        }
    }

    async createFolder() {
        const pane = this.activePane;
        if (pane.mode === "archive") {
            this.setStatus("Archive panels are read-only.");
            return;
        }
        const name = await promptText("New folder", "Folder name:", "New folder");
        if (name === null) return;
        const trimmed = name.trim();
        if (!trimmed) return;
        try {
            if (pane.mode === "remote") {
                await invoke("remote_mkdir", { parent: pane.remoteDir, name: trimmed });
            } else {
                await invoke("create_folder", { parent: pane.localPath, name: trimmed });
            }
            this.playSuccessSound();
            await pane.refresh({ focusName: trimmed });
            this.setStatus(`Folder "${trimmed}" created.`);
        } catch (error) {
            this.reportError("Folder could not be created", error);
        }
    }

    async renameSelected() {
        const pane = this.activePane;
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus("Select an item to rename.");
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus("Archive items are read-only.");
            return;
        }
        const name = await promptText("Rename item", "New name:", entry.name);
        if (name === null) return;
        const trimmed = name.trim();
        if (!trimmed || trimmed === entry.name) return;
        try {
            if (pane.mode === "remote") {
                await invoke("remote_rename", { path: entry.path, newName: trimmed });
            } else {
                await invoke("rename_path", { path: entry.path, newName: trimmed });
            }
            this.playSuccessSound();
            await pane.refresh({ focusName: trimmed });
            this.setStatus(`Renamed to "${trimmed}".`);
        } catch (error) {
            this.reportError("Rename failed", error);
        }
    }

    async showProperties() {
        const pane = this.activePane;
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus("Select an item to show its properties.");
            return;
        }
        try {
            let rows;
            if (pane.mode === "local") {
                const info = await invoke("properties", { path: entry.path });
                rows = [
                    ["Name", info.name],
                    ["Path", info.path],
                    ["Type", info.directory ? "Folder" : "File"],
                    ["Size", info.directory ? `${formatSize(info.size)} (contents)` : `${formatSize(info.size)} (${info.size.toLocaleString()} bytes)`],
                    ["Modified", info.modified],
                    ["Attributes", [info.readonly ? "Read-only" : "", info.hidden ? "Hidden" : ""].filter(Boolean).join(", ") || "—"],
                ];
            } else {
                rows = [
                    ["Name", entry.name],
                    ["Path", entry.path],
                    ["Type", entry.directory ? "Folder" : "File"],
                    ["Size", entry.directory ? "—" : `${formatSize(entry.size)} (${Number(entry.size || 0).toLocaleString()} bytes)`],
                    ["Modified", entry.modified || "—"],
                    ["Source", pane.mode === "remote" ? "Remote" : `Archive: ${pane.archive?.root}`],
                ];
            }
            const body = `<table class="grid-table">${rows
                .map(([label, value]) => `<tr><th style="width:110px">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`)
                .join("")}</table>`;
            await openModal({
                title: "Properties",
                body,
                buttons: [{ label: "Close", value: true, primary: true }],
                width: "560px",
            });
        } catch (error) {
            this.reportError("Properties could not be read", error);
        }
    }

    async showFindDialog() {
        const pane = this.activePane;
        if (pane.mode !== "local") {
            this.setStatus("Find files is available in local panels only.");
            return;
        }
        const body = `
            <label>Search in</label>
            <input type="text" id="find-root" value="${escapeHtml(pane.localPath)}" />
            <label>Name mask (* and ? supported)</label>
            <input type="text" id="find-mask" value="*" />
            <label>Contains text (optional)</label>
            <input type="text" id="find-text" />
            <div class="checkbox-row"><input type="checkbox" id="find-recursive" checked /><label for="find-recursive">Include subdirectories</label></div>
            <div class="checkbox-row"><input type="checkbox" id="find-dirs" /><label for="find-dirs">Include folders</label></div>
            <div class="progress-label" id="find-progress"></div>
            <table class="grid-table" id="find-results"><thead><tr><th>Name</th><th>Folder</th><th class="numeric">Size</th></tr></thead><tbody></tbody></table>`;
        this.searchProgressElement = null;
        await openModal({
            title: "Find files",
            body,
            width: "760px",
            buttons: [
                { label: "Find", value: "find", primary: true, keepOpen: true },
                { label: "Stop", value: "stop", secondary: true, keepOpen: true },
                { label: "Close", value: "close", cancel: true },
            ],
            onMount: (dialog, close) => {
                this.searchProgressElement = dialog.querySelector("#find-progress");
                const resultsBody = dialog.querySelector("#find-results tbody");
                let searchId = null;
                let lastResults = [];
                const run = async () => {
                    const root = dialog.querySelector("#find-root").value.trim();
                    const mask = dialog.querySelector("#find-mask").value.trim() || "*";
                    const text = dialog.querySelector("#find-text").value;
                    const recursive = dialog.querySelector("#find-recursive").checked;
                    const includeDirectories = dialog.querySelector("#find-dirs").checked;
                    if (!root) {
                        dialog.querySelector("#find-progress").textContent = "Choose a search folder.";
                        return;
                    }
                    searchId = `search-${currentTimestamp()}-${Math.random().toString(36).slice(2)}`;
                    this.searchState = { id: searchId };
                    dialog.querySelector("#find-progress").textContent = "Searching ...";
                    resultsBody.innerHTML = "";
                    try {
                        const results = await invoke("search", {
                            searchId,
                            root,
                            nameMask: mask,
                            text,
                            recursive,
                            includeDirectories,
                        });
                        lastResults = results;
                        if (!results.length) {
                            resultsBody.innerHTML = '<tr><td colspan="3">No matches.</td></tr>';
                        } else {
                            resultsBody.innerHTML = results
                                .slice(0, 2000)
                                .map((item) => `
                                    <tr data-path="${escapeHtml(item.path)}" data-parent="${escapeHtml(item.parent)}">
                                        <td>${escapeHtml(item.name)}</td>
                                        <td>${escapeHtml(item.parent)}</td>
                                        <td class="numeric">${item.directory ? "<DIR>" : formatSize(item.size)}</td>
                                    </tr>`)
                                .join("");
                        }
                        dialog.querySelector("#find-progress").textContent = `${results.length} match(es)${results.length > 2000 ? " (showing first 2000)" : ""}.`;
                    } catch (error) {
                        dialog.querySelector("#find-progress").textContent = `Search failed: ${error}`;
                    } finally {
                        this.searchState = null;
                    }
                };
                dialog.querySelector('[data-value="find"]').addEventListener("click", run);
                dialog.querySelector('[data-value="stop"]').addEventListener("click", () => {
                    if (this.searchState) {
                        invoke("search_cancel", { searchId: this.searchState.id }).catch(() => {});
                        dialog.querySelector("#find-progress").textContent = "Stopping ...";
                    }
                });
                const goTo = (row) => {
                    if (!row) return;
                    const parent = row.dataset.parent;
                    const path = row.dataset.path;
                    const current = this.activePane;
                    if (current.mode === "local") {
                        close();
                        current.navigate(parent, { focusPath: path, focusName: basename(path) });
                    }
                };
                resultsBody.addEventListener("dblclick", (event) => {
                    goTo(event.target.closest("tr[data-path]"));
                });
                dialog.querySelector("#find-mask").addEventListener("keydown", (event) => {
                    if (event.key === "Enter") run();
                });
                dialog.querySelector("#find-text").addEventListener("keydown", (event) => {
                    if (event.key === "Enter") run();
                });
                setTimeout(() => dialog.querySelector("#find-mask").focus(), 0);
                dialog.addEventListener("close", () => {
                    this.searchProgressElement = null;
                    this.searchState = null;
                }, { once: true });
            },
        });
        this.searchProgressElement = null;
    }

    async showMultiRename() {
        const pane = this.activePane;
        if (pane.mode !== "local") {
            this.setStatus("Multi-rename is available for local files only.");
            return;
        }
        const sources = pane.selectedPaths();
        if (!sources.length) {
            this.setStatus("Select one or more items to rename.");
            return;
        }
        const body = `
            <p class="hint">Tokens: [N] name, [E] extension, [C] counter, [C:3] padded counter. ${sources.length} item(s) selected.</p>
            <label>Rename mask</label>
            <input type="text" id="mr-mask" value="[N].[E]" />
            <div class="row">
                <div><label>Search</label><input type="text" id="mr-search" /></div>
                <div><label>Replace with</label><input type="text" id="mr-replace" /></div>
                <div class="fixed"><label>Counter start</label><input type="number" id="mr-counter" value="1" style="width:90px" /></div>
            </div>
            <label>Preview</label>
            <table class="grid-table" id="mr-preview"><thead><tr><th>Old name</th><th>New name</th></tr></thead><tbody></tbody></table>
            <div class="progress-label" id="mr-error"></div>`;
        await openModal({
            title: "Multi-rename",
            body,
            width: "720px",
            buttons: [
                { label: "Rename", value: "apply", primary: true, keepOpen: true },
                { label: "Cancel", value: "cancel", cancel: true },
            ],
            onMount: (dialog, close) => {
                const mask = dialog.querySelector("#mr-mask");
                const search = dialog.querySelector("#mr-search");
                const replacement = dialog.querySelector("#mr-replace");
                const counter = dialog.querySelector("#mr-counter");
                const tbody = dialog.querySelector("#mr-preview tbody");
                const errorLabel = dialog.querySelector("#mr-error");
                let latest = [];
                // Jede Eingabe startet sofort eine neue Vorschau-Berechnung.
                // requestId verwirft veraltete Antworten: Bei schnellem Tippen
                // kann eine ältere invoke()-Antwort später eintreffen und sonst
                // den alten Namen über den neuen Zustand schreiben.
                let requestId = 0;
                const update = async () => {
                    const currentRequest = ++requestId;
                    errorLabel.textContent = "";
                    try {
                        const pairs = await invoke("multirename_preview", {
                            sources,
                            mask: mask.value,
                            search: search.value,
                            replacement: replacement.value,
                            counterStart: Number(counter.value) || 1,
                        });
                        if (currentRequest !== requestId) return;
                        latest = pairs;
                        tbody.innerHTML = latest
                            .map((pair) => `<tr><td>${escapeHtml(pair.sourceName)}</td><td>${escapeHtml(pair.targetName)}</td></tr>`)
                            .join("");
                    } catch (error) {
                        if (currentRequest !== requestId) return;
                        latest = [];
                        tbody.innerHTML = "";
                        errorLabel.textContent = String(error);
                    }
                };
                [mask, search, replacement, counter].forEach((input) => input.addEventListener("input", update));
                update();
                dialog.querySelector('[data-value="apply"]').addEventListener("click", async () => {
                    if (!latest.length) {
                        errorLabel.textContent = "Nothing to rename.";
                        return;
                    }
                    try {
                        const count = await invoke("multirename_apply", { sources, renames: latest });
                        close();
                        this.setStatus(`${count} item(s) renamed.`);
                        this.playSuccessSound();
                        await pane.refresh();
                    } catch (error) {
                        errorLabel.textContent = String(error);
                    }
                });
                setTimeout(() => mask.focus(), 0);
            },
        });
    }

    async packZip() {
        const pane = this.activePane;
        if (pane.mode !== "local") {
            this.setStatus("ZIP archives can only be created from local files.");
            return;
        }
        const sources = pane.selectedPaths();
        if (!sources.length) {
            this.setStatus("Select files or folders to pack.");
            return;
        }
        try {
            const suggested = `${basename(pane.localPath) || "archive"}.zip`;
            const output = await invoke("save_file", {
                title: "Create ZIP archive",
                fileName: suggested,
                defaultPath: pane.localPath,
            });
            if (!output) return;
            this.showProgress("Creating ZIP archive", "Compressing ...");
            const count = await invoke("archive_create_zip", { sources, output });
            this.closeProgress();
            this.setStatus(`ZIP archive created with ${count} file(s).`);
            this.playSuccessSound();
            const target = this.otherPane(pane);
            if (target.mode === "local" && driveOf(target.localPath) === driveOf(output)) {
                await target.refresh({ focusPath: output });
            }
            await pane.refresh({ focusPath: output });
        } catch (error) {
            this.closeProgress();
            this.reportError("ZIP creation failed", error);
        }
    }

    async extractSelected() {
        const pane = this.activePane;
        if (pane.mode === "archive") {
            const entries = pane.selectedEntries();
            if (!entries.length) {
                this.setStatus("Select one or more archive items first.");
                return;
            }
            const other = this.otherPane(pane);
            let destination = other.mode === "local" ? other.localPath : null;
            if (!destination) {
                destination = await invoke("pick_folder", {
                    title: "Choose extraction destination",
                    defaultPath: this.settings.directories.left || null,
                });
            }
            if (!destination) return;
            try {
                await this.extractArchiveEntries(pane, destination, entries);
            } catch (error) {
                this.reportError("Extraction failed", error);
            }
            return;
        }
        if (pane.mode !== "local") {
            this.setStatus("Extraction is available for local ZIP files and archive panels.");
            return;
        }
        const entries = pane.selectedEntries();
        if (entries.length !== 1 || !entries[0].name.toLowerCase().endsWith(".zip")) {
            this.setStatus("Select exactly one .zip file to extract.");
            return;
        }
        try {
            const other = this.otherPane(pane);
            const destination = await invoke("pick_folder", {
                title: "Choose extraction destination",
                defaultPath: other.mode === "local" ? other.localPath : pane.localPath,
            });
            if (!destination) return;
            this.showProgress("Extracting ZIP archive", "Extracting ...");
            const count = await invoke("archive_extract_zip", { path: entries[0].path, destination });
            this.closeProgress();
            this.setStatus(`${count} file(s) extracted to ${destination}.`);
            this.playSuccessSound();
            if (other.mode === "local") await other.refresh();
        } catch (error) {
            this.closeProgress();
            this.reportError("Extraction failed", error);
        }
    }

    // Side-by-side line diff. The backend aligns the lines, so an inserted or
    // replaced line only marks that row; following identical lines stay equal.
    async loadTextDiff(container, leftPath, rightPath) {
        try {
            const pair = await invoke("read_text_pair", { left: leftPath, right: rightPath });
            container.innerHTML = this.renderTextDiff(pair);
            container.scrollIntoView({ behavior: "smooth", block: "nearest" });
        } catch (error) {
            container.innerHTML = `<p class="dialog-error">${escapeHtml(String(error))}</p>`;
        }
    }

    renderTextDiff(pair) {
        const rows = pair.rows || [];
        const number = (index) => (index == null ? "" : String(index + 1).padStart(4, " "));
        const column = (side) => rows.map((row) => {
            const index = side === "left" ? row.leftIndex : row.rightIndex;
            const changed = row.kind === "changed"
                || (side === "left" ? row.kind === "removed" : row.kind === "added");
            const placeholder = index == null;
            const source = side === "left" ? pair.leftLines : pair.rightLines;
            const text = placeholder ? "" : (source[index] ?? "");
            const classes = ["diff-line"];
            if (changed) classes.push("changed");
            if (placeholder) classes.push("placeholder");
            return `<span class="${classes.join(" ")}"><span class="line-number">${number(index)}</span>${escapeHtml(text)}</span>`;
        }).join("");
        const summary = rows.some((row) => row.kind !== "same")
            ? `${pair.added} line(s) added, ${pair.removed} removed, ${pair.changed} changed`
            : "No line-level differences (line endings may differ).";
        return `<p class="hint">Left ↔ Right: ${summary}</p>
            <div class="diff-view"><pre>${column("left")}</pre><pre>${column("right")}</pre></div>`;
    }

    async showFileSync() {
        if (this.leftPane.mode !== "local" || this.rightPane.mode !== "local") {
            this.setStatus("Content comparison requires two local folders.");
            return;
        }
        const leftRoot = this.leftPane.localPath;
        const rightRoot = this.rightPane.localPath;
        this.showProgress("File Sync", "Comparing files byte by byte ...");
        try {
            const [leftFiles, rightFiles] = await Promise.all([
                invoke("scan_local_files", { root: leftRoot }),
                invoke("scan_local_files", { root: rightRoot }),
            ]);
            const leftMap = new Map(leftFiles.filter((file) => !file.directory).map((file) => [file.relative.toLowerCase(), file]));
            const rightMap = new Map(rightFiles.filter((file) => !file.directory).map((file) => [file.relative.toLowerCase(), file]));
            const keys = Array.from(new Set([...leftMap.keys(), ...rightMap.keys()])).sort();
            const rows = [];
            for (const key of keys) {
                const left = leftMap.get(key);
                const right = rightMap.get(key);
                const relative = (left || right).relative;
                let state;
                if (!left) state = "Right only";
                else if (!right) state = "Left only";
                else if (left.size !== right.size) state = "Different content";
                else {
                    const equal = await invoke("files_equal", { left: left.localPath, right: right.localPath });
                    state = equal ? "Identical" : "Different content";
                }
                rows.push({ relative, state, leftPath: left?.localPath || null, rightPath: right?.localPath || null });
            }
            this.closeProgress();
            const counts = rows.reduce((accumulator, row) => {
                accumulator[row.state] = (accumulator[row.state] || 0) + 1;
                return accumulator;
            }, {});
            const classFor = (state) => {
                if (state === "Identical") return "state-identical";
                if (state.startsWith("Different")) return "state-different";
                return "state-left";
            };
            const body = `
                <p class="hint">Left: ${escapeHtml(leftRoot)}<br />Right: ${escapeHtml(rightRoot)}</p>
                <p>Identical: ${counts["Identical"] || 0} | Different: ${counts["Different content"] || 0} | Left only: ${counts["Left only"] || 0} | Right only: ${counts["Right only"] || 0}</p>
                <table class="grid-table" id="file-sync-table">
                    <thead><tr><th>Relative path</th><th>Result</th></tr></thead>
                    <tbody>${rows.map((row, index) => `<tr data-index="${index}"><td>${escapeHtml(row.relative)}</td><td class="${classFor(row.state)}">${escapeHtml(row.state)}</td></tr>`).join("")}</tbody>
                </table>
                <p class="hint">Double-click a row with different content to inspect the text difference.</p>
                <div id="file-sync-diff"></div>`;
            await openModal({
                title: "File Sync",
                body,
                width: "860px",
                buttons: [{ label: "Close", value: true, primary: true }],
                onMount: (dialog) => {
                    const diffContainer = dialog.querySelector("#file-sync-diff");
                    dialog.querySelector("#file-sync-table").addEventListener("dblclick", async (event) => {
                        const rowElement = event.target.closest("tr[data-index]");
                        if (!rowElement) return;
                        const row = rows[Number(rowElement.dataset.index)];
                        if (!row || row.state !== "Different content" || !row.leftPath || !row.rightPath) return;
                        await this.loadTextDiff(diffContainer, row.leftPath, row.rightPath);
                    });
                },
            });
            this.setStatus(`Content comparison complete: ${rows.length} items.`);
        } catch (error) {
            this.closeProgress();
            this.reportError("File comparison failed", error);
        }
    }

    async scanLocal(root) {
        return invoke("scan_local_files", { root });
    }

    async showDirectorySync() {
        const left = this.leftPane;
        const right = this.rightPane;
        const localCount = [left, right].filter((pane) => pane.mode === "local").length;
        const remote = this.remotePane();
        if (localCount === 2) {
            await this.showLocalDirectorySync();
        } else if (localCount === 1 && remote) {
            await this.showRemoteDirectorySync(left.mode === "local" ? left : right, remote);
        } else {
            this.setStatus("One pane must be local and the other connected to a remote server, or both must be local.");
        }
    }

    async showLocalDirectorySync() {
        const leftRoot = this.leftPane.localPath;
        const rightRoot = this.rightPane.localPath;
        this.showProgress("Directory Sync", "Scanning folders ...");
        let leftFiles;
        let rightFiles;
        try {
            [leftFiles, rightFiles] = await Promise.all([this.scanLocal(leftRoot), this.scanLocal(rightRoot)]);
        } catch (error) {
            this.closeProgress();
            this.reportError("Directory scan failed", error);
            return;
        }
        this.closeProgress();

        const rows = this.buildSyncRows(leftFiles, rightFiles, false);
        const rowHtml = rows.map((row, index) => this.syncRowHtml(row, index, "local")).join("");
        const body = `
            <p class="hint">Left: ${escapeHtml(leftRoot)}<br />Right: ${escapeHtml(rightRoot)}</p>
            <div class="row">
                <div class="fixed"><label>Direction</label>
                    <select id="sync-direction">
                        <option value="ltr">Left → Right</option>
                        <option value="rtl">Right → Left</option>
                    </select>
                </div>
                <div class="fixed"><label>Options</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-subdirs" checked /><label for="sync-subdirs">Subdirectories</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-empty" checked /><label for="sync-empty">Empty folders</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-ignore-date" /><label for="sync-ignore-date">Ignore date/time</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-content" /><label for="sync-content">Compare contents</label></div>
                </div>
            </div>
            <p id="sync-summary" class="hint"></p>
            <div style="max-height:45vh;overflow:auto">
                <table class="grid-table" id="sync-table">
                    <thead><tr><th>Transfer</th><th>Relative path</th><th>Comparison</th><th>Left</th><th>Right</th><th>Direction</th></tr></thead>
                    <tbody>${rowHtml}</tbody>
                </table>
            </div>
            <p class="hint">Double-click a file that exists on both sides to inspect its line differences.</p>
            <div id="sync-diff"></div>`;
        await openModal({
            title: "Compare / synchronize directories",
            body,
            width: "980px",
            buttons: [
                { label: "Select all", value: "all", secondary: true, keepOpen: true, mnemonic: "a" },
                { label: "Select none", value: "none", secondary: true, keepOpen: true, mnemonic: "n" },
                { spacer: true },
                { label: "Synchronize", value: "sync", primary: true, keepOpen: true, mnemonic: "s" },
                { label: "Close", value: "close", cancel: true },
            ],
            onMount: (dialog, close) => {
                const summary = dialog.querySelector("#sync-summary");
                const tbody = dialog.querySelector("#sync-table tbody");
                const directionSelect = dialog.querySelector("#sync-direction");
                const subdirs = dialog.querySelector("#sync-subdirs");
                const emptyDirs = dialog.querySelector("#sync-empty");
                const ignoreDates = dialog.querySelector("#sync-ignore-date");
                const compareContent = dialog.querySelector("#sync-content");

                const update = () => {
                    const direction = directionSelect.value;
                    for (const row of rows) {
                        row.direction = direction;
                    }
                    this.recomputeSyncRows(rows, ignoreDates.checked);
                    tbody.innerHTML = rows
                        .filter((row) => (subdirs.checked || !row.relative.includes("/")) && (emptyDirs.checked || !row.directory))
                        .map((row) => {
                            row.available = this.rowAvailable(row, direction);
                            return this.syncRowHtml(row, rows.indexOf(row), "local", true);
                        })
                        .join("");
                    const visible = rows.filter((row) => (subdirs.checked || !row.relative.includes("/")) && (emptyDirs.checked || !row.directory));
                    const differences = visible.filter((row) => row.state !== "Identical").length;
                    const selected = visible.filter((row) => row.available && row.selected).length;
                    summary.textContent = `${visible.length} items | ${differences} differences | ${selected} selected for transfer`;
                };

                tbody.addEventListener("change", (event) => {
                    const target = event.target;
                    const rowElement = target.closest("tr[data-index]");
                    if (!rowElement) return;
                    const row = rows[Number(rowElement.dataset.index)];
                    if (!row) return;
                    if (target.classList.contains("sync-select")) {
                        row.selected = target.checked;
                    } else if (target.classList.contains("sync-row-direction")) {
                        row.direction = target.value;
                        row.available = this.rowAvailable(row, row.direction);
                    }
                    update();
                });
                // Doppelklick auf eine beidseitig vorhandene Datei zeigt den
                // zeilenweisen Diff; Eingabefelder/Selects bleiben unberührt.
                dialog.querySelector("#sync-table").addEventListener("dblclick", async (event) => {
                    if (event.target.closest("input, select")) return;
                    const rowElement = event.target.closest("tr[data-index]");
                    if (!rowElement) return;
                    const row = rows[Number(rowElement.dataset.index)];
                    if (!row || row.directory) return;
                    const leftPath = row.left && row.left.localPath;
                    const rightPath = row.right && row.right.localPath;
                    if (!leftPath || !rightPath) return;
                    await this.loadTextDiff(dialog.querySelector("#sync-diff"), leftPath, rightPath);
                });
                directionSelect.addEventListener("change", update);
                [subdirs, emptyDirs, ignoreDates].forEach((input) => input.addEventListener("change", update));
                compareContent.addEventListener("change", async () => {
                    if (!compareContent.checked) return;
                    summary.textContent = "Comparing contents ...";
                    for (const row of rows) {
                        if (row.left && row.right && !row.directory && row.left.size === row.right.size) {
                            try {
                                const equal = await invoke("files_equal", {
                                    left: row.left.localPath,
                                    right: row.right.localPath,
                                });
                                row.state = equal ? "Identical" : "Different (content)";
                            } catch {
                                /* keep previous state */
                            }
                        }
                    }
                    update();
                });
                dialog.querySelector('[data-value="all"]').addEventListener("click", () => {
                    rows.forEach((row) => {
                        if (row.available) row.selected = true;
                    });
                    update();
                });
                dialog.querySelector('[data-value="none"]').addEventListener("click", () => {
                    rows.forEach((row) => {
                        row.selected = false;
                    });
                    update();
                });
                dialog.querySelector('[data-value="sync"]').addEventListener("click", async () => {
                    const selected = rows.filter(
                        (row) => row.available && row.selected && row.direction !== "none",
                    );
                    if (!selected.length) {
                        summary.textContent = "No transferable items selected.";
                        return;
                    }
                    if (!(await showConfirm(
                        "Synchronize directories",
                        `${selected.length} item(s) will be copied. Existing destination files are overwritten. Continue?`,
                        { okLabel: "Synchronize" },
                    ))) {
                        return;
                    }
                    try {
                        const groups = { ltr: [], rtl: [] };
                        for (const row of selected) {
                            const direction = row.direction || directionSelect.value;
                            groups[direction === "rtl" ? "rtl" : "ltr"].push({
                                relative: row.relative,
                                directory: row.directory,
                            });
                        }
                        let count = 0;
                        for (const [direction, selections] of Object.entries(groups)) {
                            if (!selections.length) continue;
                            count += await invoke("sync_copy_local", {
                                leftRoot,
                                rightRoot,
                                selections,
                                leftToRight: direction === "ltr",
                            });
                        }
                        close();
                        this.setStatus(`${count} item(s) synchronized.`);
                        this.playSuccessSound();
                        await this.leftPane.refresh();
                        await this.rightPane.refresh();
                    } catch (error) {
                        summary.textContent = `Synchronization failed: ${error}`;
                    }
                });
                update();
            },
        });
    }

    buildSyncRows(leftFiles, rightFiles, remoteMode) {
        const leftMap = new Map(leftFiles.map((file) => [file.relative.toLowerCase(), file]));
        const rightMap = new Map(rightFiles.map((file) => [file.relative.toLowerCase(), file]));
        const keys = Array.from(new Set([...leftMap.keys(), ...rightMap.keys()])).sort();
        const rows = [];
        for (const key of keys) {
            const left = leftMap.get(key);
            const right = rightMap.get(key);
            const relative = (left || right).relative;
            const directory = Boolean((left && left.directory) || (right && right.directory));
            let state;
            if (!left) state = remoteMode ? "FTP only" : "Right only";
            else if (!right) state = remoteMode ? "Local only" : "Left only";
            else if (directory) state = "Identical";
            else if (left.size !== right.size) state = "Different (size)";
            else {
                const delta = Math.abs((left.modifiedMs || 0) - (right.modifiedMs || 0));
                state = delta > (remoteMode ? 120000 : 2000) ? (remoteMode ? "Check (date)" : "Different (date)") : "Identical";
            }
            rows.push({
                relative,
                directory,
                state,
                left: left || null,
                right: right || null,
                selected: state !== "Identical",
                available: state !== "Identical",
                direction: "ltr",
            });
        }
        return rows;
    }

    recomputeSyncRows(rows, ignoreDates) {
        for (const row of rows) {
            if (row.left && row.right && !row.directory) {
                if (row.left.size !== row.right.size) {
                    row.state = "Different (size)";
                } else if (ignoreDates || row.state === "Different (content)") {
                    row.state = row.state === "Different (content)" ? row.state : "Identical";
                } else {
                    const delta = Math.abs((row.left.modifiedMs || 0) - (row.right.modifiedMs || 0));
                    row.state = delta > 2000 ? "Different (date)" : "Identical";
                }
            }
        }
    }

    rowAvailable(row, direction) {
        const effective = row.direction || direction || "ltr";
        if (effective === "none") return false;
        const differs = row.state !== "Identical";
        if (effective === "rtl") return Boolean(row.right) && differs;
        return Boolean(row.left) && differs;
    }

    syncRowHtml(row, index, mode, editable = false) {
        const stateClass = row.state === "Identical"
            ? "state-identical"
            : row.state.startsWith("Different") || row.state.startsWith("Check")
              ? "state-different"
              : "state-left";
        const leftSize = row.left ? (row.directory ? "folder" : formatSize(row.left.size)) : "";
        const rightSize = row.right ? (row.directory ? "folder" : formatSize(row.right.size)) : "";
        const direction = row.direction || "ltr";
        const directionCell = editable
            ? `<select class="sync-row-direction" style="width:110px">
                    <option value="none" ${direction === "none" ? "selected" : ""}>None</option>
                    <option value="ltr" ${direction === "ltr" ? "selected" : ""}>Left → Right</option>
                    <option value="rtl" ${direction === "rtl" ? "selected" : ""}>Right → Left</option>
               </select>`
            : direction === "rtl" ? "Right → Left" : mode === "remote" ? "Local → FTP" : "Left → Right";
        return `<tr data-index="${index}">
            <td><input type="checkbox" class="sync-select" ${row.selected && row.available ? "checked" : ""} ${row.available ? "" : "disabled"} /></td>
            <td>${escapeHtml(row.relative)}</td>
            <td class="${stateClass}">${escapeHtml(row.state)}</td>
            <td class="numeric">${escapeHtml(leftSize)}</td>
            <td class="numeric">${escapeHtml(rightSize)}</td>
            <td>${directionCell}</td>
        </tr>`;
    }

    async showRemoteDirectorySync(localPane, remotePane) {
        const localRoot = localPane.localPath;
        const remoteRoot = remotePane.remoteDir;
        this.showProgress("Directory Sync", "Scanning local and remote folders ...");
        let localFiles;
        let remoteFiles;
        try {
            [localFiles, remoteFiles] = await Promise.all([
                this.scanLocal(localRoot),
                invoke("remote_scan", { root: remoteRoot }),
            ]);
        } catch (error) {
            this.closeProgress();
            this.reportError("Directory scan failed", error);
            return;
        }
        this.closeProgress();
        const rows = this.buildSyncRows(localFiles, remoteFiles, true);
        const body = `
            <p class="hint">Local: ${escapeHtml(localRoot)}<br />Remote: ${escapeHtml(remoteRoot)}</p>
            <div class="row">
                <div class="fixed"><label>Direction</label>
                    <select id="rsync-direction">
                        <option value="upload">Local → Remote</option>
                        <option value="download">Remote → Local</option>
                    </select>
                </div>
                <div class="fixed"><label>Options</label>
                    <div class="checkbox-row"><input type="checkbox" id="rsync-subdirs" checked /><label for="rsync-subdirs">Subdirectories</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="rsync-empty" checked /><label for="rsync-empty">Empty folders</label></div>
                </div>
            </div>
            <p id="rsync-summary" class="hint"></p>
            <div style="max-height:45vh;overflow:auto">
                <table class="grid-table" id="rsync-table">
                    <thead><tr><th>Transfer</th><th>Relative path</th><th>Comparison</th><th>Local</th><th>Remote</th><th>Direction</th></tr></thead>
                    <tbody></tbody>
                </table>
            </div>`;
        await openModal({
            title: "Directory Sync (local ↔ remote)",
            body,
            width: "960px",
            buttons: [
                { label: "Select all", value: "all", secondary: true, keepOpen: true, mnemonic: "a" },
                { label: "Select none", value: "none", secondary: true, keepOpen: true, mnemonic: "n" },
                { spacer: true },
                { label: "Synchronize", value: "sync", primary: true, keepOpen: true, mnemonic: "s" },
                { label: "Close", value: "close", cancel: true },
            ],
            onMount: (dialog, close) => {
                const summary = dialog.querySelector("#rsync-summary");
                const tbody = dialog.querySelector("#rsync-table tbody");
                const directionSelect = dialog.querySelector("#rsync-direction");
                const subdirs = dialog.querySelector("#rsync-subdirs");
                const emptyDirs = dialog.querySelector("#rsync-empty");

                const update = () => {
                    const upload = directionSelect.value === "upload";
                    for (const row of rows) {
                        row.available = upload
                            ? Boolean(row.left) && row.state !== "Identical"
                            : Boolean(row.right) && row.state !== "Identical";
                        if (!row.available) row.selected = false;
                    }
                    tbody.innerHTML = rows
                        .filter((row) => (subdirs.checked || !row.relative.includes("/")) && (emptyDirs.checked || !row.directory))
                        .map((row) => this.syncRowHtml(row, rows.indexOf(row), "remote", false))
                        .join("");
                    const visible = rows.filter((row) => subdirs.checked || !row.relative.includes("/"));
                    const differences = visible.filter((row) => row.state !== "Identical").length;
                    const selected = visible.filter((row) => row.available && row.selected).length;
                    summary.textContent = `${visible.length} items | ${differences} differences | ${selected} selected for transfer`;
                };
                tbody.addEventListener("change", (event) => {
                    if (!event.target.classList.contains("sync-select")) return;
                    const rowElement = event.target.closest("tr[data-index]");
                    const row = rows[Number(rowElement?.dataset.index)];
                    if (row) row.selected = event.target.checked;
                    update();
                });
                directionSelect.addEventListener("change", update);
                [subdirs, emptyDirs].forEach((input) => input.addEventListener("change", update));
                dialog.querySelector('[data-value="all"]').addEventListener("click", () => {
                    rows.forEach((row) => {
                        if (row.available) row.selected = true;
                    });
                    update();
                });
                dialog.querySelector('[data-value="none"]').addEventListener("click", () => {
                    rows.forEach((row) => {
                        row.selected = false;
                    });
                    update();
                });
                dialog.querySelector('[data-value="sync"]').addEventListener("click", async () => {
                    const upload = directionSelect.value === "upload";
                    const selected = rows.filter((row) => row.available && row.selected);
                    if (!selected.length) {
                        summary.textContent = "No transferable items selected.";
                        return;
                    }
                    if (!(await showConfirm(
                        "Synchronize with remote",
                        `${selected.length} item(s) will be transferred. Existing files are overwritten. Continue?`,
                        { okLabel: "Synchronize" },
                    ))) {
                        return;
                    }
                    try {
                        const count = await invoke("remote_sync_transfer", {
                            localRoot,
                            remoteRoot,
                            selections: selected.map((row) => ({
                                relative: row.relative,
                                directory: row.directory,
                            })),
                            upload,
                        });
                        close();
                        this.setStatus(`${count} item(s) synchronized with the remote server.`);
                        this.playSuccessSound();
                        await localPane.refresh();
                        await remotePane.refresh();
                    } catch (error) {
                        summary.textContent = `Synchronization failed: ${error}`;
                    }
                });
                update();
            },
        });
    }

    // Slim profile picker for Ctrl+F: only choose from the saved profiles
    // and connect; nothing connects automatically and Escape cancels. The
    // full Connect dialog (Connections menu) stays untouched.
    async showProfilePicker() {
        const profiles = this.settings.profiles || [];
        if (!profiles.length) {
            await openModal({
                title: "Connect to a saved profile",
                width: "440px",
                body: `<p class="dialog-message">No saved FTP profiles yet. Use Connections → Connect… to enter a server once and save it as a profile.</p>`,
                buttons: [{ label: "Cancel", value: "cancel", cancel: true, primary: true }],
            });
            return;
        }

        let selectedIndex = 0;
        const last = this.settings.last_connection;
        if (last) {
            const lastIndex = profiles.findIndex(
                (profile) => profile.host === last.host && profile.protocol === last.protocol,
            );
            if (lastIndex >= 0) selectedIndex = lastIndex;
        }

        const chosen = await openModal({
            title: "Connect to a saved profile",
            width: "480px",
            body: `
                <p class="dialog-message">Select a profile and press Enter (or double-click) to connect:</p>
                <ul class="profile-list" tabindex="0" autofocus>
                    ${profiles.map((profile, index) => `<li data-index="${index}" class="${index === selectedIndex ? "selected" : ""}"><span class="profile-list-name">${escapeHtml(profile.name)}</span><span class="profile-list-target">${escapeHtml(profile.protocol)} ${escapeHtml(profile.host)}${profile.port ? `:${escapeHtml(profile.port)}` : ""}</span></li>`).join("")}
                </ul>`,
            buttons: [
                { label: "Connect", value: "connect", primary: true, mnemonic: "c" },
                { label: "Cancel", value: "cancel", cancel: true },
            ],
            onMount: (dialog) => {
                const list = dialog.querySelector(".profile-list");
                const rows = Array.from(list?.querySelectorAll("li") || []);
                const applySelection = (index) => {
                    selectedIndex = Math.max(0, Math.min(rows.length - 1, index));
                    rows.forEach((row, rowIndex) => row.classList.toggle("selected", rowIndex === selectedIndex));
                    rows[selectedIndex]?.scrollIntoView({ block: "nearest" });
                };
                const confirmSelection = () => {
                    dialog.querySelector('[data-value="connect"]')?.click();
                };
                rows.forEach((row, index) => {
                    row.addEventListener("click", () => applySelection(index));
                    row.addEventListener("dblclick", () => {
                        applySelection(index);
                        confirmSelection();
                    });
                });
                list?.addEventListener("keydown", (event) => {
                    if (event.key === "ArrowDown") { event.preventDefault(); event.stopPropagation(); applySelection(selectedIndex + 1); }
                    else if (event.key === "ArrowUp") { event.preventDefault(); event.stopPropagation(); applySelection(selectedIndex - 1); }
                    else if (event.key === "PageDown") { event.preventDefault(); event.stopPropagation(); applySelection(selectedIndex + 10); }
                    else if (event.key === "PageUp") { event.preventDefault(); event.stopPropagation(); applySelection(selectedIndex - 10); }
                    else if (event.key === "Home") { event.preventDefault(); event.stopPropagation(); applySelection(0); }
                    else if (event.key === "End") { event.preventDefault(); event.stopPropagation(); applySelection(rows.length - 1); }
                    else if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); confirmSelection(); }
                });
            },
        });

        if (chosen !== "connect") return;
        const profile = profiles[selectedIndex];
        if (profile) await this.connectRemote({ ...profile });
    }

    async showConnectionDialog(prefill = null) {
        const profiles = this.settings.profiles || [];
        const last = prefill || this.settings.last_connection || null;
        const protocol = last?.protocol || "FTP";
        const port = last?.port || (protocol === "SFTP" ? 22 : 21);
        const options = profiles
            .map((profile) => `<option value="${escapeHtml(profile.name)}">${escapeHtml(profile.name)} (${escapeHtml(profile.protocol)} ${escapeHtml(profile.host)})</option>`)
            .join("");
        const body = `
            <label>Saved profiles</label>
            <div class="row">
                <div><select id="conn-profile"><option value="">— select a profile —</option>${options}</select></div>
                <button type="button" class="secondary fixed" id="conn-load">Load</button>
                <button type="button" class="secondary fixed" id="conn-delete">Delete</button>
            </div>
            <label>Profile name (for saving)</label>
            <input type="text" id="conn-name" value="${escapeHtml(last?.name || "")}" />
            <div class="row">
                <div><label>Protocol</label><select id="conn-protocol">
                    <option value="FTP" ${protocol === "FTP" ? "selected" : ""}>FTP</option>
                    <option value="FTPS" ${protocol === "FTPS" ? "selected" : ""}>FTPS (explicit TLS)</option>
                    <option value="SFTP" ${protocol === "SFTP" ? "selected" : ""}>SFTP</option>
                </select></div>
                <div><label>Host</label><input type="text" id="conn-host" value="${escapeHtml(last?.host || "")}" /></div>
                <div class="fixed"><label>Port</label><input type="number" id="conn-port" value="${port}" style="width:90px" /></div>
            </div>
            <label>User name</label>
            <input type="text" id="conn-user" value="${escapeHtml(last?.username || "")}" autocomplete="off" />
            <label>Password</label>
            <input type="password" id="conn-password" value="${escapeHtml(last?.password || "")}" autocomplete="off" />
            <label>Start directory</label>
            <input type="text" id="conn-directory" value="${escapeHtml(last?.directory || "/")}" />
            <div class="checkbox-row"><input type="checkbox" id="conn-save" /><label for="conn-save">Save this profile</label></div>
            <div class="progress-label" id="conn-error"></div>`;
        await openModal({
            title: "Connect to FTP / FTPS / SFTP",
            body,
            width: "620px",
            buttons: [
                { label: "Connect", value: "connect", primary: true, keepOpen: true, mnemonic: "c" },
                { label: "Cancel", value: "cancel", cancel: true, mnemonic: "a" },
            ],
            onMount: (dialog, close) => {
                const fields = {
                    name: dialog.querySelector("#conn-name"),
                    protocol: dialog.querySelector("#conn-protocol"),
                    host: dialog.querySelector("#conn-host"),
                    port: dialog.querySelector("#conn-port"),
                    user: dialog.querySelector("#conn-user"),
                    password: dialog.querySelector("#conn-password"),
                    directory: dialog.querySelector("#conn-directory"),
                };
                const profileSelect = dialog.querySelector("#conn-profile");
                const errorLabel = dialog.querySelector("#conn-error");
                const fill = (data) => {
                    fields.name.value = data.name || "";
                    fields.protocol.value = data.protocol || "FTP";
                    fields.host.value = data.host || "";
                    fields.port.value = data.port || (fields.protocol.value === "SFTP" ? 22 : 21);
                    fields.user.value = data.username || "";
                    fields.password.value = data.password || "";
                    fields.directory.value = data.directory || "/";
                };
                dialog.querySelector("#conn-load").addEventListener("click", () => {
                    const profile = profiles.find((item) => item.name === profileSelect.value);
                    if (profile) fill(profile);
                });
                dialog.querySelector("#conn-delete").addEventListener("click", async () => {
                    const profile = profiles.find((item) => item.name === profileSelect.value);
                    if (!profile) return;
                    if (!(await showConfirm(
                        "Delete profile",
                        `Delete the saved profile "${profile.name}"?`,
                        { danger: true, okLabel: "Delete" },
                    ))) return;
                    try {
                        await invoke("profile_delete", { name: profile.name });
                        this.settings.profiles = this.settings.profiles.filter((item) => item.name !== profile.name);
                        profileSelect.innerHTML = '<option value="">— select a profile —</option>' + this.settings.profiles
                            .map((item) => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.name)} (${escapeHtml(item.protocol)} ${escapeHtml(item.host)})</option>`)
                            .join("");
                        errorLabel.textContent = "Profile deleted.";
                    } catch (error) {
                        errorLabel.textContent = String(error);
                    }
                });
                fields.protocol.addEventListener("change", () => {
                    if (!fields.port.value || fields.port.value === "21" || fields.port.value === "22") {
                        fields.port.value = fields.protocol.value === "SFTP" ? "22" : "21";
                    }
                });
                dialog.querySelector('[data-value="connect"]').addEventListener("click", async () => {
                    const config = {
                        name: fields.name.value.trim(),
                        protocol: fields.protocol.value,
                        host: fields.host.value.trim(),
                        port: Number(fields.port.value) || (fields.protocol.value === "SFTP" ? 22 : 21),
                        username: fields.user.value,
                        password: fields.password.value,
                        directory: fields.directory.value.trim() || "/",
                        save: dialog.querySelector("#conn-save").checked,
                    };
                    if (!config.host) {
                        errorLabel.textContent = "Enter a host name.";
                        return;
                    }
                    close();
                    await this.connectRemote(config);
                });
                setTimeout(() => fields.host.focus(), 0);
            },
        });
    }

    async connectRemote(config) {
        let target = this.activePane.mode === "archive" ? this.otherPane(this.activePane) : this.activePane;
        if (target.mode === "archive") {
            this.setStatus("Connect from a local panel.");
            return;
        }
        const previousRemote = this.remotePane();
        if (previousRemote && previousRemote !== target) {
            await this.disconnectRemote(previousRemote, { silent: true });
        }
        this.showProgress("Connecting", `Connecting to ${config.protocol} ${config.host} ...`);
        try {
            const [info, entries] = await invoke("remote_connect", {
                protocol: config.protocol,
                host: config.host,
                port: config.port,
                username: config.username,
                password: config.password,
                directory: config.directory || "/",
            });
            this.closeProgress();
            target.setRemote(info, entries);
            this.setActivePane(target);
            this.updateRemoteUi();
            this.playSuccessSound();
            this.setStatus(`Connected to ${info.protocol}: ${info.host}`);
            try {
                await invoke("last_connection_save", {
                    connection: {
                        protocol: config.protocol,
                        host: config.host,
                        port: config.port,
                        username: config.username,
                        password: config.password,
                        directory: config.directory || "/",
                        pane: target.side,
                    },
                });
                this.settings.last_connection = { ...config, pane: target.side };
            } catch {
                /* non-fatal */
            }
            if (config.save && config.name) {
                const profile = {
                    name: config.name,
                    protocol: config.protocol,
                    host: config.host,
                    port: config.port,
                    username: config.username,
                    password: config.password,
                    directory: config.directory || "/",
                };
                await invoke("profile_save", { profile }).catch(() => {});
                const existing = this.settings.profiles || [];
                const index = existing.findIndex((item) => item.name.toLowerCase() === profile.name.toLowerCase());
                if (index >= 0) existing[index] = profile;
                else existing.push(profile);
                this.settings.profiles = existing;
            }
        } catch (error) {
            this.closeProgress();
            this.reportError("Connection failed", error);
        }
    }

    async disconnectRemote(pane, options = {}) {
        if (!pane) return;
        try {
            await invoke("remote_disconnect");
        } catch {
            /* ignore */
        }
        this.stopEditWatchers();
        const remote = this.remotePane();
        if (remote) {
            remote.mode = "local";
            remote.remoteInfo = null;
            remote.remoteDir = "";
            remote.archive = null;
            remote.updatePathBar();
            remote.updateDriveOptions();
            await remote.refresh({ preserveKey: null });
        }
        if (pane && pane !== remote && pane.mode === "remote") {
            pane.mode = "local";
            pane.remoteInfo = null;
            pane.remoteDir = "";
            pane.updatePathBar();
            pane.updateDriveOptions();
            await pane.refresh({ preserveKey: null });
        }
        this.updateRemoteUi();
        if (!options.silent) this.setStatus("Remote connection closed.");
    }

    async reconnectLast() {
        const last = this.settings.last_connection;
        if (!last) {
            await this.showConnectionDialog();
            return;
        }
        // Connect into the currently active pane (connectRemote resolves
        // the target from activePane). The saved `last.pane` is kept only
        // as informational data; it must not force the connection (or the
        // focus) to a fixed side.
        await this.connectRemote(last);
    }

    // Button style mirrors the global state: yellow (no .secondary) when
    // hidden files are shown, grey (.secondary) when they are hidden.
    updateHiddenFilesUi() {
        document.getElementById("btn-hidden")?.classList.toggle("secondary", !this.showHiddenFiles);
        document.querySelector('[data-action="hidden"]')?.classList.toggle("menu-active", this.showHiddenFiles);
    }

    toggleHidden() {
        this.showHiddenFiles = !this.showHiddenFiles;
        for (const pane of [this.leftPane, this.rightPane]) {
            pane?.setHidden(this.showHiddenFiles);
        }
        this.updateHiddenFilesUi();
        if (this.settings?.directories) {
            this.settings.directories.show_hidden = this.showHiddenFiles;
        }
        // Persist immediately (not via the 500 ms debounce) so closing the
        // app right after toggling cannot lose the new state.
        void this.persistDirectories();
        this.setStatus(`Hidden files ${this.showHiddenFiles ? "shown" : "hidden"}.`);
    }

    showContextMenu(pane, x, y) {
        const menu = document.getElementById("context-menu");
        const entry = pane.selectedEntry();
        const isFile = entry && !entry.directory && !entry.parent;
        const items = [];
        const add = (label, action, enabled = true) => items.push({ label, action, enabled });
        add("Open", () => (entry ? this.openEntry(pane, entry) : pane.enter()), Boolean(entry));
        if (pane.mode === "local" && isFile) {
            add("Open with…", () => invoke("open_with", { path: entry.path }).catch((error) => this.reportError("Open with failed", error)));
            add("Show in Explorer", () => invoke("reveal_in_explorer", { path: entry.path }).catch((error) => this.reportError("Explorer could not be opened", error)));
        }
        add("View in opposite pane (F3)", () => this.previewFocused(), Boolean(entry));
        if (pane.mode !== "archive") add("Edit (F4)", () => this.editFocused(), Boolean(isFile));
        add("Rename (F2)", () => this.renameSelected(), Boolean(entry && !entry.parent));
        add("Copy to other pane (F5)", () => this.copyOrMove(false), Boolean(entry));
        add("Move to other pane (F6)", () => this.copyOrMove(true), Boolean(entry));
        add("Delete (F8)", () => this.deleteSelected(), Boolean(entry));
        add("Pack ZIP", () => this.packZip(), pane.mode === "local" && Boolean(entry));
        if (pane.mode === "archive" || (pane.mode === "local" && isFile && entry.name.toLowerCase().endsWith(".zip"))) {
            add("Extract", () => this.extractSelected(), Boolean(entry));
        }
        add("Properties", () => this.showProperties(), Boolean(entry && !entry.parent));
        items.push({ separator: true });
        if (pane.mode === "local") {
            add("Toggle hidden files", () => this.toggleHidden());
            add("Refresh", () => pane.refresh());
        } else if (pane.mode === "remote") {
            add("Refresh", () => pane.refresh());
            add("Disconnect", () => this.disconnectRemote(pane), true);
        } else if (pane.mode === "archive") {
            add("Leave archive", () => pane.goUp(), pane.archiveHistory.length > 0 || Boolean(pane.archive?.dir));
        }
        menu.innerHTML = "";
        for (const item of items) {
            if (item.separator) {
                const separator = document.createElement("div");
                separator.className = "menu-separator";
                menu.appendChild(separator);
                continue;
            }
            const element = document.createElement("div");
            element.className = `menu-item${item.enabled ? "" : " disabled"}`;
            element.textContent = item.label;
            element.tabIndex = -1;
            element.setAttribute("role", "menuitem");
            element.addEventListener("click", () => {
                menu.classList.add("hidden");
                this.contextMenuOpen = false;
                modal.open = false;
                // Fokus zurück auf die aktive Dateiliste, damit die
                // Tastatursteuerung nach der Aktion weiter funktioniert.
                this.activePane?.body.focus();
                item.action();
            });
            menu.appendChild(element);
        }
        menu.classList.remove("hidden");
        this.contextMenuOpen = true;
        const enabledItems = menu.querySelectorAll(".menu-item:not(.disabled)");
        if (enabledItems.length > 0) {
            enabledItems[0].classList.add("focused");
        }
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        menu.style.left = `${Math.min(x, window.innerWidth - width - 6)}px`;
        menu.style.top = `${Math.min(y, window.innerHeight - height - 6)}px`;
        // Wichtig: erst nach dem Sichtbar-Machen und Positionieren fokussieren,
        // damit WebView2 den Fokus nicht wieder an die Dateiliste abgibt.
        if (enabledItems.length > 0) {
            enabledItems[0].focus();
        }
    }

    playSuccessSound() {
        try {
            this.audioContext = this.audioContext || new AudioContext();
            const context = this.audioContext;
            if (context.state === "suspended") context.resume().catch(() => {});
            const start = context.currentTime;
            const notes = [
                { frequency: 659.25, offset: 0, duration: 0.12 },
                { frequency: 987.77, offset: 0.11, duration: 0.22 },
            ];
            for (const note of notes) {
                const oscillator = context.createOscillator();
                const gain = context.createGain();
                oscillator.type = "sine";
                oscillator.frequency.value = note.frequency;
                gain.gain.setValueAtTime(0.0001, start + note.offset);
                gain.gain.exponentialRampToValueAtTime(0.18, start + note.offset + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.0001, start + note.offset + note.duration);
                oscillator.connect(gain);
                gain.connect(context.destination);
                oscillator.start(start + note.offset);
                oscillator.stop(start + note.offset + note.duration + 0.02);
            }
        } catch {
            /* sound is optional */
        }
    }

    async maybeShowIntro() {
        try {
            const introspection = await invoke("intro_video_path");
            if (!introspection) return;
            const overlay = document.getElementById("intro-overlay");
            overlay.innerHTML = `
                <video src="${convertFileSrc(introspection)}" autoplay></video>
                <button type="button" class="secondary" id="intro-skip">Skip intro</button>`;
            overlay.classList.remove("hidden");
            const close = () => {
                overlay.classList.add("hidden");
                overlay.innerHTML = "";
            };
            overlay.querySelector("#intro-skip").addEventListener("click", close);
            overlay.querySelector("video").addEventListener("ended", close);
            overlay.querySelector("video").addEventListener("error", close);
        } catch {
            /* intro is optional */
        }
    }
}

window.addEventListener("DOMContentLoaded", () => {
    const app = new MkCommander();
    window.mkcommander = app;
    app.start().catch((error) => {
        console.error(error);
        showError("MkCommander could not start", String(error));
    });
});
