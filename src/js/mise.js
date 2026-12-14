// mise package manager dialog: live package search, action shortcuts, and a
// streaming output console. The Rust side owns all process execution.
import { invoke, listen } from "./api.js";
import { openModal, showConfirm } from "./dialogs.js";
import { createConsole } from "./terminal.js";
import { debounce, escapeHtml } from "./util.js";

const INSTALL_URL = "https://mise.jdx.dev";

const state = {
    dialog: null,
    el: null,
    status: null,
    packages: [],
    selected: -1,
    query: "",
    searchSeq: 0,
    searchDebounce: null,
    jobSeq: 0,
    running: null,
    autoInstallTried: false,
    listener: null,
    console: null,
};

const BODY_HTML = `
<div class="mise-dialog">
    <div class="mise-statusbar">
        <span id="mise-version" class="mise-version">Checking mise…</span>
        <span class="spacer"></span>
        <span class="mise-hint">Enter installs globally · Esc closes</span>
    </div>
    <div id="mise-missing" class="mise-missing hidden">
        <p><strong>mise is not installed.</strong></p>
        <p id="mise-missing-text">MkCommander can install it automatically with winget or the official mise installer.</p>
        <div class="mise-missing-actions">
            <button type="button" id="mise-install" class="primary">Install mise now</button>
            <button type="button" id="mise-site" class="secondary">Open ${INSTALL_URL}</button>
        </div>
    </div>
    <div id="mise-main" class="mise-main">
        <div class="mise-search-row">
            <input id="mise-search" type="search" spellcheck="false" autocomplete="off"
                placeholder="Search packages (node, python, ripgrep, …)" autofocus />
            <span id="mise-count" class="mise-count">Loading…</span>
        </div>
        <div id="mise-packages" class="mise-packages" role="listbox" aria-label="mise packages" tabindex="0"></div>
        <div id="mise-actions" class="mise-actions">
            <button type="button" class="primary" data-mise-command="use">Use globally</button>
            <button type="button" data-mise-command="upgrade">Upgrade all</button>
            <button type="button" data-mise-command="install">Install configured</button>
            <button type="button" data-mise-command="outdated">Outdated</button>
            <button type="button" data-mise-command="ls">Installed</button>
            <button type="button" data-mise-command="doctor">Doctor</button>
            <button type="button" data-mise-command="self-update">Update mise</button>
            <button type="button" data-mise-command="prune">Prune</button>
            <button type="button" data-mise-command="cache-clear">Clear cache</button>
        </div>
    </div>
    <div class="mise-output-header">
        <span>Output</span>
        <span class="spacer"></span>
        <span id="mise-running-label" class="mise-running hidden"></span>
        <button type="button" id="mise-cancel" class="secondary hidden">Cancel</button>
        <button type="button" id="mise-clear" class="secondary">Clear</button>
    </div>
    <pre id="mise-output" class="mise-output" aria-live="polite" aria-label="mise output"></pre>
</div>`;

function errorText(error) {
    if (typeof error === "string") return error;
    if (error && typeof error.message === "string") return error.message;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

function ensureListener() {
    if (!state.listener) {
        state.listener = listen("mise-output", (event) => {
            const payload = event.payload || {};
            if (!state.running || payload.jobId !== state.running.id) return;
            const kind = payload.stream === "stderr" ? "stderr" : payload.stream === "info" ? "dim" : "stdout";
            appendLine(payload.line, kind);
        });
    }
    return state.listener;
}

function setStatusText(text, kind = "") {
    if (!state.el) return;
    state.el.version.textContent = text;
    state.el.version.className = `mise-version ${kind}`.trim();
}

function renderStatus() {
    if (!state.el) return;
    if (state.status?.installed) {
        const version = state.status.version || "version unknown";
        setStatusText(`mise ${version} · ${state.status.path || ""}`, "installed");
        state.el.version.title = state.status.path || "";
    } else {
        setStatusText("mise is not installed", "missing");
        state.el.version.title = INSTALL_URL;
    }
}

function showMissing(message = "") {
    if (!state.el) return;
    state.el.missing.classList.remove("hidden");
    state.el.main.classList.add("hidden");
    if (message) state.el.missingText.textContent = message;
}

function hideMissing() {
    if (!state.el) return;
    state.el.missing.classList.add("hidden");
    state.el.main.classList.remove("hidden");
}

function clearOutput() {
    state.console?.clear();
}

function appendLine(text, kind = "stdout") {
    state.console?.append(text, kind);
}

function updateRunningUi() {
    if (!state.el) return;
    const running = Boolean(state.running);
    state.el.cancel.classList.toggle("hidden", !running);
    state.el.running.classList.toggle("hidden", !running);
    state.el.running.textContent = running ? `${state.running.label}…` : "";
    state.el.actions.querySelectorAll("button").forEach((button) => {
        button.disabled = running;
    });
    if (state.el.install) state.el.install.disabled = running;
}

function startJob(label) {
    if (state.running) return null;
    const id = `mise-${Date.now()}-${++state.jobSeq}`;
    state.running = { id, label };
    updateRunningUi();
    return id;
}

function finishJob() {
    state.running = null;
    updateRunningUi();
}

function selectPackage(index) {
    if (!state.el || !state.packages[index]) return;
    state.selected = index;
    state.el.list.querySelectorAll(".mise-package").forEach((row) => {
        const active = Number(row.dataset.index) === index;
        row.classList.toggle("selected", active);
        row.setAttribute("aria-selected", active ? "true" : "false");
    });
    state.el.list.querySelector(".mise-package.selected")?.scrollIntoView({ block: "nearest" });
}

// Shared package-list navigation for the search field and the list itself:
// ArrowUp/Down wrap around, PageUp/PageDown move by a visible page and
// clamp at the ends. Returns true when the key was handled.
function handlePackageKeys(event) {
    if (!state.packages.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        let next = state.selected + direction;
        if (next < 0) next = state.packages.length - 1;
        if (next >= state.packages.length) next = 0;
        selectPackage(next);
        return true;
    }
    if (event.key === "PageDown" || event.key === "PageUp") {
        event.preventDefault();
        event.stopPropagation();
        const rowHeight = state.el.list.querySelector(".mise-package")?.offsetHeight || 26;
        const page = Math.max(1, Math.floor(state.el.list.clientHeight / rowHeight) - 1);
        const direction = event.key === "PageDown" ? 1 : -1;
        const current = state.selected < 0 ? (direction > 0 ? -1 : 0) : state.selected;
        const next = Math.max(0, Math.min(state.packages.length - 1, current + direction * page));
        selectPackage(next);
        return true;
    }
    return false;
}

function renderPackages(result) {
    if (!state.el) return;
    const query = state.query.trim();
    if (!result.packages.length) {
        const message = query
            ? `No packages found for “${escapeHtml(query)}”. Press Enter to try installing it.`
            : "No packages found.";
        state.el.list.innerHTML = `<div class="mise-empty">${message}</div>`;
        state.selected = -1;
    } else {
        state.el.list.innerHTML = result.packages.map((pkg, index) => {
            const description = pkg.description || (pkg.url ? "" : "");
            const title = pkg.url ? `${description} — ${pkg.url}` : description;
            return `<div class="mise-package" role="option" aria-selected="false" data-index="${index}" title="${escapeHtml(title)}">
                <span class="mise-package-name">${escapeHtml(pkg.name)}</span>
                <span class="mise-package-desc">${escapeHtml(description)}</span>
            </div>`;
        }).join("");
        state.selected = -1;
        if (query) selectPackage(0);
    }
    if (result.truncated) {
        state.el.count.textContent = `${result.packages.length} of ${result.total} packages`;
    } else {
        state.el.count.textContent = `${result.total} package${result.total === 1 ? "" : "s"}`;
    }
}

async function loadPackages(query) {
    if (!state.el) return;
    const seq = ++state.searchSeq;
    state.query = query;
    state.el.count.textContent = "Searching…";
    try {
        const result = await invoke("mise_search", { query });
        if (seq !== state.searchSeq || !state.el) return;
        state.packages = Array.isArray(result.packages) ? result.packages : [];
        renderPackages(result);
    } catch (error) {
        if (seq !== state.searchSeq || !state.el) return;
        state.packages = [];
        state.selected = -1;
        state.el.list.innerHTML = `<div class="mise-empty error">${escapeHtml(errorText(error))}</div>`;
        state.el.count.textContent = "Search failed";
    }
}

async function refreshStatus(reloadPackages) {
    if (!state.el) return;
    try {
        const status = await invoke("mise_status");
        if (!state.el) return;
        state.status = status;
        renderStatus();
        if (status.installed) {
            hideMissing();
            if (reloadPackages) await loadPackages("");
        } else {
            showMissing("mise was not found. MkCommander can install it automatically with winget or the official mise installer.");
            if (reloadPackages && !state.autoInstallTried) {
                state.autoInstallTried = true;
                await installMise();
            }
        }
    } catch (error) {
        if (!state.el) return;
        setStatusText(`mise status check failed: ${errorText(error)}`, "missing");
    }
}

async function runJob(args, label) {
    if (!state.status?.installed) {
        appendLine("mise is not installed.", "error");
        return null;
    }
    const id = startJob(label);
    if (!id) {
        appendLine("A mise command is already running.", "warn");
        return null;
    }
    appendLine(`$ ${label}`, "command");
    let result = null;
    try {
        result = await invoke("mise_run", { jobId: id, args });
    } catch (error) {
        appendLine(errorText(error), "error");
    } finally {
        finishJob();
    }
    if (result) {
        if (result.cancelled) appendLine("Cancelled.", "warn");
        else if (result.timedOut) appendLine("The command timed out.", "error");
        else if (result.success) appendLine(`✓ ${label} completed.`, "ok");
        else {
            const code = result.exitCode === null || result.exitCode === undefined ? "" : ` (exit code ${result.exitCode})`;
            appendLine(`✗ ${label} failed${code}.`, "error");
        }
    }
    await refreshStatus(false);
    return result;
}

async function runUse(name) {
    const value = String(name || "").trim();
    if (!value) {
        appendLine("Select a package or type a package name first.", "warn");
        return;
    }
    if (/\s/.test(value) || value.startsWith("-")) {
        appendLine("That is not a valid mise package name.", "error");
        return;
    }
    await runJob(["use", "--yes", "-g", value], `mise use -g ${value}`);
}

function installSelectedOrQuery() {
    const selected = state.packages[state.selected];
    if (selected) {
        runUse(selected.name);
        return;
    }
    const query = state.el?.search.value.trim() || "";
    if (query) runUse(query);
    else appendLine("Select a package or type a package name first.", "warn");
}

async function installMise() {
    if (state.running) return;
    const jobId = startJob("Installing mise");
    if (!jobId) return;
    clearOutput();
    appendLine("$ Installing mise (winget, then the official installer)", "command");
    let outcome;
    try {
        outcome = await invoke("mise_install", { jobId });
    } catch (error) {
        outcome = { success: false, message: errorText(error), status: null };
    } finally {
        finishJob();
    }
    if (!state.el) return;
    if (outcome?.success && outcome.status?.installed) {
        state.status = outcome.status;
        renderStatus();
        hideMissing();
        appendLine("✓ mise is installed. Loading packages…", "ok");
        await loadPackages("");
    } else {
        if (outcome?.status) state.status = outcome.status;
        renderStatus();
        showMissing(outcome?.message || `Automatic installation failed. Install mise from ${INSTALL_URL}.`);
        appendLine(`✗ ${outcome?.message || "mise installation failed."}`, "error");
    }
    updateRunningUi();
}

async function cancelRunning() {
    if (!state.running) return;
    const jobId = state.running.id;
    appendLine("Cancelling…", "warn");
    try {
        await invoke("mise_cancel", { jobId });
    } catch (error) {
        appendLine(errorText(error), "error");
    }
}

async function openSite() {
    try {
        await invoke("mise_open_site");
    } catch (error) {
        appendLine(errorText(error), "error");
    }
}

async function confirmAndRun(args, label, title, message) {
    const confirmed = await showConfirm(title, message, {
        okLabel: label,
        danger: true,
    });
    if (confirmed) await runJob(args, label);
}

function handleAction(command) {
    switch (command) {
        case "use":
            installSelectedOrQuery();
            break;
        case "upgrade":
            runJob(["upgrade", "--yes"], "mise upgrade");
            break;
        case "install":
            runJob(["install", "--yes"], "mise install");
            break;
        case "outdated":
            runJob(["outdated"], "mise outdated");
            break;
        case "ls":
            runJob(["ls", "-g"], "mise ls -g");
            break;
        case "doctor":
            runJob(["doctor"], "mise doctor");
            break;
        case "self-update":
            runJob(["self-update", "--yes"], "mise self-update");
            break;
        case "prune":
            confirmAndRun(
                ["prune"],
                "mise prune",
                "Prune unused tools",
                "mise will delete tool versions that no config or tracked stub uses. Continue?",
            );
            break;
        case "cache-clear":
            confirmAndRun(
                ["cache", "clear"],
                "mise cache clear",
                "Clear mise cache",
                "Delete mise's download and cache data? Installed tools are kept.",
            );
            break;
        default:
            break;
    }
}

function setup(dialog, finish, body) {
    state.dialog = dialog;
    state.packages = [];
    state.selected = -1;
    state.query = "";
    state.running = null;
    state.autoInstallTried = false;
    state.searchSeq += 1;
    state.el = {
        version: body.querySelector("#mise-version"),
        missing: body.querySelector("#mise-missing"),
        missingText: body.querySelector("#mise-missing-text"),
        install: body.querySelector("#mise-install"),
        site: body.querySelector("#mise-site"),
        main: body.querySelector("#mise-main"),
        search: body.querySelector("#mise-search"),
        count: body.querySelector("#mise-count"),
        list: body.querySelector("#mise-packages"),
        actions: body.querySelector("#mise-actions"),
        output: body.querySelector("#mise-output"),
        running: body.querySelector("#mise-running-label"),
        cancel: body.querySelector("#mise-cancel"),
        clear: body.querySelector("#mise-clear"),
    };
    state.console = createConsole(state.el.output);

    state.searchDebounce = debounce(() => {
        if (!state.el) return;
        loadPackages(state.el.search.value.trim());
    }, 180);

    state.el.search.addEventListener("input", () => {
        state.searchDebounce();
    });
    state.el.search.addEventListener("keydown", (event) => {
        if (handlePackageKeys(event)) return;
        if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            installSelectedOrQuery();
        }
    });

    // Tab order inside this dialog: search field -> package list (this
    // container is the single Tab stop for the whole list) -> buttons.
    // Shift+Tab walks the same way backwards. Entering the list selects
    // the first entry when nothing is selected yet.
    state.el.list.addEventListener("focusin", () => {
        if (state.selected < 0 && state.packages.length) selectPackage(0);
    });
    state.el.list.addEventListener("keydown", (event) => {
        if (handlePackageKeys(event)) return;
        if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            installSelectedOrQuery();
        }
    });

    state.el.list.addEventListener("mousedown", (event) => {
        if (event.target.closest(".mise-package")) event.preventDefault();
    });
    state.el.list.addEventListener("click", (event) => {
        const row = event.target.closest(".mise-package");
        if (!row) return;
        const index = Number(row.dataset.index);
        if (Number.isInteger(index) && state.packages[index]) {
            selectPackage(index);
            state.el.search.focus();
        }
    });
    state.el.list.addEventListener("dblclick", (event) => {
        const row = event.target.closest(".mise-package");
        if (!row) return;
        const index = Number(row.dataset.index);
        if (Number.isInteger(index) && state.packages[index]) {
            selectPackage(index);
            runUse(state.packages[index].name);
        }
    });

    state.el.actions.addEventListener("click", (event) => {
        const button = event.target.closest("button[data-mise-command]");
        if (button) handleAction(button.dataset.miseCommand);
    });
    // Free resizing via the visible grip in the dialog's bottom-right
    // corner. Title-bar dragging (dialogs.js) and focus handling are
    // untouched; size is clamped to the viewport with sensible minima.
    const resizeHandle = document.createElement("div");
    resizeHandle.className = "mise-resize-handle";
    resizeHandle.title = "Resize window";
    dialog.appendChild(resizeHandle);
    resizeHandle.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const startY = event.clientY;
        const startWidth = dialog.offsetWidth;
        const startHeight = dialog.offsetHeight;
        const move = (moveEvent) => {
            const width = Math.max(560, Math.min(window.innerWidth * 0.96, startWidth + (moveEvent.clientX - startX)));
            const height = Math.max(420, Math.min(window.innerHeight * 0.94, startHeight + (moveEvent.clientY - startY)));
            dialog.style.width = `${width}px`;
            dialog.style.height = `${height}px`;
        };
        const stop = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", stop);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", stop);
    });

    state.el.cancel.addEventListener("click", () => cancelRunning());
    state.el.clear.addEventListener("click", () => clearOutput());
    state.el.install.addEventListener("click", () => installMise());
    state.el.site.addEventListener("click", () => openSite());

    const footer = dialog.querySelector(".dialog-buttons");
    footer.querySelector('[data-value="site"]')?.addEventListener("click", () => openSite());
    footer.querySelector('[data-value="close"]')?.addEventListener("click", async () => {
        if (state.running) {
            const confirmed = await showConfirm(
                "Close mise",
                "A mise command is still running. Cancel it and close the window?",
                { okLabel: "Cancel command and close", danger: true },
            );
            if (!confirmed) return;
            await cancelRunning();
        }
        finish(null);
    });

    dialog.addEventListener("close", () => {
        if (state.running) {
            invoke("mise_cancel", { jobId: state.running.id }).catch(() => {});
            state.running = null;
        }
        state.searchSeq += 1;
        state.dialog = null;
        state.el = null;
        state.console = null;
        state.packages = [];
        state.selected = -1;
        state.query = "";
        state.status = null;
    });

    appendLine("Ready.", "dim");
    refreshStatus(true);
}

export async function openMiseDialog() {
    if (state.dialog?.open) {
        state.dialog.focus();
        return;
    }
    await ensureListener();
    return openModal({
        title: "mise — Global Tool Manager",
        className: "mise-modal",
        width: "min(1040px, 96vw)",
        body: BODY_HTML,
        buttons: [
            { label: INSTALL_URL, value: "site", secondary: true, keepOpen: true, mnemonic: "m" },
            { spacer: true },
            { label: "Close", value: "close", cancel: true, keepOpen: true, mnemonic: "c" },
        ],
        onMount(dialog, finish, body) {
            setup(dialog, finish, body);
        },
    });
}
