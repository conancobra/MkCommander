// Classic top menu bar (replaces the former top and function button bars).
//
// Categorization rule for new functions - assign each new menu entry to
// exactly one category, in this priority order:
//   File        - operations on the selected entry/entries themselves
//                 (view, edit, copy, move, create, delete, rename, pack,
//                 extract). Tie-breaker: if it acts on the selection, File.
//   Edit        - selection/marking of list entries
//                 (select all, mark all, mark/unmark).
//   View        - how panes/lists are displayed (hidden files, refresh,
//                 swap panes, preview-related display state).
//   Connections - remote session lifecycle (connect, reconnect, disconnect).
//   Tools       - operations beyond a single entry plus integrations
//                 (find, compare, synchronize, mise, integrated terminal).
//   Help        - documentation and about dialogs only; no actions here.
// Every top-level title and every item carries one unique mnemonic letter
// per menu (see data-mnemonic in index.html; underline via <u>). Alt+F10
// opens the menu bar; Alt+<top-level letter> opens that menu directly.
// The top-level initials F, E, V, C, T, H are reserved: no dropdown item
// may use one of them as its mnemonic, and each letter occurs at most once
// per dropdown.
import { invoke } from "./api.js";
import { isDialogOpen, openModal } from "./dialogs.js";
import { toggleTerminal } from "./terminal.js";

const SHORTCUT_ROWS = [
    ["Alt+F10", "Open menu bar"],
    ["Tab", "Switch active pane"],
    ["F2", "Rename"],
    ["F3", "Preview / close preview"],
    ["F4", "Edit text file"],
    ["F5", "Copy to other pane"],
    ["F6", "Move to other pane"],
    ["F7", "New folder"],
    ["F8 / Delete", "Delete"],
    ["Enter", "Open / enter folder"],
    ["Backspace", "Parent folder"],
    ["Space", "Mark and move down"],
    ["Ctrl+A", "Select all"],
    ["Ctrl+M", "Mark all visible"],
    ["Ctrl+R", "Refresh active pane"],
    ["Alt+F7", "Find files"],
    ["Ctrl+F", "Connect to a saved profile"],
    ["Ctrl+D", "Disconnect remote (when connected)"],
    ["Alt+W", "Play/pause preview media"],
    ["Arrow keys", "Navigate lists and open menus"],
    ["PageUp / PageDown", "Page through the list"],
    ["Home / End", "First / last entry"],
    ["Escape", "Close menu, preview, terminal or dialog"],
];

function showShortcuts() {
    const rows = SHORTCUT_ROWS
        .map(([keys, action]) => `<tr><td>${keys}</td><td>${action}</td></tr>`)
        .join("");
    openModal({
        title: "Keyboard shortcuts",
        width: "min(640px, 92vw)",
        body: `<table class="grid-table"><thead><tr><th>Keys</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>
            <p class="hint">Menus: Alt+F10 opens the menu bar. Arrow keys move between menus and items,
            Enter runs a command, and the underlined letter jumps straight to a menu or item.</p>`,
        buttons: [{ label: "Close", value: true, primary: true, cancel: true }],
    });
}

function showAbout() {
    openModal({
        title: "About MkCommander",
        width: "min(560px, 92vw)",
        body: `<p><strong>MkCommander 3.7.6</strong> — native dual-pane file manager for Windows 10/11
            (Rust + Tauri 2, no Java runtime, no Electron).</p>
            <p>Features: local, FTP/FTPS/SFTP and archive panels; F3 preview (text, image, PDF,
            audio/video); F4 editor; multi-rename; find; compare and synchronize; ZIP/7z archives.</p>
            <p>Integrations: <strong>Mise packages</strong> (Tools menu) for global tool management with
            live search and automatic installation, an <strong>integrated terminal</strong> (Tools menu,
            opens in the active pane), and a per-pane <strong>Git bar</strong> (clone, fetch, pull, push,
            remotes and ls-remote) below each file list.</p>
            <p>Settings live in %APPDATA%\\MkCommander\\settings.json; passwords are DPAPI-encrypted.
            Source: https://github.com/conancobra/MkCommander</p>`,
        buttons: [{ label: "Close", value: true, primary: true, cancel: true }],
    });
}

function showDeveloper() {
    openModal({
        title: "Developer",
        width: "min(480px, 92vw)",
        body: `<p><strong>Murat Kartal</strong></p>
            <p>E-Mail: <a class="developer-link" href="mailto:cityconpany@googlemail.com" data-external>cityconpany@googlemail.com</a></p>
            <p>Website: <a class="developer-link" href="http://muratti.bplaced.net" data-external>http://muratti.bplaced.net</a></p>`,
        buttons: [{ label: "Close", value: true, primary: true, cancel: true }],
        onMount(dialog) {
            // Open externally instead of navigating the app window itself.
            dialog.querySelectorAll("a[data-external]").forEach((link) => {
                link.addEventListener("click", (event) => {
                    event.preventDefault();
                    invoke("open_url", { url: link.href }).catch(() => {});
                });
            });
        },
    });
}

export function initMenuBar(app) {
    const bar = document.getElementById("menubar");
    if (!bar) return;
    const menus = Array.from(bar.querySelectorAll(".menu"));
    let openMenuEl = null;
    // Single shared highlight state for the open menu: mouse hover and
    // arrow keys both read/write this index, so exactly one item is ever
    // highlighted (yellow) and the keyboard continues from the hovered
    // position. -1 means no item is highlighted yet.
    let highlightedIndex = -1;

    const actions = {
        "view": () => app.previewFocused(),
        "edit": () => app.editFocused(),
        "copy": () => app.copyOrMove(false),
        "move": () => app.copyOrMove(true),
        "mkdir": () => app.createFolder(),
        "delete": () => app.deleteSelected(),
        "rename": () => app.renameSelected(),
        "multirename": () => app.showMultiRename(),
        "pack": () => app.packZip(),
        "extract": () => app.extractSelected(),
        "select-all": () => app.activePane?.selectAll(),
        "mark-all": () => app.activePane?.markAllVisible(),
        "mark": () => {
            const pane = app.activePane;
            if (!pane) return;
            pane.toggleMark(pane.selectedIndex);
            pane.moveSelection(1);
        },
        "hidden": () => app.toggleHidden(),
        "refresh": () => app.activePane?.refresh(),
        "refresh-both": () => app.refreshBoth(),
        "swap": () => app.swapPanes(),
        "connect": () => app.showConnectionDialog(),
        "reconnect": () => app.reconnectLast(),
        "disconnect": () => app.disconnectRemote(app.remotePane(), { silent: false }),
        "find": () => app.showFindDialog(),
        "compare": () => app.showFileSync(),
        "sync": () => app.showDirectorySync(),
        "mise": () => app.showMiseDialog(),
        "terminal": () => toggleTerminal(app),
        "bg-transfer": () => app.reopenProgress(),
        "shortcuts": () => showShortcuts(),
        "about": () => showAbout(),
        "developer": () => showDeveloper(),
    };

    const topButtonOf = (menuEl) => menuEl.querySelector(".menu-top");
    const dropdownOf = (menuEl) => menuEl.querySelector(".menu-dropdown");
    const itemsOf = (menuEl) => Array.from(menuEl.querySelectorAll(".menu-item:not(.hidden)"));

    function syncMenuState() {
        const disconnect = bar.querySelector('[data-action="disconnect"]');
        disconnect?.classList.toggle("hidden", !app.remotePane());
        const bgTransfer = bar.querySelector('[data-action="bg-transfer"]');
        bgTransfer?.classList.toggle("hidden", !app.backgroundTransfer);
    }

    function clearHighlight(menuEl) {
        menuEl?.querySelectorAll(".menu-item.highlighted")
            .forEach((item) => item.classList.remove("highlighted"));
    }

    function setHighlight(menuEl, index) {
        clearHighlight(menuEl);
        highlightedIndex = index;
        const item = itemsOf(menuEl)[index];
        if (!item) return;
        item.classList.add("highlighted");
        item.focus({ preventScroll: true });
    }

    function closeMenu(refocusTop = false) {
        if (!openMenuEl) return;
        dropdownOf(openMenuEl).hidden = true;
        topButtonOf(openMenuEl).setAttribute("aria-expanded", "false");
        const top = topButtonOf(openMenuEl);
        clearHighlight(openMenuEl);
        highlightedIndex = -1;
        openMenuEl = null;
        if (refocusTop) top?.focus({ preventScroll: true });
    }

    function openMenu(menuEl, focusItem = false) {
        if (openMenuEl && openMenuEl !== menuEl) closeMenu(false);
        openMenuEl = menuEl;
        syncMenuState();
        dropdownOf(menuEl).hidden = false;
        topButtonOf(menuEl).setAttribute("aria-expanded", "true");
        clearHighlight(menuEl);
        highlightedIndex = -1;
        if (focusItem) setHighlight(menuEl, 0);
    }

    function activateItem(item) {
        const action = actions[item.dataset.action];
        closeMenu(false);
        action?.();
    }

    for (const menuEl of menus) {
        const top = topButtonOf(menuEl);
        top.addEventListener("click", () => {
            if (openMenuEl === menuEl) closeMenu(false);
            else openMenu(menuEl, false);
        });
        top.addEventListener("mouseenter", () => {
            if (openMenuEl && openMenuEl !== menuEl) openMenu(menuEl, false);
        });
        for (const item of itemsOf(menuEl)) {
            item.addEventListener("click", () => activateItem(item));
            // Mouse hover takes over the single shared highlight (and DOM
            // focus); a stationary cursor does not steal it back from the
            // arrow keys, because mouseenter only fires on real movement.
            item.addEventListener("mouseenter", () => {
                if (openMenuEl !== menuEl) return;
                const index = itemsOf(menuEl).indexOf(item);
                if (index >= 0) setHighlight(menuEl, index);
            });
        }
    }

    document.addEventListener("click", (event) => {
        if (openMenuEl && !bar.contains(event.target)) closeMenu(false);
    });

    // Capture-phase handling: while a menu is open, navigation keys belong
    // to the menu (main.js pane keyboard handling must not see them), and
    // Alt+F10 / Alt+<letter> activate the bar when it is closed.
    document.addEventListener("keydown", (event) => {
        const key = event.key || "";
        const altOnly = event.altKey && !event.ctrlKey && !event.metaKey;

        if (key === "F10" && altOnly) {
            if (isDialogOpen()) return;
            event.preventDefault();
            event.stopPropagation();
            openMenu(menus[0], true);
            return;
        }

        if (!openMenuEl) {
            if (altOnly && key.length === 1 && !isDialogOpen()) {
                const letter = key.toLowerCase();
                const menuEl = menus.find((menu) => topButtonOf(menu)?.dataset.mnemonic === letter);
                if (menuEl) {
                    event.preventDefault();
                    event.stopPropagation();
                    openMenu(menuEl, true);
                }
            }
            return;
        }

        if (isDialogOpen()) {
            closeMenu(false);
            return;
        }

        const target = event.target;
        const typing = target instanceof HTMLElement
            && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");
        if (typing && target !== topButtonOf(openMenuEl) && !itemsOf(openMenuEl).includes(target)) {
            closeMenu(false);
            return;
        }

        if (key === "Tab") {
            // Close the menu and let the event continue (pane switching).
            closeMenu(false);
            return;
        }

        const items = itemsOf(openMenuEl);
        const topIndex = menus.indexOf(openMenuEl);
        const stop = () => {
            event.preventDefault();
            event.stopPropagation();
        };

        if (key === "Escape") {
            stop();
            closeMenu(true);
        } else if (key === "ArrowRight" || key === "ArrowLeft") {
            stop();
            const direction = key === "ArrowRight" ? 1 : -1;
            const next = menus[(topIndex + direction + menus.length) % menus.length];
            openMenu(next, false);
            topButtonOf(next)?.focus({ preventScroll: true });
        } else if (key === "ArrowDown" || key === "ArrowUp") {
            stop();
            if (!items.length) return;
            const direction = key === "ArrowDown" ? 1 : -1;
            const nextIndex = highlightedIndex < 0
                ? (direction > 0 ? 0 : items.length - 1)
                : (highlightedIndex + direction + items.length) % items.length;
            setHighlight(openMenuEl, nextIndex);
        } else if (key === "Home" || key === "End") {
            stop();
            if (!items.length) return;
            setHighlight(openMenuEl, key === "Home" ? 0 : items.length - 1);
        } else if (key === "Enter" || key === " ") {
            stop();
            if (highlightedIndex >= 0 && items[highlightedIndex]) activateItem(items[highlightedIndex]);
            else openMenu(openMenuEl, true);
        } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const letter = key.toLowerCase();
            const item = items.find((entry) => entry.dataset.mnemonic === letter);
            stop();
            if (item) activateItem(item);
            else {
                const menuEl = menus.find((menu) => topButtonOf(menu)?.dataset.mnemonic === letter);
                if (menuEl && menuEl !== openMenuEl) {
                    openMenu(menuEl, false);
                    topButtonOf(menuEl)?.focus({ preventScroll: true });
                }
            }
        }
    }, true);

    syncMenuState();
    app.refreshMenuBar = syncMenuState;
}
