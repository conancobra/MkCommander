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
import { t, getAvailableLanguages, getLanguage } from "./i18n.js";
import { escapeHtml } from "./util.js";
import { isDialogOpen, openModal } from "./dialogs.js";
import { toggleTerminal } from "./terminal.js";

const SHORTCUT_ROWS = [
    ["Alt+F10", "shortcut.openMenuBar"],
    ["Tab", "shortcut.switchPane"],
    ["F2", "shortcut.rename"],
    ["F3", "shortcut.previewToggle"],
    ["F4", "shortcut.editText"],
    ["Alt+F4", "shortcut.quit"],
    ["F5", "shortcut.copyPane"],
    ["F6", "shortcut.movePane"],
    ["F7", "shortcut.newFolder"],
    ["F8 / Delete", "shortcut.delete"],
    ["Enter", "shortcut.openEnter"],
    ["Backspace", "shortcut.parentFolder"],
    ["Space", "shortcut.markMoveDown"],
    ["Ctrl+A", "shortcut.selectAll"],
    ["Ctrl+M", "shortcut.markAllVisible"],
    ["Ctrl+R", "shortcut.refreshPane"],
    ["Ctrl+V / Ctrl+Insert", "shortcut.paste"],
    ["Ctrl+C", "shortcut.copyFiles"],
    ["Alt+F7", "shortcut.findFiles"],
    ["Ctrl+F", "shortcut.connectProfile"],
    ["Ctrl+Shift+F", "shortcut.favorites"],
    ["Ctrl+D", "shortcut.disconnectRemote"],
    ["Alt+W", "shortcut.playPause"],
    ["Alt+T", "shortcut.terminal"],
    ["Arrow keys", "shortcut.navigate"],
    ["PageUp / PageDown", "shortcut.pageThrough"],
    ["Home / End", "shortcut.firstLast"],
    ["Escape", "shortcut.escapeClose"],
];

function showShortcuts() {
    const rows = SHORTCUT_ROWS
        .map(([keys, action]) => `<tr><td>${keys}</td><td>${t(action)}</td></tr>`)
        .join("");
    openModal({
        title: t("help.shortcutsTitle"),
        width: "min(640px, 92vw)",
        body: `<table class="grid-table"><thead><tr><th>${t("help.keysHeader")}</th><th>${t("help.actionHeader")}</th></tr></thead><tbody>${rows}</tbody></table>
            <p class="hint">${t("help.shortcutsHint")}</p>`,
        buttons: [{ label: "Close", value: true, primary: true, cancel: true }],
    });
}

function showAbout() {
    openModal({
        title: t("help.aboutTitle"),
        width: "min(560px, 92vw)",
        body: t("help.aboutBody", { version: "3.7.17" }),
        buttons: [{ label: "Close", value: true, primary: true, cancel: true }],
    });
}

function showDeveloper() {
    openModal({
        title: t("help.developerTitle"),
        width: "min(480px, 92vw)",
        body: t("help.developerBody"),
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
        "favorites": () => app.showFavoritesDialog(),
        "bg-transfer": () => app.reopenProgress(),
        "shortcuts": () => showShortcuts(),
        "about": () => showAbout(),
        "developer": () => showDeveloper(),
    };

    const topButtonOf = (menuEl) => menuEl.querySelector(".menu-top");
    const dropdownOf = (menuEl) => menuEl.querySelector(".menu-dropdown");
    const itemsOf = (menuEl) => Array.from(menuEl.querySelectorAll(".menu-item:not(.hidden)"));

    // Localized mnemonics: the underlined letter of the currently visible
    // (translated) label becomes the keyboard letter for that entry.
    // Duplicates within one menu (or among the top-level titles) are
    // reassigned to the next unused letter found in the label, so letter
    // navigation stays unambiguous in every language.
    function syncMnemonics() {
        const letterOf = (labelEl) => labelEl.querySelector("u")?.textContent?.trim().toLowerCase() || "";
        const applyTo = (elements) => {
            const used = new Set();
            for (const element of elements) {
                const labelEl = element.classList.contains("menu-top")
                    ? element
                    : element.querySelector(".menu-label") || element;
                let letter = letterOf(labelEl);
                const text = labelEl.textContent || "";
                if (!/^[a-zäöüß]$/.test(letter) || used.has(letter)) {
                    letter = [...text.toLowerCase()].find(
                        (character) => /^[a-zäöüß]$/.test(character) && !used.has(character),
                    ) || letter;
                }
                if (/^[a-zäöüß]$/.test(letter)) {
                    element.dataset.mnemonic = letter;
                    used.add(letter);
                }
            }
        };
        applyTo(Array.from(bar.querySelectorAll(".menu-top")));
        for (const menuEl of menus) applyTo(itemsOf(menuEl));
    }

    // Direct-jump entries for saved favorites at the end of the File
    // menu (only rendered while favorites exist). Runs inside
    // syncMenuState between two mnemonic passes: the first pass assigns
    // the static items' letters, the underline chosen here uses the next
    // free letter of each name, the second pass adopts it.
    const favoritesContainer = bar.querySelector("#favorites-menu-items");
    const fileMenuEl = bar.querySelector('[data-menu="file"]');

    function syncFavoritesMenu() {
        if (!favoritesContainer) return;
        const favorites = app.settings?.favorites || [];
        if (!favorites.length) {
            favoritesContainer.innerHTML = "";
            favoritesContainer.hidden = true;
            return;
        }
        const used = new Set(
            Array.from(fileMenuEl?.querySelectorAll(".menu-item") || [])
                .filter((item) => !item.closest("#favorites-menu-items"))
                .map((item) => item.dataset.mnemonic || "")
                .filter(Boolean),
        );
        const rows = favorites.map((favorite) => {
            const name = String(favorite.name || favorite.path || "");
            const characters = [...name];
            const index = characters.findIndex((character) => {
                const letter = character.toLowerCase();
                return /^[a-zäöüß]$/.test(letter) && !used.has(letter);
            });
            let labelHtml = escapeHtml(name);
            if (index >= 0) {
                used.add(characters[index].toLowerCase());
                labelHtml = `${escapeHtml(characters.slice(0, index).join(""))}<u>${escapeHtml(characters[index])}</u>${escapeHtml(characters.slice(index + 1).join(""))}`;
            }
            return `<button type="button" class="menu-item" data-favorite-path="${escapeHtml(favorite.path)}" data-favorite-name="${escapeHtml(favorite.name)}" title="${escapeHtml(favorite.path)}"><span class="menu-label">${labelHtml}</span></button>`;
        });
        favoritesContainer.innerHTML = `<div class="menu-separator"></div>${rows.join("")}`;
        favoritesContainer.hidden = false;
    }

    function syncMenuState() {
        syncMnemonics();
        syncFavoritesMenu();
        syncMnemonics();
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
        setLanguageSubmenuOpen(false);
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
        // Direct favorite entries (File menu) jump to the stored path.
        if (item.dataset.favoritePath) {
            const favorite = { path: item.dataset.favoritePath, name: item.dataset.favoriteName || "" };
            closeMenu(false);
            app.openFavorite?.(favorite);
            return;
        }
        // The Language entry toggles its submenu instead of closing.
        if (item.dataset.action === "language") {
            toggleLanguageSubmenu();
            return;
        }
        const action = actions[item.dataset.action];
        closeMenu(false);
        action?.();
    }

    const languageSubmenu = bar.querySelector("#language-submenu");
    const languageItem = bar.querySelector('[data-action="language"]');
    let languageSubmenuOpen = false;
    let submenuIndex = -1;

    function languageLabel(name) {
        if (name === "en") return "English";
        if (name === "de") return "Deutsch";
        return name;
    }

    // One submenu row with a unique mnemonic letter: preferred is the
    // <u>-marked letter of the (translated) label, otherwise the next
    // unused letter of the plain text is underlined instead.
    function submenuRowHtml({ attrs, check, textHtml, plainText, used }) {
        let html = textHtml;
        let letter = /<u>(.*?)<\/u>/.exec(html)?.[1]?.trim().toLowerCase() || "";
        if (!/^[a-zäöüß]$/.test(letter) || used.has(letter)) {
            const at = [...plainText].findIndex(
                (character) => /^[a-zäöüß]$/.test(character.toLowerCase()) && !used.has(character.toLowerCase()),
            );
            if (at >= 0) {
                letter = plainText[at].toLowerCase();
                html = `${escapeHtml(plainText.slice(0, at))}<u>${escapeHtml(plainText[at])}</u>${escapeHtml(plainText.slice(at + 1))}`;
            }
        }
        if (letter) used.add(letter);
        return `<div class="menu-submenu-row" ${attrs} data-mnemonic="${escapeHtml(letter)}" role="menuitem" tabindex="-1"><span class="lang-check">${check}</span><span class="lang-name">${html}</span></div>`;
    }

    function buildLanguageSubmenu() {
        if (!languageSubmenu) return;
        const active = getLanguage();
        const used = new Set();
        const parts = [];
        for (const name of getAvailableLanguages()) {
            const label = languageLabel(name);
            parts.push(submenuRowHtml({
                attrs: `data-lang="${escapeHtml(name)}"${name === active ? ' data-active="true"' : ""}`,
                check: name === active ? "✓" : "",
                textHtml: escapeHtml(label),
                plainText: label,
                used,
            }));
            if (name !== "en") {
                const editHtml = t("menu.editLanguage", { language: label });
                parts.push(submenuRowHtml({
                    attrs: `data-edit="${escapeHtml(name)}"`,
                    check: "✎",
                    textHtml: editHtml,
                    plainText: editHtml.replace(/<\/?u>/g, ""),
                    used,
                }));
            }
        }
        const reloadHtml = t("menu.reloadLanguage");
        parts.push(submenuRowHtml({
            attrs: `data-reload="true"`,
            check: "",
            textHtml: reloadHtml,
            plainText: reloadHtml.replace(/<\/?u>/g, ""),
            used,
        }));
        languageSubmenu.innerHTML = parts.join("");
    }

    function submenuRows() {
        return Array.from(languageSubmenu?.querySelectorAll(".menu-submenu-row") || []);
    }

    function focusSubmenuRow(index) {
        const rows = submenuRows();
        if (!rows.length) return;
        submenuIndex = ((index % rows.length) + rows.length) % rows.length;
        rows.forEach((row, rowIndex) => row.classList.toggle("highlighted", rowIndex === submenuIndex));
        rows[submenuIndex].focus({ preventScroll: true });
    }

    function setLanguageSubmenuOpen(open, focusFirst = false) {
        languageSubmenuOpen = open;
        if (!languageSubmenu) return;
        if (open) {
            buildLanguageSubmenu();
            languageSubmenu.classList.remove("hidden");
            if (focusFirst) focusSubmenuRow(0);
        } else {
            languageSubmenu.classList.add("hidden");
            submenuIndex = -1;
            submenuRows().forEach((row) => row.classList.remove("highlighted"));
        }
    }

    function toggleLanguageSubmenu() {
        setLanguageSubmenuOpen(!languageSubmenuOpen, !languageSubmenuOpen);
    }

    async function openLocaleEditor(name) {
        let content = null;
        try {
            const response = await fetch(`locales/${name}.json`);
            if (response.ok) content = await response.text();
        } catch {
            /* backend falls back to a user-created file next to the exe */
        }
        await invoke("open_locale_editor", { name, content }).catch((error) => {
            app.setStatus(String(error?.message || error), true);
        });
    }

    async function activateSubmenuRow(row) {
        if (!row) return;
        if (row.dataset.edit) {
            await openLocaleEditor(row.dataset.edit);
            buildLanguageSubmenu();
            focusSubmenuRow(submenuIndex);
            return;
        }
        if (row.dataset.reload) {
            await app.applyLanguage(getLanguage(), { silent: true }).catch(() => {});
            buildLanguageSubmenu();
            focusSubmenuRow(submenuIndex);
            return;
        }
        const name = row.dataset.lang;
        closeMenu(false);
        await app.applyLanguage(name).catch(() => {});
    }

    languageSubmenu?.addEventListener("click", (event) => {
        const row = event.target.closest("[data-lang],[data-edit],[data-reload]");
        if (row) activateSubmenuRow(row);
    });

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
                if (item.dataset.action === "language") {
                    setLanguageSubmenuOpen(true);
                } else if (languageSubmenuOpen) {
                    setLanguageSubmenuOpen(false);
                }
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
                // Alt+T is the global terminal shortcut (handled in
                // main.js) and takes precedence over the Tools menu
                // mnemonic; every other Alt+letter mnemonic is unchanged.
                if (letter === "t") return;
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

        // Language submenu takes over navigation while it is open: arrows
        // move inside it (not in the parent Help menu), Enter/Space and
        // mnemonic letters activate the focused entry, Left/Escape go
        // back to the "Language" item without closing the Help menu.
        if (languageSubmenuOpen) {
            const rows = submenuRows();
            const inSubmenu = languageSubmenu?.contains(document.activeElement);
            const onLanguageItem = document.activeElement === languageItem;
            const stopSub = () => { event.preventDefault(); event.stopPropagation(); };
            if (key === "Escape" || key === "ArrowLeft") {
                stopSub();
                setLanguageSubmenuOpen(false);
                languageItem?.focus({ preventScroll: true });
                return;
            }
            if ((key === "ArrowDown" || key === "ArrowUp") && (inSubmenu || onLanguageItem)) {
                stopSub();
                const direction = key === "ArrowDown" ? 1 : -1;
                focusSubmenuRow(submenuIndex < 0 ? (direction > 0 ? 0 : rows.length - 1) : submenuIndex + direction);
                return;
            }
            if (inSubmenu && (key === "Enter" || key === " ")) {
                stopSub();
                activateSubmenuRow(rows[submenuIndex]);
                return;
            }
            if (inSubmenu && key.length === 1 && /[a-zäöüß]/i.test(key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
                const row = rows.find((entry) => entry.dataset.mnemonic === key.toLowerCase());
                if (row) {
                    stopSub();
                    activateSubmenuRow(row);
                    return;
                }
            }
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
            // Right on the highlighted "Language" entry opens its submenu
            // and moves focus straight into it.
            if (key === "ArrowRight" && highlightedIndex >= 0
                && items[highlightedIndex]?.dataset.action === "language") {
                setLanguageSubmenuOpen(true, true);
                return;
            }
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
        } else if (key.length === 1 && /[a-zäöüß]/i.test(key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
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
