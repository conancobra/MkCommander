// MkCommander frontend application wiring.
import { appWindow, convertFileSrc, invoke, listen } from "./api.js";
import { openModal, promptText, showConfirm, showError, showListConfirm, showMessage, showOverwritePrompt, modal, isDialogOpen } from "./dialogs.js";
import { t, initI18n, applyI18n, setLanguage, getAvailableLanguages, getLanguage } from "./i18n.js";
import { initMenuBar } from "./menubar.js";
import { openMiseDialog } from "./mise.js";
import { Pane } from "./panes.js";
import { focusTerminalForPane, toggleTerminal } from "./terminal.js";
import {
    basename,
    debounce,
    dirname,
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
        this.drivesRefresh = null;
        this.drivesCheckedAt = 0;
    }

    async start() {
        // Window title bar shows the program name plus the current version.
        appWindow.setTitle("MkCommander v3.7.19").catch(() => {});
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
        // Load the persisted UI language (fallback: English) before any
        // pane/menu text is rendered; static markup follows via applyI18n.
        await initI18n(this.settings.language || "en");
        applyI18n(document);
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
        this.wireLanguageSelect();
        this.wireKeyboard();
        await this.listenForProgress();
        this.updateSortIndicators();
        this.setActivePane(this.leftPane);
        this.updateRemoteUi();
        this.updateHiddenFilesUi();
        this.setStatus(t("status.ready"));
        this.checkMiseAvailability();
        this.maybeShowIntro();
        // Dynamically pick up drives that are connected/removed and free
        // space changes while the app keeps running (focus/open/refresh
        // trigger it sooner; this is the periodic safety net).
        window.setInterval(() => {
            if (document.hasFocus()) this.refreshDrives();
        }, 30000);
    }

    // Re-reads the drive list (labels, types, free/total space). Deduped
    // while a request runs and throttled to one check per 5 s unless
    // forced; both panes re-render only when something actually changed.
    async refreshDrives(force = false) {
        if (this.drivesRefresh) return this.drivesRefresh;
        if (!force && Date.now() - this.drivesCheckedAt < 5000) return;
        this.drivesRefresh = (async () => {
            try {
                const drives = await invoke("list_drives");
                this.drivesCheckedAt = Date.now();
                const signature = (list) => (list || [])
                    .map((drive) => [drive.root, drive.label, drive.kind, drive.freeBytes, drive.totalBytes].join("|"))
                    .join("\n");
                if (signature(drives) === signature(this.drives)) return;
                this.drives = drives;
                if (this.settings?.directories?.drives) {
                    this.drives.forEach((drive) => {
                        if (!this.settings.directories.drives[drive.root]) {
                            this.settings.directories.drives[drive.root] = drive.root;
                        }
                    });
                }
                this.leftPane?.updateDriveOptions();
                this.rightPane?.updateDriveOptions();
            } catch {
                // Drive enumeration is best-effort; keep the last list.
            } finally {
                this.drivesRefresh = null;
            }
        })();
        return this.drivesRefresh;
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
        // Returning from an external editor/program: re-check edited files
        // and re-read the active folder if its content changed.
        window.addEventListener("focus", () => {
            this.onWindowFocus().catch(() => {});
        });
    }

    // Alt+F4: confirm before quitting (the quit button is red).
    async requestQuit() {
        const confirmed = await showConfirm(
            t("quit.title"),
            t("quit.message"),
            { okLabel: t("quit.confirm"), danger: true },
        );
        if (!confirmed) return;
        try {
            // Triggers the CloseRequested handler (window geometry is
            // persisted there) before the window closes.
            await appWindow.close();
        } catch (error) {
            this.reportError(t("quit.failed"), error);
        }
    }

    switchPane() {
        const target = this.activePane === this.leftPane ? this.rightPane : this.leftPane;
        this.setActivePane(target);
        // Clean focus transfer between halves: when the target pane has
        // an open terminal, keyboard input goes straight to that PTY;
        // the pane we left keeps its terminal running untouched.
        focusTerminalForPane(target);
    }

    showMiseDialog() {
        openMiseDialog().catch((error) => this.reportError(t("mise.dialogTitle"), error));
    }

    async checkMiseAvailability() {
        try {
            const status = await invoke("mise_status");
            this.miseStatus = status;
            if (!status?.installed) {
                const element = document.querySelector("#statusbar .status-text");
                if (element && element.textContent === t("status.ready")) {
                    this.setStatus(t("status.miseNotInstalled"));
                }
            }
        } catch {
            // mise is optional; a failed probe must not disturb startup.
        }
    }

    refreshBoth() {
        this.leftPane?.refresh();
        this.rightPane?.refresh();
        this.setStatus(t("status.panesRefreshed"));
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
        this.setStatus(t("status.panesSwapped"));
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
                    } else if (
                        event.key.length === 1
                        && /[a-zäöüß]/i.test(event.key)
                        && !event.ctrlKey && !event.metaKey && !event.altKey
                    ) {
                        const letter = event.key.toLowerCase();
                        const mnemonicIndex = menuItems.findIndex((el) => el.dataset.mnemonic === letter);
                        if (mnemonicIndex >= 0) {
                            highlight(mnemonicIndex);
                            const focused = menuItems[mnemonicIndex];
                            closeMenu();
                            focused.click();
                        }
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
                if (!isDialogOpen()) {
                    // F3 view mode: Tab cycles through the preview controls
                    // instead of switching to the other main pane - and
                    // cycles back to the source list at the end.
                    const previewPane = typing ? null : this.previewPaneForFocus();
                    const panel = previewPane?.el.querySelector(".preview-panel");
                    const inPreview = Boolean(panel?.contains(document.activeElement));
                    const onReturnBody = Boolean(
                        previewPane && document.activeElement === this.otherPane(previewPane).body,
                    );
                    if (previewPane && (inPreview || onReturnBody)) {
                        this.cyclePreviewFocus(previewPane, event.shiftKey ? -1 : 1);
                    } else {
                        this.switchPane();
                    }
                }
                return;
            }
            if (isDialogOpen()) return;
            // Alt+T toggles the active pane's terminal - same Alt+letter
            // technique as Alt+W below, but handled before the typing
            // guard so it also works while focus sits in the terminal's
            // own textarea (or another text field).
            if (event.altKey && event.key.toLowerCase() === "t") {
                toggleTerminal(this);
                return;
            }
            // Alt+F4 quits with confirmation; plain F4 keeps editing.
            if (event.altKey && event.key === "F4") {
                event.preventDefault();
                this.requestQuit();
                return;
            }
            if (typing) return;

            const pane = this.activePane;
            if (!pane) return;
            const ctrl = event.ctrlKey || event.metaKey;
            let handled = true;

            // F3 view mode, focus inside the preview panel: F3 closes the
            // preview (and disables automatic preview, like toggling it
            // from the list), Escape closes it without touching the auto
            // flag - both return focus to the source list via
            // setActivePane. Enter/Space on a preview button or media
            // element keeps its native activation (no list action behind
            // it); arrows/Page/Home/End/Space-on-content scroll the
            // content or turn PDF pages (see PreviewController).
            const viewPane = this.previewPaneForFocus();
            const viewPanel = viewPane?.el.querySelector(".preview-panel");
            if (viewPane && viewPanel?.contains(document.activeElement)) {
                if (event.key === "F3") {
                    event.preventDefault();
                    event.stopPropagation();
                    this.automaticPreviewEnabled = false;
                    viewPane.preview.close();
                    this.setStatus(t("status.previewClosed"));
                    this.setActivePane(this.otherPane(viewPane));
                    return;
                }
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    viewPane.preview.close();
                    this.setActivePane(this.otherPane(viewPane));
                    return;
                }
                const activeTag = document.activeElement?.tagName;
                if ((event.key === "Enter" || event.key === " ")
                    && (activeTag === "BUTTON" || activeTag === "AUDIO" || activeTag === "VIDEO")) {
                    return;
                }
                if (event.key === "Enter" && document.activeElement === viewPane.preview.content) {
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                }
                if (ctrl && event.key.toLowerCase() === "c") {
                    // Let native copy of selected preview text happen
                    // instead of copying the source pane's files.
                    return;
                }
                if (viewPane.preview.handlePreviewKey(event)) return;
            }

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

            if (ctrl && event.shiftKey && event.key.toLowerCase() === "f") {
                this.showFavoritesDialog();
            } else if (ctrl && event.key.toLowerCase() === "f") {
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
            } else if (ctrl && event.key.toLowerCase() === "v") {
                this.pasteFromClipboard();
            } else if ((ctrl && event.key === "Insert") || (event.shiftKey && event.key === "Insert")) {
                // Shift+Insert is the classic console-style paste in addition
                // to Ctrl+V / Ctrl+Insert.
                this.pasteFromClipboard();
            } else if (ctrl && event.key.toLowerCase() === "c") {
                this.copySelectionToClipboard();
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
                const currentEntry = pane.selectedEntry();
                const onlyParent = !currentEntry
                    || (currentEntry.parent && !pane.entries.some((item) => !item.parent));
                if (onlyParent) {
                    const paneRect = pane.el.getBoundingClientRect();
                    this.showFolderContextMenu(pane, paneRect.left + 80, paneRect.top + 60);
                } else {
                    const row = pane.rows.querySelector(`.file-row[data-index="${pane.selectedIndex}"]`);
                    const rect = row?.getBoundingClientRect();
                    this.showContextMenu(pane, rect ? rect.left + 80 : 200, rect ? rect.top + 20 : 200);
                }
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
            this.updateProgress(payload.current, payload.doneBytes, payload.totalBytes, payload.finished, payload.fileDoneBytes, payload.fileTotalBytes);
        });
        await listen("remote-progress", (event) => {
            const payload = event.payload || {};
            this.updateProgress(payload.current, payload.doneBytes, payload.totalBytes, payload.finished, payload.fileDoneBytes, payload.fileTotalBytes);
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
                this.searchProgressElement.textContent = t("status.searchProgress", { scanned: payload.scanned, found: payload.found, state: payload.finished ? t("status.searchFinishedSuffix") : t("status.searchInProgressSuffix") });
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
                ? t("status.ctrlDHint", { path: remote.displayPath() })
                : pane.displayPath();
        }
    }

    otherPane(pane) {
        return pane === this.leftPane ? this.rightPane : this.leftPane;
    }

    // The pane whose preview currently owns the F3 view mode for keyboard
    // purposes: normally the opposite pane (preview lives there), or the
    // active pane itself when the user clicked into its preview panel.
    previewPaneForFocus() {
        const active = this.activePane;
        if (!active) return null;
        const other = this.otherPane(active);
        if (other.preview?.isOpen) return other;
        if (active.preview?.isOpen) return active;
        return null;
    }

    // Tab cycle while a preview is open: source list body -> preview
    // controls (show-list button, PDF prev/next, ...) -> content area ->
    // back to the source list. Shift+Tab walks the same stops backwards.
    // When the cycle lands back on the list, setActivePane restores that
    // pane as active (and focuses its body) like a normal pane switch.
    cyclePreviewFocus(previewPane, direction) {
        const returnPane = this.otherPane(previewPane);
        const stops = [returnPane.body, ...previewPane.preview.focusableControls()];
        if (stops.length <= 1) {
            this.setActivePane(returnPane);
            return;
        }
        let index = stops.indexOf(document.activeElement);
        if (index < 0) index = 0;
        const next = (index + direction + stops.length) % stops.length;
        if (next === 0) {
            this.setActivePane(returnPane);
            return;
        }
        stops[next].focus({ preventScroll: true });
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

    // Language selector in the status bar: built-in en/de plus every
    // additional locales/*.json discovered by the backend. The choice is
    // persisted in the settings and re-applies all static texts at once;
    // dynamic pane texts re-render from the new language.
    wireLanguageSelect() {
        const select = document.getElementById("language-select");
        if (!select) return;
        const names = {
            en: () => "English",
            de: () => "Deutsch",
        };
        const labelFor = (name) => (names[name] ? names[name]() : name);
        select.innerHTML = getAvailableLanguages()
            .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(labelFor(name))}</option>`)
            .join("");
        select.value = getLanguage();
        this.refreshLanguageSelect = () => { select.value = getLanguage(); };
        select.addEventListener("change", async () => {
            await this.applyLanguage(select.value || "en");
        });
        // Returning from the external editor: reload the active language
        // file so edits are visible immediately (silent, no status spam).
        window.addEventListener("focus", () => {
            if (getLanguage() !== "en") {
                this.applyLanguage(getLanguage(), { silent: true }).catch(() => {});
            }
        });
    }

    // Switches the UI language, persists it, and re-renders all texts
    // (static markup, menus incl. localized mnemonics, pane contents).
    async applyLanguage(name, options = {}) {
        const chosen = name || "en";
        await setLanguage(chosen);
        await invoke("language_save", { language: chosen }).catch(() => {});
        if (this.settings) this.settings.language = chosen;
        applyI18n(document);
        this.refreshMenuBar?.();
        this.refreshLanguageSelect?.();
        for (const pane of [this.leftPane, this.rightPane]) {
            pane?.render?.();
            pane?.updateFooter?.();
            pane?.updatePathBar?.();
            pane?.updateGitPreview?.();
        }
        this.updateRemoteUi();
        if (!options.silent) {
            const label = chosen === "de" ? "Deutsch" : chosen === "en" ? "English" : chosen;
            this.setStatus(t("status.languageChanged", { language: label }));
        }
    }

    updateRemoteUi() {
        const remote = this.remotePane();
        document.getElementById("btn-disconnect")?.classList.toggle("hidden", !remote);
        document.getElementById("btn-connect")?.classList.toggle("secondary", Boolean(remote));
        const statusExtra = document.querySelector("#statusbar .status-extra");
        if (statusExtra) {
            statusExtra.textContent = remote
                ? t("status.ctrlDHint", { path: remote.displayPath() })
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
            this.setStatus(t("status.autoPreviewEnabled"));
        } else {
            this.otherPane(this.activePane).preview.close();
            this.setStatus(t("status.autoPreviewDisabled"));
            this.activePane?.body.focus();
        }
    }

    async previewFocused() {
        const pane = this.activePane;
        const other = this.otherPane(pane);
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus(t("status.selectFilePreview"));
            return;
        }
        if (entry.directory) {
            this.setStatus(t("status.foldersNoPreview"));
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus(t("status.archiveNoPreview"));
            return;
        }
        if (pane.mode === "remote") {
            const key = entry.path;
            let localPath = this.remotePreviewCache.get(key);
            if (!localPath) {
                try {
                    this.setStatus(t("status.downloadingForPreview", { name: entry.name }));
                    localPath = await invoke("remote_temp_path", { remotePath: key });
                    await invoke("remote_download_file", { remotePath: key, localPath });
                    this.remotePreviewCache.set(key, localPath);
                } catch (error) {
                    this.reportError(t("status.previewDownloadFailed"), error);
                    return;
                }
            }
            if (other.preview.isShowing(key)) {
                other.preview.close();
                this.automaticPreviewEnabled = false;
                this.setStatus(t("status.previewClosed"));
                pane.body.focus();
                return;
            }
            this.automaticPreviewEnabled = true;
            other.preview.show({ key, path: localPath, name: entry.name, remote: true });
            this.setStatus(t("status.previewName", { name: entry.name }));
            return;
        }

        if (other.preview.isShowing(entry.path)) {
            other.preview.close();
            this.automaticPreviewEnabled = false;
            this.setStatus(t("status.previewClosed"));
            pane.body.focus();
            return;
        }
        this.automaticPreviewEnabled = true;
        other.preview.show({ key: entry.path, path: entry.path, name: entry.name });
        this.setStatus(t("status.previewName", { name: entry.name }));
    }

    async editFocused() {
        const pane = this.activePane;
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus(t("status.selectFileEdit"));
            return;
        }
        if (entry.directory) {
            this.setStatus(t("status.foldersNoEdit"));
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus(t("status.archiveReadonlyCopyFirst"));
            return;
        }
        if (pane.mode === "local") {
            try {
                await invoke("open_in_editor", { path: entry.path });
                this.watchLocalEdit(entry.path);
                this.setStatus(t("status.editingName", { name: entry.name }));
            } catch (error) {
                this.reportError(t("status.editorStartFailed"), error);
            }
            return;
        }
        try {
            this.setStatus(t("status.downloadingForEdit", { name: entry.name }));
            const localPath = await invoke("remote_temp_path", { remotePath: entry.path });
            await invoke("remote_download_file", { remotePath: entry.path, localPath });
            await invoke("open_in_editor", { path: localPath });
            this.watchRemoteEdit(entry.path, localPath);
            this.setStatus(t("status.editingRemoteAuto", { name: entry.name }));
        } catch (error) {
            this.reportError(t("status.remoteEditFailed"), error);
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
                            this.setStatus(t("status.uploadedBack", { name: basename(remotePath) }));
                            this.playSuccessSound();
                            const pane = this.remotePane();
                            if (pane) pane.refresh({ preserveKey: remotePath });
                        } catch (error) {
                            this.setStatus(t("status.remoteSaveFailed", { error }), true);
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

    // Local counterpart of watchRemoteEdit: polls the edited file's stamp
    // (modified time + size) and refreshes the listing and an open preview
    // of that file as soon as the editor saves - no manual pane refresh.
    // The check also runs immediately when the window regains focus (back
    // from the external editor), so the size updates without waiting for
    // the next poll tick.
    watchLocalEdit(path) {
        const existing = this.editWatchers.get(path);
        if (existing) clearInterval(existing.timer);
        const watcher = { timer: null, last: null, check: null };
        const check = async () => {
            let stamp;
            try {
                stamp = await invoke("file_stamp", { path });
            } catch {
                // File renamed/deleted: nothing left to watch.
                clearInterval(watcher.timer);
                this.editWatchers.delete(path);
                return;
            }
            if (!watcher.last) {
                watcher.last = stamp;
                return;
            }
            if (stamp[0] === watcher.last[0] && stamp[1] === watcher.last[1]) return;
            watcher.last = stamp;
            await this.refreshEditedFile(path);
        };
        watcher.check = check;
        invoke("file_stamp", { path })
            .then((stamp) => {
                watcher.last = stamp;
            })
            .catch(() => {});
        watcher.timer = setInterval(check, 1000);
        this.editWatchers.set(path, watcher);
    }

    // Refreshes every local pane showing the edited file's folder and
    // re-renders an open preview of the file, so size/modified date and
    // content update immediately after saving.
    async refreshEditedFile(path) {
        const panes = [this.leftPane, this.rightPane].filter(Boolean);
        // dirname() returns forward slashes while pane paths use
        // backslashes - unify separators before comparing, otherwise no
        // pane ever matches and the list stays stale.
        const normalize = (value) => String(value || "")
            .replaceAll("\\", "/")
            .replace(/\/+$/, "")
            .toLowerCase();
        const directory = normalize(dirname(path));
        const previews = panes
            .filter((pane) => pane.preview?.isOpen && pane.preview.current?.path === path)
            .map((pane) => ({ pane, current: { ...pane.preview.current } }));
        for (const pane of panes) {
            if (pane.mode !== "local" || normalize(pane.localPath) !== directory) continue;
            await pane.refresh({ preserveKey: path });
        }
        for (const { pane, current } of previews) {
            pane.preview.show(current).catch(() => {});
        }
    }

    // On window focus (back from an external program/editor) re-checks all
    // local edit watchers immediately and re-reads the active local folder
    // only when its listing actually changed - preserving the selection via
    // refresh()'s default preserveKey and avoiding flickering rebuilds.
    // Skipped while a dialog, menu, quick search or preview owns the UI.
    async onWindowFocus() {
        this.refreshDrives(true);
        for (const watcher of this.editWatchers.values()) {
            watcher.check?.();
        }
        const pane = this.activePane;
        if (!pane || pane.mode !== "local" || !pane.localPath || pane.loading) return;
        if (isDialogOpen() || this.contextMenuOpen || this.quickSearch || pane.preview?.isOpen) return;
        let entries;
        try {
            entries = await invoke("list_local", { path: pane.localPath, showHidden: pane.showHidden });
        } catch {
            return;
        }
        const signature = (list) => (list || [])
            .map((entry) => `${entry.name}|${entry.size}|${entry.modifiedMs ?? ""}|${entry.directory ? 1 : 0}`)
            .join("\n");
        if (signature(entries) === signature(pane.allEntries)) return;
        await pane.refresh();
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
                    this.reportError(t("status.archiveOpenFailed"), error);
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
                this.setStatus(t("status.openingName", { name: entry.name }));
            } catch (error) {
                this.reportError(t("status.fileOpenFailed"), error);
            }
            return;
        }
        if (pane.mode === "remote") {
            try {
                this.setStatus(t("status.downloadingName", { name: entry.name }));
                const localPath = await invoke("remote_temp_path", { remotePath: entry.path });
                await invoke("remote_download_file", { remotePath: entry.path, localPath });
                await invoke("open_default", { path: localPath });
                this.setStatus(t("status.openedRemote", { name: entry.name }));
            } catch (error) {
                this.reportError(t("status.remoteOpenFailed"), error);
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
                    this.reportError(t("status.nestedArchiveFailed"), error);
                }
            } else {
                this.setStatus(t("status.archiveReadonlyCopyExtract"));
            }
        }
    }

    showProgress(title, message, options = {}) {
        if (modal.open) modal.close();
        modal.style.width = "520px";
        modal.className = "";
        const allowBackground = options.allowBackground !== false && !options.operationId;
        const cancelLabel = options.operationId ? t("common.cancel") : t("progress.closeButton");
        modal.innerHTML = `
            <div class="dialog-title">${escapeHtml(title)}</div>
            <div class="dialog-body">
                <p class="progress-message">${escapeHtml(message)}</p>
                <div class="progress-label"></div>
                <div class="progress-track"><div class="progress-fill"></div></div>
                <div class="progress-file-message"></div>
                <div class="progress-file-label"></div>
                <div class="progress-track"><div class="progress-file-fill"></div></div>
            </div>
            <div class="dialog-buttons">${allowBackground ? `<button type="button" class="secondary" id="progress-background" data-mnemonic="b">${t("progress.backgroundButton")}</button>` : ""}<button type="button" class="secondary" id="progress-close" data-mnemonic="c">${cancelLabel}</button></div>`;
        modal.showModal();
        modal.oncancel = (e) => {
            if (this.progress?.operationId) {
                e.preventDefault();
                invoke("cancel_operation", { operationId: this.progress.operationId }).catch(() => {});
                this.setStatus(t("status.cancelRequested", { title: this.progress.title || t("status.transferFallback") }));
            }
        };
        this.backgroundTransfer = null;
        this.refreshMenuBar?.();
        this.progress = {
            title,
            dialog: modal,
            fill: modal.querySelector(".progress-fill"),
            label: modal.querySelector(".progress-label"),
            message: modal.querySelector(".progress-message"),
            fileFill: modal.querySelector(".progress-file-fill"),
            fileLabel: modal.querySelector(".progress-file-label"),
            fileMessage: modal.querySelector(".progress-file-message"),
            operationId: options.operationId || null,
        };
        modal.querySelector("#progress-close").addEventListener("click", () => {
            if (this.progress?.operationId) {
                invoke("cancel_operation", { operationId: this.progress.operationId }).catch(() => {});
                this.setStatus(t("status.cancelRequested", { title: this.progress.title || t("status.transferFallback") }));
                return;
            }
            this.closeProgress();
        });
        const bg = modal.querySelector("#progress-background");
        if (bg) {
            bg.addEventListener("click", () => {
                this.backgroundProgress();
            });
        }
    }

    updateProgress(current, done, total, finished, fileDone, fileTotal) {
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
              ? t("status.finished")
              : "";
        if (this.progress.label) this.progress.label.textContent = label;

        const fDone = Number(fileDone) || 0;
        const fTotal = Number(fileTotal) || 0;
        if (this.progress.fileFill) {
            const filePercent = fTotal > 0 ? Math.min(100, (fDone / fTotal) * 100) : (finished ? 100 : 0);
            this.progress.fileFill.style.width = `${filePercent}%`;
        }
        if (this.progress.fileLabel) {
            this.progress.fileLabel.textContent = fTotal > 0
                ? `${formatSize(fDone)} / ${formatSize(fTotal)}`
                : (finished ? "" : "");
        }
        if (this.progress.fileMessage) {
            this.progress.fileMessage.textContent = fTotal > 0 ? t("progress.currentFile") : "";
        }

        if (this.backgroundTransfer) {
            this.backgroundTransfer.current = current || this.backgroundTransfer.current;
            this.backgroundTransfer.label = label;
            this.backgroundTransfer.percent = percent;
            if (finished) {
                this.backgroundTransfer = null;
                this.refreshMenuBar?.();
            } else if (Math.round(percent) !== this._lastBackgroundPercent) {
                this._lastBackgroundPercent = Math.round(percent);
                this.setStatus(t("status.backgroundTransfer", { title: this.progress.title, label: label || `${Math.round(percent)}%` }));
            }
        }
    }

    // Moves the running transfer to the background: the modal closes, the
    // operation keeps running in the backend, and Tools -> Background
    // transfer (or the status line) shows progress again on demand.
    backgroundProgress() {
        if (!this.progress) return;
        this.backgroundTransfer = {
            title: this.progress.title || t("status.transferFallback"),
            current: this.progress.message?.textContent || "",
            label: this.progress.label?.textContent || "",
            percent: Number.parseFloat(this.progress.fill?.style.width || "0") || 0,
        };
        this._lastBackgroundPercent = Math.round(this.backgroundTransfer.percent);
        if (this.progress.dialog?.open) {
            this.progress.dialog.close();
        }
        this.refreshMenuBar?.();
        this.setStatus(t("status.backgroundRunning", { title: this.backgroundTransfer.title }));
        this.activePane?.body?.focus?.({ preventScroll: true });
    }

    reopenProgress() {
        if (!this.backgroundTransfer || !this.progress) return;
        const bg = this.backgroundTransfer;
        this.showProgress(bg.title, bg.current || t("status.preparingTransfer"));
        if (this.progress.fill) this.progress.fill.style.width = `${bg.percent}%`;
        if (this.progress.label) this.progress.label.textContent = bg.label;
        if (this.progress.message && bg.current) this.progress.message.textContent = bg.current;
    }

    closeProgress() {
        if (this.progress?.dialog) {
            this.progress.dialog.oncancel = null;
        }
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
            else if (choice === "overwriteAll") { overwriteAll = true; overwritePaths.push(conflict.sourcePath); }
            else if (choice === "skip") skipPaths.push(conflict.sourcePath);
            else if (choice === "skipAll") { skipAll = true; skipPaths.push(conflict.sourcePath); }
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
            this.setStatus(t("copy.selectItemsFirst"));
            return;
        }
        if (target.mode === "archive") {
            this.setStatus(t("copy.archivePanelsReadonly"));
            return;
        }
        if (source.mode === "archive" && target.mode !== "local") {
            this.setStatus(t("copy.archiveOnlyLocal"));
            return;
        }
        if (source.mode === "remote" && target.mode === "remote") {
            this.setStatus(t("copy.remoteToRemoteUnsupported"));
            return;
        }
        if (source.mode === "local" && target.mode === "local" && source.localPath === target.localPath) {
            const same = entries.some((entry) => joinLocal(target.localPath, entry.name) === entry.path);
            if (same) {
                this.setStatus(t("copy.sourceDestIdentical"));
                return;
            }
        }

        try {
            if (source.mode === "archive") {
                const confirmed = await showListConfirm(
                    move ? t("copy.archiveMoveTitle") : t("copy.archiveCopyTitle"),
                    t("copy.extractConfirm", { count: entries.length, destination: target.localPath }),
                    entries.map((entry) => entry.name),
                    { okLabel: move ? t("copy.move") : t("copy.copy"), success: true, focusOk: true },
                );
                if (!confirmed) return;
                await this.extractArchiveEntries(source, target.localPath, entries, move ? t("copy.moving") : t("copy.copying"));
            } else if (target.mode === "remote") {
                const confirmed = await showListConfirm(
                    move ? t("copy.moveToRemoteTitle") : t("copy.uploadTitle"),
                    t("copy.uploadConfirm", { count: entries.length, verb: move ? t("copy.movedVerb") : t("copy.uploadedVerb"), destination: target.displayPath(), note: move ? t("copy.uploadNote") : "" }),
                    entries.map((entry) => entry.name),
                    { okLabel: move ? t("copy.move") : t("copy.uploadTitle"), success: true, focusOk: true },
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
                const opId = `remote-transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
                this.showProgress(move ? t("copy.movingToRemote") : t("copy.uploading"), t("copy.preparingUpload"), { operationId: opId });
                const result = await invoke("remote_upload", {
                    localPaths: entries.map((entry) => entry.path),
                    remoteDir: target.remoteDir,
                    skipPaths,
                    operationId: opId,
                });
                this.closeProgress();
                const succeeded = this.successfulEntries(entries, result, skipPaths);
                if (move && succeeded.length) {
                    await invoke("delete_permanent", { paths: succeeded.map((entry) => entry.path) });
                }
                if (result.errors?.length) {
                    await showError(t("copy.uploadErrorsTitle"), result.errors.join("\n"));
                } else {
                    source.clearMarks({ silent: true });
                }
                this.setStatus(t("copy.uploadedCount", { count: result.completed, skipped: result.skipped ? t("copy.skippedSuffix", { count: result.skipped }) : "" }));
            } else if (source.mode === "remote") {
                const confirmed = await showListConfirm(
                    move ? t("copy.moveFromRemoteTitle") : t("copy.downloadTitle"),
                    t("copy.downloadConfirm", { count: entries.length, verb: move ? t("copy.movedVerb") : t("copy.downloadedVerb"), destination: target.localPath, note: move ? t("copy.downloadNote") : "" }),
                    entries.map((entry) => entry.name),
                    { okLabel: move ? t("copy.move") : t("copy.downloadTitle"), danger: move, success: !move, focusOk: true },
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
                const opId = `remote-transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
                this.showProgress(move ? t("copy.movingFromRemote") : t("copy.downloading"), t("copy.preparingDownload"), { operationId: opId });
                const result = await invoke("remote_download", {
                    remotePaths: entries.map((entry) => entry.path),
                    targetDir: target.localPath,
                    skipPaths,
                    operationId: opId,
                });
                this.closeProgress();
                const succeeded = this.successfulEntries(entries, result, skipPaths);
                if (move && succeeded.length) {
                    await invoke("remote_delete", { paths: succeeded.map((entry) => entry.path) });
                }
                if (result.errors?.length) {
                    await showError(t("copy.downloadErrorsTitle"), result.errors.join("\n"));
                } else {
                    source.clearMarks({ silent: true });
                }
                this.setStatus(t("copy.downloadedCount", { count: result.completed, skipped: result.skipped ? t("copy.skippedSuffix", { count: result.skipped }) : "" }));
            } else {
                const confirmed = await showListConfirm(
                    move ? t("copy.move") : t("copy.copy"),
                    t("copy.localConfirm", { count: entries.length, verb: move ? t("copy.movedVerb") : t("copy.copiedVerb"), destination: target.localPath }),
                    entries.map((entry) => entry.name),
                    { okLabel: move ? t("copy.move") : t("copy.copy"), success: true, focusOk: true },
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
                    await showError(t("copy.transferErrorsTitle"), result.errors.join("\n"));
                } else {
                    source.clearMarks({ silent: true });
                }
                this.setStatus(move ? t("copy.movedCount", { count: result.completed, skipped: result.skipped ? t("copy.skippedSuffix", { count: result.skipped }) : "" }) : t("copy.copiedCount", { count: result.completed, skipped: result.skipped ? t("copy.skippedSuffix", { count: result.skipped }) : "" }));
            }
            this.playSuccessSound();
            await target.refresh();
            await source.refresh();
            this.updateRemoteUi();
        } catch (error) {
            this.closeProgress();
            const msg = String(error?.message || error || "");
            if (msg.toLowerCase().includes("cancelled") || msg.toLowerCase().includes("canceled")) {
                this.setStatus(t("status.transferCancelled"));
                try { await target.refresh(); } catch {}
                try { await source.refresh(); } catch {}
                this.updateRemoteUi();
                return;
            }
            this.reportError(move ? t("copy.moveFailed") : t("copy.copyFailed"), error);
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
                this.setStatus(t("copy.nothingExtractedSkipped"));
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
            this.setStatus(t("copy.extractedCount", { count, destination }));
        } catch (error) {
            this.closeProgress();
            if (String(error).includes("already exists")) {
                const confirmed = await showConfirm(
                    t("copy.overwriteTitle"),
                    t("copy.overwriteSomeExist"),
                    { danger: true, okLabel: t("copy.overwrite") },
                );
                if (!confirmed) return;
                this.showProgress(`${verb} archive items`, "Extracting ...");
                try {
                    const count = await invoke("archive_extract_entries", { ...payload, replace: true });
                    this.closeProgress();
                    this.setStatus(t("copy.extractedCount", { count, destination }));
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
            this.setStatus(t("delete.selectItems"));
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus(t("delete.archiveReadonly"));
            return;
        }
        try {
            if (pane.mode === "remote") {
                const confirmed = await showListConfirm(
                    t("delete.remoteTitle"),
                    t("delete.remoteMessage", { count: entries.length }),
                    entries.map((entry) => entry.name),
                    { danger: true, okLabel: t("delete.permanently"), focusOk: true },
                );
                if (!confirmed) return;
                this.showProgress(t("delete.deletingRemote"), t("delete.deleting"));
                const count = await invoke("remote_delete", { paths: entries.map((entry) => entry.path) });
                this.closeProgress();
                pane.clearMarks({ silent: true });
                this.setStatus(t("delete.remoteDeletedCount", { count }));
            } else {
                const confirmed = await showListConfirm(
                    t("delete.itemsTitle"),
                    t("delete.recycleMessage", { count: entries.length }),
                    entries.map((entry) => entry.name),
                    { danger: true, okLabel: t("common.delete"), focusOk: true },
                );
                if (!confirmed) return;
                const count = await invoke("delete_to_trash", { paths: entries.map((entry) => entry.path) });
                pane.clearMarks({ silent: true });
                this.setStatus(t("delete.recycleCount", { count }));
            }
            this.playSuccessSound();
            await pane.refresh();
        } catch (error) {
            this.closeProgress();
            this.reportError(t("delete.failed"), error);
        }
    }

    async createFolder() {
        const pane = this.activePane;
        if (pane.mode === "archive") {
            this.setStatus(t("folder.archiveReadonly"));
            return;
        }
        const name = await promptText(t("folder.newTitle"), t("folder.nameLabel"), t("folder.newTitle"));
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
            this.setStatus(t("folder.created", { name: trimmed }));
        } catch (error) {
            this.reportError(t("folder.createFailed"), error);
        }
    }

    async renameSelected() {
        const pane = this.activePane;
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus(t("rename.selectItem"));
            return;
        }
        if (pane.mode === "archive") {
            this.setStatus(t("delete.archiveReadonly"));
            return;
        }
        const name = await promptText(t("rename.title"), t("rename.newNameLabel"), entry.name, {
            // Only the name (not the extension) is preselected; the
            // confirm button is the red destructive-style action.
            selectStem: !entry.directory,
            danger: true,
        });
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
            this.setStatus(t("rename.done", { name: trimmed }));
        } catch (error) {
            this.reportError(t("rename.failed"), error);
        }
    }

    async showProperties() {
        const pane = this.activePane;
        const entry = pane.selectedEntry();
        if (!entry || entry.parent) {
            this.setStatus(t("properties.selectItem"));
            return;
        }
        try {
            let rows;
            if (pane.mode === "local") {
                const info = await invoke("properties", { path: entry.path });
                rows = [
                    [t("properties.name"), info.name],
                    [t("properties.path"), info.path],
                    [t("properties.type"), info.directory ? t("properties.folder") : t("properties.file")],
                    [t("properties.size"), info.directory ? t("properties.contents", { formatted: formatSize(info.size) }) : t("properties.sizeBytes", { formatted: formatSize(info.size), bytes: info.size.toLocaleString() })],
                    [t("properties.modified"), info.modified],
                    [t("properties.attributes"), [info.readonly ? t("properties.readonly") : "", info.hidden ? t("properties.hiddenWord") : ""].filter(Boolean).join(", ") || "—"],
                ];
            } else {
                rows = [
                    [t("properties.name"), entry.name],
                    [t("properties.path"), entry.path],
                    [t("properties.type"), entry.directory ? t("properties.folder") : t("properties.file")],
                    [t("properties.size"), entry.directory ? "—" : t("properties.sizeBytes", { formatted: formatSize(entry.size), bytes: Number(entry.size || 0).toLocaleString() })],
                    [t("properties.modified"), entry.modified || "—"],
                    [t("properties.source"), pane.mode === "remote" ? t("properties.remote") : t("properties.archive", { path: pane.archive?.root })],
                ];
            }
            const body = `<table class="grid-table">${rows
                .map(([label, value]) => `<tr><th style="width:110px">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`)
                .join("")}</table>`;
            await openModal({
                title: t("properties.title"),
                body,
                buttons: [{ label: t("common.close"), value: true, primary: true }],
                width: "560px",
            });
        } catch (error) {
            this.reportError(t("properties.readFailed"), error);
        }
    }

    async showFindDialog() {
        const pane = this.activePane;
        if (pane.mode !== "local") {
            this.setStatus(t("find.onlyLocal"));
            return;
        }
        const body = `
            <label>${t("find.searchIn")}</label>
            <input type="text" id="find-root" value="${escapeHtml(pane.localPath)}" />
            <label>${t("find.nameMask")}</label>
            <input type="text" id="find-mask" value="*" />
            <label>${t("find.containsText")}</label>
            <input type="text" id="find-text" />
            <div class="checkbox-row"><input type="checkbox" id="find-recursive" checked /><label for="find-recursive">${t("find.includeSubdirs")}</label></div>
            <div class="checkbox-row"><input type="checkbox" id="find-dirs" /><label for="find-dirs">${t("find.includeFolders")}</label></div>
            <div class="progress-label" id="find-progress"></div>
            <table class="grid-table" id="find-results"><thead><tr><th>${t("find.colName")}</th><th>${t("find.colFolder")}</th><th class="numeric">${t("find.colSize")}</th></tr></thead><tbody></tbody></table>`;
        this.searchProgressElement = null;
        await openModal({
            title: t("find.title"),
            body,
            width: "760px",
            buttons: [
                { label: t("find.findButton"), value: "find", primary: true, keepOpen: true, success: true },
                { label: t("find.stopButton"), value: "stop", secondary: true, keepOpen: true },
                { label: t("common.close"), value: "close", cancel: true },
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
                        dialog.querySelector("#find-progress").textContent = t("find.chooseFolder");
                        return;
                    }
                    searchId = `search-${currentTimestamp()}-${Math.random().toString(36).slice(2)}`;
                    this.searchState = { id: searchId };
                    dialog.querySelector("#find-progress").textContent = t("find.searching");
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
                            resultsBody.innerHTML = `<tr><td colspan="3">${t("find.noMatches")}</td></tr>`;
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
                        dialog.querySelector("#find-progress").textContent = t("find.matchCount", { count: results.length, suffix: results.length > 2000 ? t("find.showingFirst") : "" });
                    } catch (error) {
                        dialog.querySelector("#find-progress").textContent = t("find.failed", { error });
                    } finally {
                        this.searchState = null;
                    }
                };
                dialog.querySelector('[data-value="find"]').addEventListener("click", run);
                dialog.querySelector('[data-value="stop"]').addEventListener("click", () => {
                    if (this.searchState) {
                        invoke("search_cancel", { searchId: this.searchState.id }).catch(() => {});
                        dialog.querySelector("#find-progress").textContent = t("find.stopping");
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
            this.setStatus(t("multirename.onlyLocal"));
            return;
        }
        const sources = pane.selectedPaths();
        if (!sources.length) {
            this.setStatus(t("multirename.selectItems"));
            return;
        }
        const body = `
            <p class="hint">${t("multirename.hint", { count: sources.length })}</p>
            <label>${t("multirename.maskLabel")}</label>
            <input type="text" id="mr-mask" value="[N].[E]" />
            <div class="row">
                <div><label>${t("multirename.searchLabel")}</label><input type="text" id="mr-search" /></div>
                <div><label>${t("multirename.replaceWithLabel")}</label><input type="text" id="mr-replace" /></div>
                <div class="fixed"><label>${t("multirename.counterStartLabel")}</label><input type="number" id="mr-counter" value="1" style="width:90px" /></div>
            </div>
            <label>${t("multirename.previewLabel")}</label>
            <table class="grid-table" id="mr-preview"><thead><tr><th>${t("multirename.oldName")}</th><th>${t("multirename.newName")}</th></tr></thead><tbody></tbody></table>
            <div class="progress-label" id="mr-error"></div>`;
        await openModal({
            title: t("multirename.title"),
            body,
            width: "720px",
            buttons: [
                { label: t("multirename.renameButton"), value: "apply", danger: true, keepOpen: true },
                { label: t("common.cancel"), value: "cancel", cancel: true },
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
                        errorLabel.textContent = t("multirename.nothingToRename");
                        return;
                    }
                    try {
                        const count = await invoke("multirename_apply", { sources, renames: latest });
                        close();
                        this.setStatus(t("multirename.renamedCount", { count }));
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
            this.setStatus(t("zip.onlyLocal"));
            return;
        }
        const sources = pane.selectedPaths();
        if (!sources.length) {
            this.setStatus(t("zip.selectItems"));
            return;
        }
        try {
            // Suggested archive name: one selected folder keeps its name,
            // one selected file drops its extension (Murat.txt -> Murat.zip);
            // several entries (whole folder content) use the containing
            // folder's name.
            const entries = pane.selectedEntries();
            let base;
            if (entries.length === 1) {
                const entry = entries[0];
                if (entry.directory) {
                    base = entry.name;
                } else {
                    const dot = entry.name.lastIndexOf(".");
                    base = dot > 0 ? entry.name.slice(0, dot) : entry.name;
                }
            } else {
                base = basename(pane.localPath) || t("zip.defaultBaseName");
            }
            const suggested = `${base}.zip`;
            const output = await invoke("save_file", {
                title: t("zip.createTitle"),
                fileName: suggested,
                defaultPath: pane.localPath,
            });
            if (!output) return;
            this.showProgress(t("zip.creating"), t("zip.compressing"));
            const count = await invoke("archive_create_zip", { sources, output });
            this.closeProgress();
            this.setStatus(t("zip.createdCount", { count }));
            this.playSuccessSound();
            const target = this.otherPane(pane);
            if (target.mode === "local" && driveOf(target.localPath) === driveOf(output)) {
                await target.refresh({ focusPath: output });
            }
            await pane.refresh({ focusPath: output });
        } catch (error) {
            this.closeProgress();
            this.reportError(t("zip.failed"), error);
        }
    }

    async extractSelected() {
        const pane = this.activePane;
        if (pane.mode === "archive") {
            const entries = pane.selectedEntries();
            if (!entries.length) {
                this.setStatus(t("extract.selectArchiveItems"));
                return;
            }
            const other = this.otherPane(pane);
            let destination = other.mode === "local" ? other.localPath : null;
            if (!destination) {
                destination = await invoke("pick_folder", {
                    title: t("extract.chooseDestination"),
                    // Prefer the opposite half's local directory; only
                    // fall back to the saved left directory without one.
                    defaultPath: other.localPath || this.settings.directories.left || null,
                });
            }
            if (!destination) return;
            try {
                await this.extractArchiveEntries(pane, destination, entries);
            } catch (error) {
                this.reportError(t("extract.failed"), error);
            }
            return;
        }
        if (pane.mode !== "local") {
            this.setStatus(t("extract.onlyAvailable"));
            return;
        }
        const entries = pane.selectedEntries();
        if (entries.length !== 1 || !entries[0].name.toLowerCase().endsWith(".zip")) {
            this.setStatus(t("extract.selectOneZip"));
            return;
        }
        try {
            const other = this.otherPane(pane);
            const destination = await invoke("pick_folder", {
                title: t("extract.chooseDestination"),
                // The Explorer folder dialog starts in the opposite half's
                // path when it shows a local directory.
                defaultPath: other.mode === "local" ? other.localPath : (pane.localPath || this.settings.directories.left || null),
            });
            if (!destination) return;
            this.showProgress(t("extract.extractingZip"), t("copy.extractingShort"));
            const count = await invoke("archive_extract_zip", { path: entries[0].path, destination });
            this.closeProgress();
            this.setStatus(t("extract.extractedCount", { count, destination }));
            this.playSuccessSound();
            if (other.mode === "local") await other.refresh();
        } catch (error) {
            this.closeProgress();
            this.reportError(t("extract.failed"), error);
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
            ? t("diff.summary", { added: pair.added, removed: pair.removed, changed: pair.changed })
            : t("diff.noDifferences");
        return `<p class="hint">${t("diff.leftRight", { summary })}</p>
            <div class="diff-view"><pre>${column("left")}</pre><pre>${column("right")}</pre></div>`;
    }

    async showFileSync() {
        if (this.leftPane.mode !== "local" || this.rightPane.mode !== "local") {
            this.setStatus(t("compare.localOnly"));
            return;
        }
        const leftRoot = this.leftPane.localPath;
        const rightRoot = this.rightPane.localPath;
        this.showProgress(t("compare.title"), t("compare.comparing"));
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
                <p class="hint">${t("compare.leftLabel")}: ${escapeHtml(leftRoot)}<br />${t("compare.rightLabel")}: ${escapeHtml(rightRoot)}</p>
                <p>${t("compare.summaryLine", { identical: counts["Identical"] || 0, different: counts["Different content"] || 0, leftOnly: counts["Left only"] || 0, rightOnly: counts["Right only"] || 0 })}</p>
                <table class="grid-table" id="file-sync-table">
                    <thead><tr><th>${t("compare.colRelativePath")}</th><th>${t("compare.colResult")}</th></tr></thead>
                    <tbody>${rows.map((row, index) => `<tr data-index="${index}"><td>${escapeHtml(row.relative)}</td><td class="${classFor(row.state)}">${escapeHtml(this.syncStateLabel(row.state))}</td></tr>`).join("")}</tbody>
                </table>
                <p class="hint">${t("compare.hint")}</p>
                <div id="file-sync-diff"></div>`;
            await openModal({
                title: t("compare.title"),
                body,
                width: "860px",
                buttons: [{ label: t("common.close"), value: true, primary: true }],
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
            this.setStatus(t("compare.complete", { count: rows.length }));
        } catch (error) {
            this.closeProgress();
            this.reportError(t("compare.failed"), error);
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
            this.setStatus(t("sync.invalidPanes"));
        }
    }

    async showLocalDirectorySync() {
        const leftRoot = this.leftPane.localPath;
        const rightRoot = this.rightPane.localPath;
        this.showProgress(t("sync.localTitle"), t("sync.scanningFolders"));
        let leftFiles;
        let rightFiles;
        try {
            [leftFiles, rightFiles] = await Promise.all([this.scanLocal(leftRoot), this.scanLocal(rightRoot)]);
        } catch (error) {
            this.closeProgress();
            this.reportError(t("sync.scanFailed"), error);
            return;
        }
        this.closeProgress();

        const rows = this.buildSyncRows(leftFiles, rightFiles, false);
        const rowHtml = rows.map((row, index) => this.syncRowHtml(row, index, "local")).join("");
        const body = `
            <p class="hint">${t("compare.leftLabel")}: ${escapeHtml(leftRoot)}<br />${t("compare.rightLabel")}: ${escapeHtml(rightRoot)}</p>
            <div class="row">
                <div class="fixed"><label>${t("sync.direction")}</label>
                    <select id="sync-direction">
                        <option value="ltr">${t("sync.leftToRight")}</option>
                        <option value="rtl">${t("sync.rightToLeft")}</option>
                    </select>
                </div>
                <div class="fixed"><label>${t("sync.options")}</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-subdirs" checked /><label for="sync-subdirs">${t("sync.subdirectories")}</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-empty" checked /><label for="sync-empty">${t("sync.emptyFolders")}</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-ignore-date" /><label for="sync-ignore-date">${t("sync.ignoreDateTime")}</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="sync-content" /><label for="sync-content">${t("sync.compareContents")}</label></div>
                </div>
            </div>
            <p id="sync-summary" class="hint"></p>
            <div style="max-height:45vh;overflow:auto">
                <table class="grid-table" id="sync-table">
                    <thead><tr><th>${t("sync.colTransfer")}</th><th>${t("sync.colRelativePath")}</th><th>${t("sync.colComparison")}</th><th>${t("sync.colLeft")}</th><th>${t("sync.colRight")}</th><th>${t("sync.colDirection")}</th></tr></thead>
                    <tbody>${rowHtml}</tbody>
                </table>
            </div>
            <p class="hint">${t("sync.hint")}</p>
            <div id="sync-diff"></div>`;
        await openModal({
            title: t("sync.localTitle"),
            body,
            width: "980px",
            buttons: [
                { label: t("sync.selectAll"), value: "all", secondary: true, keepOpen: true, mnemonic: "a" },
                { label: t("sync.selectNone"), value: "none", secondary: true, keepOpen: true, mnemonic: "n" },
                { spacer: true },
                { label: t("sync.synchronize"), value: "sync", danger: true, keepOpen: true, mnemonic: "s" },
                { label: t("common.close"), value: "close", cancel: true },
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
                    // The table body is rebuilt below. Remember which row
                    // control has the focus so it can be restored afterwards
                    // - otherwise a direction change via ArrowLeft/Right
                    // destroys the focused <select>, focus falls to <body>
                    // and Tab stops working in the dialog.
                    const active = document.activeElement;
                    const focusedRow = active instanceof Element && tbody.contains(active)
                        ? active.closest("tr[data-index]")
                        : null;
                    const focusedIndex = focusedRow?.dataset.index ?? null;
                    const focusedSelector = focusedRow
                        ? (active.classList.contains("sync-select") ? ".sync-select"
                            : active.classList.contains("sync-row-direction") ? ".sync-row-direction" : null)
                        : null;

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

                    if (focusedSelector && focusedIndex !== null) {
                        const restored = tbody.querySelector(`tr[data-index="${focusedIndex}"] ${focusedSelector}`);
                        if (restored) {
                            restored.focus({ preventScroll: true });
                            restored.scrollIntoView({ block: "nearest" });
                        } else {
                            directionSelect.focus();
                        }
                    }
                    const visible = rows.filter((row) => (subdirs.checked || !row.relative.includes("/")) && (emptyDirs.checked || !row.directory));
                    const differences = visible.filter((row) => row.state !== "Identical").length;
                    const selected = visible.filter((row) => row.available && row.selected).length;
                    summary.textContent = t("sync.summary", { visible: visible.length, differences, selected });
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
                    summary.textContent = t("sync.comparingContents");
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
                // A long table would need many Tab presses to reach the
                // footer: ArrowRight inside the table jumps straight to the
                // Synchronize button (and keeps it scrolled into view).
                const syncButton = dialog.querySelector('[data-value="sync"]');
                tbody.addEventListener("keydown", (event) => {
                    if (event.key !== "ArrowRight" || event.ctrlKey || event.altKey || event.metaKey) return;
                    event.preventDefault();
                    event.stopPropagation();
                    syncButton?.focus({ preventScroll: true });
                    syncButton?.scrollIntoView({ block: "nearest" });
                });
                dialog.querySelector('[data-value="sync"]').addEventListener("click", async () => {
                    const selected = rows.filter(
                        (row) => row.available && row.selected && row.direction !== "none",
                    );
                    if (!selected.length) {
                        summary.textContent = t("sync.noTransferable");
                        return;
                    }
                    if (!(await showConfirm(
                        t("sync.confirmTitle"),
                        t("sync.confirmMessage", { count: selected.length }),
                        { okLabel: t("sync.synchronize") },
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
                        this.setStatus(t("sync.doneCount", { count }));
                        this.playSuccessSound();
                        await this.leftPane.refresh();
                        await this.rightPane.refresh();
                    } catch (error) {
                        summary.textContent = t("sync.failed", { error });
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

    syncStateLabel(state) {
        const keys = {
            "Identical": "compare.stateIdentical",
            "Different content": "compare.stateDifferentContent",
            "Left only": "compare.stateLeftOnly",
            "Right only": "compare.stateRightOnly",
            "Different (content)": "sync.stateDifferentContentParen",
            "Different (size)": "sync.stateDifferentSize",
            "Different (date)": "sync.stateDifferentDate",
            "Check (date)": "sync.stateCheckDate",
            "FTP only": "sync.stateFtpOnly",
            "Local only": "sync.stateLocalOnly",
        };
        return t(keys[state] || "compare.stateIdentical");
    }

    syncRowHtml(row, index, mode, editable = false) {
        const stateClass = row.state === "Identical"
            ? "state-identical"
            : row.state.startsWith("Different") || row.state.startsWith("Check")
              ? "state-different"
              : "state-left";
        const leftSize = row.left ? (row.directory ? t("sync.folderWord") : formatSize(row.left.size)) : "";
        const rightSize = row.right ? (row.directory ? t("sync.folderWord") : formatSize(row.right.size)) : "";
        const direction = row.direction || "ltr";
        const directionCell = editable
            ? `<select class="sync-row-direction" style="width:110px">
                    <option value="none" ${direction === "none" ? "selected" : ""}>${t("sync.none")}</option>
                    <option value="ltr" ${direction === "ltr" ? "selected" : ""}>${t("sync.leftToRight")}</option>
                    <option value="rtl" ${direction === "rtl" ? "selected" : ""}>${t("sync.rightToLeft")}</option>
               </select>`
            : direction === "rtl" ? t("sync.rightToLeft") : mode === "remote" ? t("sync.localToFtp") : t("sync.leftToRight");
        return `<tr data-index="${index}">
            <td><input type="checkbox" class="sync-select" ${row.selected && row.available ? "checked" : ""} ${row.available ? "" : "disabled"} /></td>
            <td>${escapeHtml(row.relative)}</td>
            <td class="${stateClass}">${escapeHtml(this.syncStateLabel(row.state))}</td>
            <td class="numeric">${escapeHtml(leftSize)}</td>
            <td class="numeric">${escapeHtml(rightSize)}</td>
            <td>${directionCell}</td>
        </tr>`;
    }

    async showRemoteDirectorySync(localPane, remotePane) {
        const localRoot = localPane.localPath;
        const remoteRoot = remotePane.remoteDir;
        this.showProgress(t("sync.remoteTitle"), t("sync.scanningLocalRemote"));
        let localFiles;
        let remoteFiles;
        try {
            [localFiles, remoteFiles] = await Promise.all([
                this.scanLocal(localRoot),
                invoke("remote_scan", { root: remoteRoot }),
            ]);
        } catch (error) {
            this.closeProgress();
            this.reportError(t("sync.scanFailed"), error);
            return;
        }
        this.closeProgress();
        const rows = this.buildSyncRows(localFiles, remoteFiles, true);
        const body = `
            <p class="hint">${t("sync.hintLocal", { path: escapeHtml(localRoot) })}<br />${t("sync.hintRemote", { path: escapeHtml(remoteRoot) })}</p>
            <div class="row">
                <div class="fixed"><label>${t("sync.direction")}</label>
                    <select id="rsync-direction">
                        <option value="upload">${t("sync.localToRemote")}</option>
                        <option value="download">${t("sync.remoteToLocal")}</option>
                    </select>
                </div>
                <div class="fixed"><label>${t("sync.options")}</label>
                    <div class="checkbox-row"><input type="checkbox" id="rsync-subdirs" checked /><label for="rsync-subdirs">${t("sync.subdirectories")}</label></div>
                </div>
                <div class="fixed"><label>&nbsp;</label>
                    <div class="checkbox-row"><input type="checkbox" id="rsync-empty" checked /><label for="rsync-empty">${t("sync.emptyFolders")}</label></div>
                </div>
            </div>
            <p id="rsync-summary" class="hint"></p>
            <div style="max-height:45vh;overflow:auto">
                <table class="grid-table" id="rsync-table">
                    <thead><tr><th>${t("sync.colTransfer")}</th><th>${t("sync.colRelativePath")}</th><th>${t("sync.colComparison")}</th><th>${t("sync.colLocal")}</th><th>${t("sync.colRemote")}</th><th>${t("sync.colDirection")}</th></tr></thead>
                    <tbody></tbody>
                </table>
            </div>`;
        await openModal({
            title: t("sync.remoteTitle"),
            body,
            width: "960px",
            buttons: [
                { label: t("sync.selectAll"), value: "all", secondary: true, keepOpen: true, mnemonic: "a" },
                { label: t("sync.selectNone"), value: "none", secondary: true, keepOpen: true, mnemonic: "n" },
                { spacer: true },
                { label: t("sync.synchronize"), value: "sync", danger: true, keepOpen: true, mnemonic: "s" },
                { label: t("common.close"), value: "close", cancel: true },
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
                    summary.textContent = t("sync.summary", { visible: visible.length, differences, selected });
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
                        summary.textContent = t("sync.noTransferable");
                        return;
                    }
                    if (!(await showConfirm(
                        t("sync.remoteConfirmTitle"),
                        t("sync.remoteConfirmMessage", { count: selected.length }),
                        { okLabel: t("sync.synchronize") },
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
                        this.setStatus(t("sync.remoteDoneCount", { count }));
                        this.playSuccessSound();
                        await localPane.refresh();
                        await remotePane.refresh();
                    } catch (error) {
                        summary.textContent = t("sync.failed", { error });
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
                title: t("connect.profilePickerTitle"),
                width: "440px",
                body: `<p class="dialog-message">${t("connect.noProfilesMessage")}</p>`,
                buttons: [{ label: t("common.cancel"), value: "cancel", cancel: true, primary: true }],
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
            title: t("connect.profilePickerTitle"),
            width: "480px",
            body: `
                <p class="dialog-message">${t("connect.selectProfileHint")}</p>
                <ul class="profile-list" tabindex="0">
                    ${profiles.map((profile, index) => `<li data-index="${index}" class="${index === selectedIndex ? "selected" : ""}"><span class="profile-list-name">${escapeHtml(profile.name)}</span><span class="profile-list-target">${escapeHtml(profile.protocol)} ${escapeHtml(profile.host)}${profile.port ? `:${escapeHtml(profile.port)}` : ""}</span></li>`).join("")}
                </ul>`,
            buttons: [
                { label: t("connect.connectButton"), value: "connect", primary: true, mnemonic: "c", success: true, autofocus: true },
                { label: t("common.cancel"), value: "cancel", cancel: true },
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
            <label>${t("connect.savedProfiles")}</label>
            <div class="row">
                <div><select id="conn-profile"><option value="">${t("connect.selectProfile")}</option>${options}</select></div>
                <button type="button" class="secondary fixed" id="conn-load">${t("connect.load")}</button>
                <button type="button" class="secondary fixed" id="conn-delete">${t("connect.delete")}</button>
            </div>
            <label>${t("connect.profileName")}</label>
            <input type="text" id="conn-name" value="${escapeHtml(last?.name || "")}" />
            <div class="row">
                <div><label>${t("connect.protocol")}</label><select id="conn-protocol">
                    <option value="FTP" ${protocol === "FTP" ? "selected" : ""}>FTP</option>
                    <option value="FTPS" ${protocol === "FTPS" ? "selected" : ""}>${t("connect.ftpsLabel")}</option>
                    <option value="SFTP" ${protocol === "SFTP" ? "selected" : ""}>SFTP</option>
                </select></div>
                <div><label>${t("connect.host")}</label><input type="text" id="conn-host" value="${escapeHtml(last?.host || "")}" /></div>
                <div class="fixed"><label>${t("connect.port")}</label><input type="number" id="conn-port" value="${port}" style="width:90px" /></div>
            </div>
            <label>${t("connect.userName")}</label>
            <input type="text" id="conn-user" value="${escapeHtml(last?.username || "")}" autocomplete="off" />
            <label>${t("connect.password")}</label>
            <input type="password" id="conn-password" value="${escapeHtml(last?.password || "")}" autocomplete="off" />
            <label>${t("connect.startDirectory")}</label>
            <input type="text" id="conn-directory" value="${escapeHtml(last?.directory || "/")}" />
            <div class="checkbox-row"><input type="checkbox" id="conn-save" /><label for="conn-save">${t("connect.saveProfile")}</label></div>
            <div class="progress-label" id="conn-error"></div>`;
        await openModal({
            title: t("connect.dialogTitle"),
            body,
            width: "620px",
            buttons: [
                { label: t("connect.connectButton"), value: "connect", primary: true, keepOpen: true, mnemonic: "c", success: true, autofocus: true },
                { label: t("common.cancel"), value: "cancel", cancel: true, mnemonic: "a" },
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
                        t("connect.deleteProfileTitle"),
                        t("connect.deleteProfileMessage", { name: profile.name }),
                        { danger: true, okLabel: t("common.delete") },
                    ))) return;
                    try {
                        await invoke("profile_delete", { name: profile.name });
                        this.settings.profiles = this.settings.profiles.filter((item) => item.name !== profile.name);
                        profileSelect.innerHTML = `<option value="">${t("connect.selectProfile")}</option>` + this.settings.profiles
                            .map((item) => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.name)} (${escapeHtml(item.protocol)} ${escapeHtml(item.host)})</option>`)
                            .join("");
                        errorLabel.textContent = t("connect.profileDeleted");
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
                        errorLabel.textContent = t("connect.enterHost");
                        return;
                    }
                    close();
                    await this.connectRemote(config);
                });
            },
        });
    }

    async connectRemote(config) {
        let target = this.activePane.mode === "archive" ? this.otherPane(this.activePane) : this.activePane;
        if (target.mode === "archive") {
            this.setStatus(t("connect.fromLocalPanel"));
            return;
        }
        const previousRemote = this.remotePane();
        if (previousRemote && previousRemote !== target) {
            await this.disconnectRemote(previousRemote, { silent: true });
        }
        this.showProgress(t("connect.connectingTitle"), t("connect.connectingTo", { protocol: config.protocol, host: config.host }));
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
            this.setStatus(t("connect.connectedTo", { protocol: info.protocol, host: info.host }));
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
            this.reportError(t("connect.failed"), error);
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
        if (!options.silent) this.setStatus(t("connect.remoteClosed"));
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
        this.setStatus(t("status.hiddenState", { state: this.showHiddenFiles ? t("common.shown") : t("common.hidden") }));
    }

    async copyEntryPathsToClipboard(pane) {
        const entries = pane.selectedEntries().filter((item) => !item.parent);
        const list = entries.length ? entries : (pane.selectedEntry() ? [pane.selectedEntry()] : []);
        if (!list.length) {
            this.setStatus(t("context.copyPathFailed"));
            return;
        }
        const text = list.map((item) => item.path).join("\r\n");
        let copied = true;
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            const area = document.createElement("textarea");
            area.value = text;
            area.style.position = "fixed";
            area.style.opacity = "0";
            document.body.appendChild(area);
            area.select();
            try {
                copied = document.execCommand("copy");
            } catch {
                copied = false;
            }
            area.remove();
        }
        if (!copied) {
            this.setStatus(t("context.copyPathFailed"));
            return;
        }
        this.setStatus(list.length === 1 ? t("context.pathCopied") : t("context.pathsCopied", { count: list.length }));
    }

    // Ctrl+C: puts the selected local entries on the Windows file
    // clipboard (CF_HDROP copy, pasteable here with Ctrl+V and in
    // Explorer); remote/archive entries fall back to copying their
    // paths as text.
    async copySelectionToClipboard() {
        const pane = this.activePane;
        if (!pane) return;
        if (pane.mode === "local") {
            const entries = pane.selectedEntries().filter((item) => !item.parent);
            if (!entries.length) {
                this.setStatus(t("copy.selectItemsFirst"));
                return;
            }
            await this.setSelectionClipboard(pane, false);
            return;
        }
        await this.copyEntryPathsToClipboard(pane);
    }

    async setSelectionClipboard(pane, cut) {
        const entries = pane.selectedEntries().filter((item) => !item.parent);
        if (!entries.length) return;
        try {
            await invoke("clipboard_set_files", { paths: entries.map((item) => item.path), cut });
            this.setStatus(cut
                ? t("context.filesCutToClipboard", { count: entries.length })
                : t("context.filesCopiedToClipboard", { count: entries.length }));
        } catch (error) {
            this.reportError(t("context.clipboardFailed"), error);
        }
    }

    async addSelectionToFavorites(pane) {
        const entries = pane.selectedEntries().filter((item) => !item.parent);
        if (!entries.length) return;
        try {
            let favorites = this.settings.favorites || [];
            for (const entry of entries) {
                favorites = await invoke("favorite_add", { path: entry.path, name: entry.name });
            }
            this.settings.favorites = favorites;
            this.setStatus(entries.length === 1
                ? t("context.favoriteAddedTotal", { name: entries[0].name, total: favorites.length })
                : t("context.favoritesAddedCount", { count: entries.length }));
        } catch (error) {
            this.reportError(t("context.favoriteFailed"), error);
        }
    }

    // In-app print confirmation: shows the text content (or an external-
    // print note for other types) first - nothing is sent to a printer
    // and no editor is opened until the user confirms with Print.
    async showPrintPreview(entry) {
        let body;
        if (previewKindForName(entry.name) === "text") {
            try {
                const preview = await invoke("read_text_preview", { path: entry.path });
                body = `<p class="dialog-message">${escapeHtml(entry.name)} — ${escapeHtml(preview.encoding)}${preview.truncated ? escapeHtml(t("preview.truncatedSuffix")) : ""}</p><pre class="print-preview-text">${escapeHtml(preview.content)}</pre>`;
            } catch {
                body = `<p class="dialog-message">${escapeHtml(entry.name)}</p><p class="dialog-message">${escapeHtml(t("context.printPreviewExternal"))}</p>`;
            }
        } else {
            body = `<p class="dialog-message">${escapeHtml(entry.name)}</p><p class="dialog-message">${escapeHtml(t("context.printPreviewExternal"))}</p>`;
        }
        const value = await openModal({
            title: t("context.printButton"),
            width: "min(680px, 94vw)",
            body,
            buttons: [
                { label: t("common.cancel"), value: false, cancel: true },
                { label: t("context.printButton"), value: "print", primary: true },
            ],
        });
        return value === "print";
    }

    // Prints only after the preview confirmation above. Text files keep
    // the shell print verb with the editor fallback when no verb is
    // registered. Images skip the shell print verb entirely (it makes
    // the Windows Photos print flow fail with an internal-error popup)
    // and open in the default app for printing there. PDFs try the verb
    // first and, when none is registered, offer the default PDF app
    // instead of ending at an error message.
    async printEntry(entry) {
        if (!(await this.showPrintPreview(entry))) return;
        const kind = previewKindForName(entry.name);
        if (kind === "image") {
            try {
                await invoke("open_default", { path: entry.path });
                this.setStatus(t("context.imageOpenedForPrint"));
            } catch {
                await showError(t("context.printFailed"), t("context.openDefaultFailed"));
            }
            return;
        }
        try {
            await invoke("print_file", { path: entry.path });
            this.setStatus(t("context.printSent"));
        } catch {
            if (kind === "text") {
                const confirmed = await showConfirm(
                    t("context.printFailed"),
                    t("context.noPrintVerbMessage"),
                    { okLabel: t("context.printViaEditor") },
                );
                if (!confirmed) return;
                try {
                    await invoke("open_in_editor", { path: entry.path });
                    this.watchLocalEdit(entry.path);
                    this.setStatus(t("context.openedForPrint"));
                } catch (error) {
                    this.reportError(t("context.printFailed"), error);
                }
                return;
            }
            if (kind === "pdf") {
                const confirmed = await showConfirm(
                    t("context.printFailed"),
                    t("context.pdfPrintFallbackMessage"),
                    { okLabel: t("context.openDefaultApp") },
                );
                if (!confirmed) return;
                try {
                    await invoke("open_default", { path: entry.path });
                    this.setStatus(t("context.openedDefaultApp"));
                } catch {
                    await showError(t("context.printFailed"), t("context.noPrintVerbMessage"));
                }
                return;
            }
            await showError(t("context.printFailed"), t("context.noPrintVerbMessage"));
        }
    }

    async createEntryShortcut(pane, entry) {
        if (!entry || entry.parent) return;
        try {
            const created = await invoke("create_shortcut", { path: entry.path });
            this.setStatus(t("context.shortcutCreated", { name: created.split(/[\\/]/).pop() || created }));
            await pane.refresh({ focusPath: created });
        } catch (error) {
            this.reportError(t("context.shortcutFailed"), error);
        }
    }

    // Paste (Ctrl+V / Ctrl+Insert / free-field menu): reads the Windows
    // clipboard file list (CF_HDROP + Preferred DropEffect) and copies it
    // into the active local pane - or moves it (deleting the sources)
    // when the clipboard content was cut. Name collisions never prompt:
    // they get the next free numbered name (Murat - 1, Datei - 2.txt).
    // Only pasting a folder into itself/a descendant is skipped.
    async pasteFromClipboard() {
        const pane = this.activePane;
        if (!pane || pane.mode !== "local") {
            this.setStatus(t("context.nothingToPaste"));
            return;
        }
        let clipboard;
        try {
            clipboard = await invoke("clipboard_get_files");
        } catch {
            this.setStatus(t("context.nothingToPaste"));
            return;
        }
        const all = clipboard?.paths || [];
        if (!all.length) {
            this.setStatus(t("context.nothingToPaste"));
            return;
        }
        const normalize = (value) => String(value).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
        const destination = normalize(pane.localPath);
        const sources = all.filter((source) => {
            const normalized = normalize(source);
            return destination !== normalized && !destination.startsWith(`${normalized}\\`);
        });
        if (!sources.length) {
            this.setStatus(t("context.pasteSelfSkipped"));
            return;
        }
        try {
            this.showProgress(t("context.pastingTitle"), t("context.pastingMessage"));
            const result = await invoke(clipboard.cut ? "move_entries" : "copy_entries", {
                sources,
                targetDir: pane.localPath,
                overwrite: false,
                overwritePaths: [],
                skipPaths: [],
                renameConflicts: true,
            });
            this.closeProgress();
            if (result.errors?.length) {
                await showError(t("context.pasteFailed"), result.errors.join("\n"));
            }
            this.setStatus(result.renamed > 0
                ? t("context.pastedAutoRenamedCount", { count: result.completed })
                : (clipboard.cut
                    ? t("context.pastedMovedCount", { count: result.completed })
                    : t("context.pastedCopiedCount", { count: result.completed })));
            this.playSuccessSound();
            await pane.refresh();
            if (clipboard.cut) {
                const other = this.otherPane(pane);
                if (other.mode === "local") await other.refresh();
            }
        } catch (error) {
            this.closeProgress();
            this.reportError(t("context.pasteFailed"), error);
        }
    }

    async showFavoritesDialog() {
        const pane = this.activePane;
        let favorites = [...(this.settings?.favorites || [])];
        let pendingOpen = null;
        await openModal({
            title: t("favorites.title"),
            width: "560px",
            body: `<div class="favorites-list"></div><p class="dialog-message favorites-empty hidden">${escapeHtml(t("favorites.empty"))}</p>`,
            buttons: [{ label: t("common.close"), value: "close", primary: true }],
            onMount: (dialog, close) => {
                const listEl = dialog.querySelector(".favorites-list");
                const emptyEl = dialog.querySelector(".favorites-empty");
                const render = () => {
                    emptyEl.classList.toggle("hidden", favorites.length > 0);
                    listEl.innerHTML = favorites.map((favorite, index) => `
                        <div class="favorite-row" data-index="${index}">
                            <span class="favorite-info"><span class="favorite-name">${escapeHtml(favorite.name)}</span><span class="favorite-path">${escapeHtml(favorite.path)}</span></span>
                            <button type="button" class="secondary favorite-open">${escapeHtml(t("common.open"))}</button>
                            <button type="button" class="danger favorite-remove">${escapeHtml(t("favorites.remove"))}</button>
                        </div>`).join("");
                    listEl.querySelectorAll(".favorite-row").forEach((row) => {
                        const favorite = favorites[Number(row.dataset.index)];
                        row.querySelector(".favorite-open")?.addEventListener("click", () => {
                            pendingOpen = favorite;
                            close(true);
                        });
                        row.querySelector(".favorite-remove")?.addEventListener("click", async () => {
                            try {
                                favorites = await invoke("favorite_remove", { path: favorite.path });
                                if (this.settings) this.settings.favorites = favorites;
                                render();
                            } catch (error) {
                                this.setStatus(String(error?.message || error), true);
                            }
                        });
                    });
                };
                render();
            },
        });
        if (pendingOpen) await this.openFavorite(pendingOpen);
    }

    // Jumps to a favorite in the active pane (folder itself, or the
    // parent folder with the file focused). Used by the Favorites dialog
    // and by the direct entries in the File menu.
    async openFavorite(favorite) {
        const pane = this.activePane;
        if (!favorite || !pane) return;
        try {
            const isDirectory = await invoke("is_directory", { path: favorite.path });
            if (isDirectory) {
                await pane.navigate(favorite.path);
            } else {
                const parent = await invoke("parent_path", { path: favorite.path });
                if (parent) await pane.navigate(parent, { focusName: favorite.name });
            }
            this.setActivePane(pane);
        } catch (error) {
            this.reportError(t("favorites.openFailed"), error);
        }
    }

    showContextMenu(pane, x, y) {
        const menu = document.getElementById("context-menu");
        const entry = pane.selectedEntry();
        const isParent = Boolean(entry?.parent);
        const isFile = Boolean(entry && !entry.directory && !entry.parent);
        const hasEntry = Boolean(entry && !isParent);
        const local = pane.mode === "local";
        const archive = pane.mode === "archive";
        const items = [];
        // Grouped layout: a group (with its separator) is only rendered
        // when it contains entries that actually work for this entry and
        // pane mode - file-only actions (Print, Lister view, Edit) are
        // hidden for folders, local-only actions (clipboard files,
        // shortcuts, printing, favorites) outside local panes, and
        // read-only archive entries get no Delete/Rename at all.
        const group = (build) => {
            const grouped = [];
            const add = (label, action, enabled = true) => grouped.push({ label, action, enabled });
            build(add);
            if (grouped.length) {
                if (items.length) items.push({ separator: true });
                items.push(...grouped);
            }
        };
        // Group 1 - open & app actions
        group((add) => {
            add(t("context.open"), () => (entry ? this.openEntry(pane, entry) : pane.enter()), Boolean(entry));
            if (hasEntry) {
                if (isFile && !archive) add(t("context.edit"), () => this.editFocused());
                if (isFile && local) {
                    add(t("context.print"), () => this.printEntry(entry));
                }
                if (local) add(t("context.addFavorite"), () => this.addSelectionToFavorites(pane));
                if (isFile && !archive) add(t("context.viewOpposite"), () => this.previewFocused());
            }
        });
        if (hasEntry) {
            // Group 2 - system & path actions
            group((add) => {
                if (isFile && local) {
                    add(t("context.openWith"), () => invoke("open_with", { path: entry.path }).catch((error) => this.reportError(t("context.openWithFailed"), error)));
                }
                if (!archive) add(t("context.copyPath"), () => this.copyEntryPathsToClipboard(pane));
                if (local) {
                    add(t("context.showInExplorer"), () => invoke("reveal_in_explorer", { path: entry.path }).catch((error) => this.reportError(t("context.explorerFailed"), error)));
                }
            });
            // Group 3 - clipboard & archive
            group((add) => {
                if (local) {
                    add(t("context.cut"), () => this.setSelectionClipboard(pane, true));
                    add(t("context.clipboardCopy"), () => this.setSelectionClipboard(pane, false));
                    add(t("context.packZip"), () => this.packZip());
                }
                if (archive || (local && isFile && entry.name.toLowerCase().endsWith(".zip"))) {
                    add(t("context.extract"), () => this.extractSelected());
                }
            });
            // Group 4 - manage
            group((add) => {
                if (local) add(t("context.createShortcut"), () => this.createEntryShortcut(pane, entry));
                if (!archive) {
                    add(t("context.delete"), () => this.deleteSelected());
                    add(t("context.rename"), () => this.renameSelected());
                }
                add(t("context.copy"), () => this.copyOrMove(false));
                add(t("context.move"), () => this.copyOrMove(true));
            });
        }
        // Pane actions (hidden files / refresh / connection / archive exit)
        group((add) => {
            if (pane.mode === "local") {
                add(t("context.toggleHiddenFiles"), () => this.toggleHidden());
                add(t("context.refresh"), () => pane.refresh());
            } else if (pane.mode === "remote") {
                add(t("context.refresh"), () => pane.refresh());
                add(t("context.disconnect"), () => this.disconnectRemote(pane), true);
            } else if (pane.mode === "archive") {
                add(t("context.leaveArchive"), () => pane.goUp(), pane.archiveHistory.length > 0 || Boolean(pane.archive?.dir));
            }
        });
        // Properties is always the very last entry (Windows properties
        // dialog for local entries, built-in dialog for remote/archive).
        if (hasEntry) {
            group((add) => {
                add(t("context.properties"), () => {
                    if (local) {
                        invoke("open_properties", { path: entry.path }).catch((error) => this.reportError(t("properties.openFailed"), error));
                    } else {
                        this.showProperties();
                    }
                });
            });
        }
        this.showContextMenuItems(items, x, y);
    }

    // Free-field "New file": prompts for a name (sensible localized
    // default), validates it and creates the empty file in the pane's
    // current folder, then focuses it. The untouched default name is
    // auto-numbered on collisions (new_file1.txt, new_file2.txt, ...);
    // a name typed by the user keeps the strict existence check.
    async showNewFileDialog(pane) {
        if (pane.mode !== "local") return;
        const defaultName = t("context.newFileDefault");
        const name = await promptText(t("context.newFileTitle"), t("context.fileNameLabel"), defaultName);
        if (!name) return;
        const trimmed = name.trim();
        if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) {
            this.setStatus(t("context.invalidFileName"), true);
            return;
        }
        let createdPath = joinLocal(pane.localPath, trimmed);
        try {
            if (trimmed === defaultName) {
                // Language-independent: the backend numbers the collision
                // whatever the localized default name looks like.
                createdPath = await invoke("create_empty_file_unique", {
                    parent: pane.localPath,
                    name: trimmed,
                });
            } else {
                if (await invoke("path_exists", { path: createdPath })) {
                    this.setStatus(t("context.fileExists", { name: trimmed }), true);
                    return;
                }
                await invoke("create_empty_file", { parent: pane.localPath, name: trimmed });
            }
        } catch (error) {
            if (String(error?.message || error).includes("ALREADY_EXISTS")) {
                this.setStatus(t("context.fileExists", { name: trimmed }), true);
            } else {
                this.reportError(t("context.newFileFailed"), error);
            }
            return;
        }
        const createdName = basename(createdPath);
        this.setStatus(t("context.fileCreated", { name: createdName }));
        await pane.refresh({ focusPath: createdPath });
    }

    // Context menu for a free field (no entry under the cursor): paste
    // (local panes, enabled only when the clipboard holds files), new
    // folder, pane actions - and Properties of the current folder as the
    // always-last entry (local panes only).
    async showFolderContextMenu(pane, x, y) {
        const local = pane.mode === "local";
        const archive = pane.mode === "archive";
        let pasteEnabled = false;
        if (local) {
            try {
                const clipboard = await invoke("clipboard_get_files");
                pasteEnabled = Boolean(clipboard?.paths?.length);
            } catch {
                pasteEnabled = false;
            }
        }
        const items = [];
        const group = (build) => {
            const grouped = [];
            const add = (label, action, enabled = true) => grouped.push({ label, action, enabled });
            build(add);
            if (grouped.length) {
                if (items.length) items.push({ separator: true });
                items.push(...grouped);
            }
        };
        group((add) => {
            if (local) add(t("context.paste"), () => this.pasteFromClipboard(), pasteEnabled);
            if (!archive) add(t("context.newFolder"), () => this.createFolder());
            if (local) add(t("context.newFile"), () => this.showNewFileDialog(pane));
        });
        group((add) => {
            if (pane.mode === "local") {
                add(t("context.toggleHiddenFiles"), () => this.toggleHidden());
                add(t("context.refresh"), () => pane.refresh());
            } else if (pane.mode === "remote") {
                add(t("context.refresh"), () => pane.refresh());
            } else if (pane.mode === "archive") {
                add(t("context.refresh"), () => pane.refresh());
                add(t("context.leaveArchive"), () => pane.goUp(), pane.archiveHistory.length > 0 || Boolean(pane.archive?.dir));
            }
        });
        if (local) {
            group((add) => {
                add(t("context.properties"), () => {
                    invoke("open_properties", { path: pane.localPath }).catch((error) => this.reportError(t("properties.openFailed"), error));
                });
            });
        }
        this.showContextMenuItems(items, x, y);
    }

    // Shared rendering/focus handling for both context menus: mnemonic
    // assignment (localized <u> letter, uniquified at runtime), safe text
    // escaping, first enabled entry focused for keyboard use.
    showContextMenuItems(items, x, y) {
        const menu = document.getElementById("context-menu");
        menu.innerHTML = "";
        // Localized mnemonics like in the menu bar: the <u> letter of the
        // translated label is the keyboard letter; duplicates within this
        // menu are reassigned to the next unused letter of the label.
        // Rendering escapes the plain text first, only the chosen letter
        // is wrapped in <u>.
        const usedMnemonics = new Set();
        const mnemonicFor = (label) => {
            const plain = String(label).replace(/<\/?u>/g, "");
            let letter = /<u>(.*?)<\/u>/.exec(String(label))?.[1]?.trim().toLowerCase() || "";
            if (!/^[a-zäöüß]$/.test(letter) || usedMnemonics.has(letter)) {
                letter = [...plain.toLowerCase()].find(
                    (character) => /^[a-zäöüß]$/.test(character) && !usedMnemonics.has(character),
                ) || "";
            }
            if (letter) usedMnemonics.add(letter);
            let html = escapeHtml(plain);
            if (letter) {
                const characters = [...plain];
                const index = characters.findIndex((character) => character.toLowerCase() === letter);
                if (index >= 0) {
                    html = `${escapeHtml(characters.slice(0, index).join(""))}<u>${escapeHtml(characters[index])}</u>${escapeHtml(characters.slice(index + 1).join(""))}`;
                }
            }
            return { letter, html };
        };
        for (const item of items) {
            if (item.separator) {
                const separator = document.createElement("div");
                separator.className = "menu-separator";
                menu.appendChild(separator);
                continue;
            }
            const element = document.createElement("div");
            element.className = `menu-item${item.enabled ? "" : " disabled"}`;
            const { letter, html } = mnemonicFor(item.label);
            element.innerHTML = html;
            if (letter) element.dataset.mnemonic = letter;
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
                <button type="button" class="secondary" id="intro-skip">${t("intro.skip")}</button>`;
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
    app.start().catch(async (error) => {
        console.error(error);
        await initI18n("en").catch(() => {});
        showError(t("startup.failed"), String(error));
    });
});
