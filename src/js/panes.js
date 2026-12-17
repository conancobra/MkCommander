// Dual-pane file list: local, remote and archive browsing.
import { invoke } from "./api.js";
import { t } from "./i18n.js";
import { openModal, showConfirm } from "./dialogs.js";
import { PreviewController } from "./preview.js";
import {
    basename,
    escapeHtml,
    extensionOf,
    fileIcon,
    formatSize,
    wildcardMatches,
} from "./util.js";

const ROW_HEIGHT = 23;

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Pane Git bar: [action dropdown] -> [text field with the full, editable
// git command] -> [run icon button] -> [output dialog after every run].
// Selecting an action prefills the text field with its template; manual
// edits are never overwritten by later template syncs. Execution
// tokenizes the text field (quote-aware); the backend allowlist in
// terminal.rs (validate_git_args) remains the security boundary.
// ---------------------------------------------------------------------------

const GIT_ACTIONS = [
    { id: "clone", label: "git.action.clone", template: "git clone Link" },
    { id: "init", label: "git.action.init", template: "git init" },
    { id: "remote-add", label: "git.action.remoteAdd", template: "git remote add origin Link" },
    { id: "status", label: "git.action.status", template: "git status" },
    { id: "status-s", label: "git.action.statusS", template: "git status -s" },
    { id: "checkout-b", label: "git.action.checkoutB", template: "git checkout -b Branchname" },
    { id: "branch-create", label: "git.action.branchCreate", template: "git branch Branchname" },
    { id: "checkout", label: "git.action.checkout", template: "git checkout Branchname" },
    { id: "branch-list", label: "git.action.branchList", template: "git branch" },
    { id: "branch-v", label: "git.action.branchV", template: "git branch -v" },
    { id: "add-dot", label: "git.action.addDot", template: "git add ." },
    { id: "commit", label: "git.action.commit", template: 'git commit -m "Nachricht"' },
    { id: "push", label: "git.action.push", template: "git push" },
    { id: "push-u", label: "git.action.pushU", template: "git push -u origin Branchname" },
    { id: "pull", label: "git.action.pull", template: "git pull" },
    { id: "fetch", label: "git.action.fetch", template: "git fetch" },
    { id: "merge", label: "git.action.merge", template: "git merge Branchname" },
    { id: "branch-d", label: "git.action.branchD", template: "git branch -d Branchname" },
    { id: "branch-D", label: "git.action.branchBigD", template: "git branch -D Branchname" },
    { id: "push-delete", label: "git.action.pushDelete", template: "git push origin --delete Branchname" },
    { id: "log", label: "git.action.log", template: "git log" },
    { id: "log-oneline", label: "git.action.logOneline", template: "git log --oneline" },
    { id: "diff", label: "git.action.diff", template: "git diff" },
    { id: "stash", label: "git.action.stash", template: "git stash" },
    { id: "stash-pop", label: "git.action.stashPop", template: "git stash pop" },
    { id: "stash-list", label: "git.action.stashList", template: "git stash list" },
    { id: "reset", label: "git.action.reset", template: "git reset" },
    { id: "reset-hard", label: "git.action.resetHard", template: "git reset --hard" },
];

const GIT_ACTIONS_BY_ID = new Map(GIT_ACTIONS.map((action) => [action.id, action]));

// Template placeholder tokens that must be replaced before running.
const GIT_PLACEHOLDERS = new Set(["Link", "Branchname", "Nachricht"]);

// Quote-aware tokenizer for the editable command text: whitespace splits,
// "..." and '...' group (backslash escapes inside double quotes).
// Returns { tokens, error } - error is set on unbalanced quotes.
function tokenizeGitCommand(text) {
    const tokens = [];
    let current = "";
    let started = false;
    let quote = null;
    const value = String(text || "");
    for (let index = 0; index < value.length; index++) {
        const character = value[index];
        if (quote) {
            if (character === "\\" && quote === '"' && index + 1 < value.length) {
                current += value[++index];
            } else if (character === quote) {
                quote = null;
            } else {
                current += character;
            }
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            started = true;
        } else if (/\s/.test(character)) {
            if (started) { tokens.push(current); current = ""; started = false; }
        } else {
            current += character;
            started = true;
        }
    }
    if (quote) return { tokens: [], error: "unbalanced" };
    if (started) tokens.push(current);
    return { tokens, error: "" };
}

// Quotes a token for the live preview when it contains whitespace or
// quotes (or when forceQuote is set, e.g. commit messages).
function quoteGitToken(token, forceQuote = false) {
    const value = String(token ?? "");
    if (!forceQuote && value && !/[\s"\\]/.test(value)) return value;
    return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function parentLocal(path) {
    const normalized = String(path || "").replace(/[\\/]+$/, "");
    if (!normalized || /^[A-Za-z]:$/.test(normalized)) return null;
    const index = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
    if (index < 0) return null;
    const parent = normalized.slice(0, index);
    if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
    return parent || null;
}

function parentRemote(path) {
    const normalized = String(path || "").replace(/\/+$/, "");
    if (!normalized || normalized === "/") return null;
    const index = normalized.lastIndexOf("/");
    return index <= 0 ? "/" : normalized.slice(0, index);
}

export class Pane {
    constructor(side, app) {
        this.side = side;
        this.app = app;
        this.el = document.getElementById(`pane-${side}`);
        this.mode = "local";
        this.localPath = "";
        this.remoteDir = "";
        this.remoteInfo = null;
        this.archive = null;
        this.archiveHistory = [];
        this.allEntries = [];
        this.entries = [];
        this.filter = "";
        this.showHidden = this.app.showHiddenFiles !== false;
        this.selectedIndex = -1;
        this.anchorIndex = -1;
        this.selection = new Set();
        this.marks = { local: new Set(), remote: new Set(), archive: new Set() };
        this.pendingFocus = null;
        this.loading = false;
        this.renderScheduled = false;
        this.preview = new PreviewController(this);

        this.pathInput = this.el.querySelector(".path-input");
        this.driveBox = this.el.querySelector(".drive");
        this.driveBtn = this.el.querySelector(".drive-btn");
        this.driveMenu = this.el.querySelector(".drive-menu");
        this.driveBar = this.el.querySelector(".drive-bar");
        this.driveStorage = this.el.querySelector(".drive-storage");
        this.driveStorageText = this.el.querySelector(".drive-storage-text");
        this.driveStorageFill = this.el.querySelector(".drive-storage-fill");
        this.driveOpen = false;
        this.driveHighlight = -1;
        this.driveActiveRoot = "";
        this.filterInput = this.el.querySelector(".filter-input");
        this.cloneInput = this.el.querySelector(".clone-input");
        this.gitInputHighlight = this.el.querySelector(".git-input-highlight");
        this.gitCommandSelect = this.el.querySelector(".git-command-select");
        this.gitRunButton = this.el.querySelector(".git-run-btn");
        this.gitLastTemplate = "";
        this.gitForceRefill = false;
        this.cloning = false;
        this.gitContext = null;
        this.gitContextDir = "";
        this.body = this.el.querySelector(".list-body");
        // Programmatisch fokussierbar (nicht per Tab erreichbar), damit
        // setActivePane() und restorePaneFocus() den Tastaturfokus sauber
        // auf das aktive Panel setzen können.
        this.body.tabIndex = -1;
        this.spacer = this.el.querySelector(".list-spacer");
        this.rows = this.el.querySelector(".list-rows");
        this.badge = this.el.querySelector(".pane-remote-badge");

        this.wireEvents();
    }

    get other() {
        return this.app.otherPane(this);
    }

    markSet() {
        return this.marks[this.mode];
    }

    currentDir() {
        if (this.mode === "local") return this.localPath;
        if (this.mode === "remote") return this.remoteDir;
        return this.archive ? this.archive.dir : "";
    }

    canGoUp() {
        if (this.mode === "local") return Boolean(parentLocal(this.localPath));
        if (this.mode === "remote") return this.remoteDir !== "/" && this.remoteDir !== "";
        return this.archiveHistory.length > 0 || Boolean(this.archive && this.archive.dir);
    }

    displayPath() {
        if (this.mode === "local") return this.localPath;
        if (this.mode === "remote") {
            return this.remoteInfo
                ? `${this.remoteInfo.protocol}://${this.remoteInfo.host}${this.remoteDir}`
                : this.remoteDir;
        }
        if (!this.archive) return "";
        return this.archive.root + (this.archive.dir ? `\\${this.archive.dir.replaceAll("/", "\\")}` : "");
    }

    updatePathBar() {
        this.pathInput.value = this.displayPath();
        this.el.classList.toggle("remote", this.mode === "remote");
        this.el.classList.toggle("archive", this.mode === "archive");
        this.el.classList.toggle("local", this.mode === "local");
        if (this.remoteInfo) {
            this.badge.textContent = `${this.remoteInfo.protocol} ${this.remoteInfo.host}`;
        } else {
            this.badge.textContent = "";
        }
        // Keep the drive short display (C:\) in sync with every navigation,
        // not only with explicit drive changes.
        this.updateDriveOptions();
    }

    wireEvents() {
        this.el.addEventListener("mousedown", () => this.app.setActivePane(this), true);
        this.rows.addEventListener("click", (event) => this.onRowClick(event));
        this.rows.addEventListener("dblclick", (event) => {
            const rowElement = event.target.closest(".file-row");
            if (!rowElement) return;
            const index = Number(rowElement.dataset.index);
            const entry = this.entries[index];
            if (entry?.parent) {
                this.goUp();
            } else if (entry) {
                this.app.openEntry(this, entry);
            }
        });
        // Das eigene Kontextmenü wird über die rechte Maustaste geöffnet
        // (mousedown). Der native contextmenu-Event wird global im
        // Capture-Modus unterdrückt, deshalb darf hier kein contextmenu-
        // Listener mehr verwendet werden.
        // Right-click handling lives on the whole scroll container (not
        // only on the rows element): the rows/spacer do not cover the
        // empty viewport area below the last entry, so a rows-only
        // handler would miss free-field clicks entirely. Hit-test the
        // row here: no row -> folder context menu for the current path
        // (never fall back to the previously selected entry).
        this.body.addEventListener("mousedown", (event) => {
            if (event.button !== 2) return;
            event.preventDefault();
            event.stopPropagation();
            const rowElement = event.target.closest(".file-row");
            if (!rowElement) {
                this.app.showFolderContextMenu(this, event.clientX, event.clientY);
                return;
            }
            const index = Number(rowElement.dataset.index);
            if (!this.selection.has(this.keyOf(this.entries[index]))) {
                this.selectIndex(index);
            } else {
                this.selectedIndex = index;
                this.render();
            }
            this.app.showContextMenu(this, event.clientX, event.clientY);
        });
        this.body.addEventListener("scroll", () => this.scheduleRender(), { passive: true });
        this.body.addEventListener("click", (event) => {
            if (!event.target.closest(".file-row")) {
                this.selection.clear();
                this.render();
                this.afterSelectionChanged();
            }
        });
        // Execution is triggered only by the run icon button at the right
        // end of the bar (many commands are composed from the dropdowns
        // alone) - Enter in the text field no longer runs anything.
        this.gitRunButton?.addEventListener("click", () => this.runGitCommand());
        this.cloneInput?.addEventListener("input", () => this.updateGitPreview());
        this.cloneInput?.addEventListener("scroll", () => {
            if (this.gitInputHighlight && this.cloneInput) {
                this.gitInputHighlight.scrollLeft = this.cloneInput.scrollLeft;
            }
        });
        this.gitCommandSelect?.addEventListener("change", () => this.applyGitTemplate());
        // Re-clicking the already-selected entry fires no "change" event;
        // the click (deferred until the popup selection has committed)
        // still reapplies that action's template.
        this.gitCommandSelect?.addEventListener("click", () => {
            setTimeout(() => this.applyGitTemplate(), 0);
        });
        this.updateGitPreview();
        this.pathInput.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                this.navigateFromInput(this.pathInput.value);
                this.body.focus();
            } else if (event.key === "Escape") {
                this.pathInput.value = this.displayPath();
                this.body.focus();
            }
        });
        this.pathInput.addEventListener("blur", () => {
            this.pathInput.value = this.displayPath();
        });
        this.driveBtn?.addEventListener("click", (event) => {
            if (this.driveBtn.disabled) return;
            event.stopPropagation();
            this.setDriveOpen(!this.driveOpen, !this.driveOpen);
        });
        this.driveMenu?.addEventListener("click", (event) => {
            const row = event.target.closest(".drive-option");
            if (row) this.selectDrive(row.dataset.root);
        });
        this.driveBar?.addEventListener("click", (event) => {
            const button = event.target.closest("[data-root]");
            if (button) this.selectDrive(button.dataset.root);
        });
        this.driveBox?.addEventListener("keydown", (event) => {
            if (this.mode !== "local" || this.driveBtn?.disabled) return;
            if (event.key === "Tab") {
                if (this.driveOpen) this.setDriveOpen(false);
                return;
            }
            const rows = this.driveRows();
            if (!this.driveOpen) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    event.stopPropagation();
                    this.setDriveOpen(true, true);
                    if (event.key === "ArrowUp") this.focusDriveRow(rows.length - 1);
                }
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                this.setDriveOpen(false);
                this.driveBtn?.focus({ preventScroll: true });
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                event.stopPropagation();
                const current = this.driveHighlight >= 0
                    ? this.driveHighlight
                    : rows.findIndex((row) => row.dataset.root === this.driveActiveRoot);
                const base = current >= 0 ? current : 0;
                this.focusDriveRow(event.key === "ArrowDown" ? base + 1 : base - 1);
            } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                const row = event.target.closest?.(".drive-option")
                    || rows[this.driveHighlight]
                    || rows.find((entry) => entry.dataset.root === this.driveActiveRoot)
                    || rows[0];
                if (row) this.selectDrive(row.dataset.root);
            }
        });
        document.addEventListener("click", (event) => {
            if (this.driveOpen && this.driveBox && !this.driveBox.contains(event.target)) {
                this.setDriveOpen(false);
            }
        });
        this.filterInput.addEventListener("input", () => {
            this.filter = this.filterInput.value.trim();
            this.rebuildView({ keepSelection: true });
        });
        this.el.querySelector(".btn-up").addEventListener("click", () => this.goUp());
        this.el.querySelector(".btn-refresh").addEventListener("click", () => this.refresh());
        this.el.querySelector(".btn-browse").addEventListener("click", () => this.browse());
        this.el.querySelector(".btn-show-list").addEventListener("click", () => {
            this.preview.close();
            this.app.setStatus(t("git.fileListShown"));
            // This pane shows its list again and becomes the active pane,
            // also when activated by keyboard from the Tab cycle.
            this.app.setActivePane(this);
        });
        this.el.querySelectorAll(".list-header [data-col]").forEach((header) => {
            header.addEventListener("click", () => {
                const column = header.dataset.col;
                if (column === "mark") return;
                this.app.setSort(column);
            });
        });
        const observer = new ResizeObserver(() => this.scheduleRender());
        observer.observe(this.body);
    }

    setActive(active) {
        this.el.classList.toggle("active", active);
    }

    async browse() {
        if (this.mode !== "local") {
            this.app.setStatus(t("panes.folderSelectionLocalOnly"));
            return;
        }
        try {
            const selected = await invoke("pick_folder", {
                title: t("panes.chooseFolder"),
                defaultPath: this.localPath || null,
            });
            if (selected) {
                await this.navigate(selected);
            }
        } catch (error) {
            this.app.reportError(t("panes.folderSelectionFailed"), error);
        }
    }

    async navigateFromInput(value) {
        const target = String(value || "").trim();
        if (!target) return;
        if (this.mode === "archive" && this.archive) {
            if (target.toLowerCase().startsWith(this.archive.root.toLowerCase())) {
                let relative = target.slice(this.archive.root.length).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
                await this.navigateArchive(relative);
                return;
            }
            this.app.setStatus(t("panes.archiveReadonlyNav"));
            this.updatePathBar();
            return;
        }
        if (this.mode === "remote") {
            const normalized = target.replaceAll("\\", "/");
            const prefix = this.remoteInfo
                ? `${this.remoteInfo.protocol}://${this.remoteInfo.host}`
                : "";
            const directory = prefix && normalized.toLowerCase().startsWith(prefix.toLowerCase())
                ? normalized.slice(prefix.length) || "/"
                : normalized;
            await this.navigate(directory.startsWith("/") ? directory : `/${directory}`);
            return;
        }
        const normalized = target.replaceAll("/", "\\").replace(/\\+$/, "");
        const finalPath = /^[A-Za-z]:$/.test(normalized) ? `${normalized}\\` : normalized;
        await this.navigate(finalPath);
    }

    async navigate(target, options = {}) {
        this.app.closeQuickSearch?.();
        if (this.mode === "archive") {
            return this.navigateArchive(target, options);
        }
        if (this.mode === "remote") {
            const previous = this.remoteDir;
            try {
                this.app.setStatus(t("panes.openingPath", { target }));
                const entries = await invoke("remote_list", { directory: target });
                this.remoteDir = target;
                this.allEntries = entries;
                this.marks.remote.clear();
                this.remoteInfo = await invoke("remote_info");
                this.preview.close();
                this.rebuildView({ focusName: options.focusName || null, preserveKey: null });
                this.updatePathBar();
                this.app.setStatus(t("panes.remoteDirLabel", { target }));
            } catch (error) {
                this.remoteDir = previous;
                this.updatePathBar();
                this.reportError(t("panes.remoteDirOpenFailed"), error);
            }
            return;
        }

        const previous = this.localPath;
        try {
            this.app.setStatus(t("panes.openingPath", { target }));
            const entries = await invoke("list_local", {
                path: target,
                showHidden: this.showHidden,
            });
            this.localPath = target;
            this.allEntries = entries;
            this.marks.local.clear();
            this.preview.close();
            this.rebuildView({
                focusName: options.focusName || null,
                focusPath: options.focusPath || null,
                preserveKey: options.preserveKey || null,
            });
            this.updatePathBar();
            this.app.rememberDirectory(this, target);
            this.app.setStatus(t("panes.itemsInDir", { count: entries.length, target }));
        } catch (error) {
            this.localPath = previous;
            this.updatePathBar();
            this.reportError(t("panes.dirOpenFailed"), error);
        }
    }

    async navigateArchive(directory, options = {}) {
        if (!this.archive) return;
        try {
            const entries = await invoke("archive_list", {
                sessionId: this.archive.sessionId,
                directory,
            });
            this.archive.dir = directory;
            this.allEntries = entries;
            this.marks.archive.clear();
            this.preview.close();
            this.rebuildView({
                focusName: options.focusName || null,
                focusPath: options.focusPath || null,
                preserveKey: options.preserveKey || null,
            });
            this.updatePathBar();
            this.app.setStatus(t("panes.archiveDirLabel", { directory: directory || "/" }));
        } catch (error) {
            this.reportError(t("panes.archiveDirOpenFailed"), error);
        }
    }

    async goUp() {
        if (this.mode === "archive") {
            return this.leaveArchiveStep();
        }
        if (this.mode === "remote") {
            if (this.remoteDir === "/") {
                this.app.setStatus(t("panes.alreadyRemoteRoot"));
                return;
            }
            const focusName = basename(this.remoteDir);
            const parent = parentRemote(this.remoteDir);
            await this.navigate(parent || "/", { focusName });
            return;
        }
        const parent = parentLocal(this.localPath);
        if (!parent) {
            this.app.setStatus(t("panes.alreadyDriveRoot"));
            return;
        }
        const focusName = basename(this.localPath);
        await this.navigate(parent, { focusName });
    }

    async leaveArchiveStep() {
        if (!this.archive) return;
        if (this.archive.dir) {
            const current = this.archive.dir;
            this.markSet().clear();
            const slash = current.lastIndexOf("/");
            await this.navigateArchive(slash <= 0 ? "" : current.slice(0, slash), {
                focusPath: current,
            });
            return;
        }
        const closingRoot = this.archive.root;
        try {
            await invoke("archive_close", { sessionId: this.archive.sessionId });
        } catch {
            /* session already gone */
        }
        if (this.archiveHistory.length) {
            this.archive = this.archiveHistory.pop();
            this.mode = "archive";
            this.remoteInfo = null;
            try {
                this.allEntries = await invoke("archive_list", {
                    sessionId: this.archive.sessionId,
                    directory: this.archive.dir,
                });
            } catch (error) {
                this.reportError(t("panes.archiveReopenFailed"), error);
                this.allEntries = [];
            }
            this.rebuildView({ preserveKey: null });
            this.updatePathBar();
            this.app.setStatus(t("panes.returnedArchive"));
            return;
        }
        this.archive = null;
        this.mode = "local";
        this.remoteInfo = null;
        this.markSet().clear();
        this.updatePathBar();
        await this.refresh({ focusPath: closingRoot });
        this.app.setStatus(t("panes.archiveClosed"));
    }

    async openArchive(path) {
        const result = await invoke("archive_open", { path });
        if (this.mode === "archive" && this.archive) {
            this.archiveHistory.push(this.archive);
        }
        this.mode = "archive";
        this.archive = {
            sessionId: result.sessionId,
            root: result.root,
            name: result.name,
            dir: "",
        };
        this.allEntries = result.entries;
        this.preview.close();
        this.rebuildView({ preserveKey: null });
        this.updatePathBar();
        this.app.setStatus(t("panes.archiveInfo", { name: result.name, count: result.fileCount, truncated: result.truncated ? t("panes.truncatedSuffix") : "" }));
    }

    // Prefills the text field with the selected action's template. A
    // manually edited command (differs from the last prefill) is kept
    // as-is instead of being overwritten.
    applyGitTemplate() {
        const input = this.cloneInput;
        const action = GIT_ACTIONS_BY_ID.get(this.gitCommandSelect?.value || "") || null;
        if (!input || !action) return;
        const current = input.value.trim();
        // After an execution the force-refill flag (set in runGitCommand's
        // finally) makes the next selection overwrite unconditionally.
        const manual = !this.gitForceRefill && current && current !== this.gitLastTemplate;
        this.gitForceRefill = false;
        if (!manual) {
            input.value = action.template;
            this.gitLastTemplate = action.template;
        }
        this.updateGitPreview();
    }

    // Parses the editable command text into argv and checks placeholders.
    gitCommandState() {
        const rawText = this.cloneInput?.value || "";
        const { tokens, error } = tokenizeGitCommand(rawText);
        const args = tokens[0] === "git" ? tokens.slice(1) : tokens;
        const placeholders = args.filter((token) => GIT_PLACEHOLDERS.has(token));
        let problem = error ? t("git.unbalancedQuotes") : "";
        if (!problem && !args.length) problem = t("git.enterCommand");
        else if (!problem && args[0].startsWith("-")) problem = t("git.invalidCommand");
        else if (!problem && placeholders.length) {
            problem = t("git.replacePlaceholder", { placeholder: placeholders[0] });
        }
        return { valid: !problem, problem, args, placeholders, textRelevant: true };
    }

    // Renders the highlight overlay under the transparent input: the
    // command in normal color, unchanged template placeholders
    // (Link/Branchname/"Nachricht") in red. Replaced text automatically
    // returns to normal color because only exact placeholder tokens match.
    syncGitHighlight() {
        const highlight = this.gitInputHighlight;
        const input = this.cloneInput;
        if (!highlight || !input) return;
        const text = input.value;
        const pattern = /"Nachricht"(?=\s|$)|(?<![\w])Link(?![\w])|(?<![\w])Branchname(?![\w])/g;
        let html = "";
        let lastIndex = 0;
        for (const match of text.matchAll(pattern)) {
            html += escapeHtml(text.slice(lastIndex, match.index));
            html += `<span class="git-placeholder-token">${escapeHtml(match[0])}</span>`;
            lastIndex = match.index + match[0].length;
        }
        html += escapeHtml(text.slice(lastIndex));
        highlight.innerHTML = html;
        highlight.scrollLeft = input.scrollLeft;
    }

    // Highlights the text field while the command still contains a
    // placeholder (or is otherwise incomplete/invalid).
    updateGitPreview() {
        this.syncGitHighlight();
        const state = this.gitCommandState();
        if (this.cloneInput) {
            const highlighted = Boolean(state.problem && this.cloneInput.value.trim());
            this.cloneInput.classList.toggle("invalid", highlighted);
            this.cloneInput.setAttribute("aria-invalid", String(highlighted));
            this.cloneInput.title = state.problem
                || t("git.inputTitle");
        }
        return state;
    }


    // Modal output dialog shown after every Git bar execution: title
    // shows the executed command and working directory, body shows the
    // complete stdout/stderr in a scrollable monospace area with
    // Copy/Close (Escape closes via the Cancel button of openModal).
    showGitOutputDialog({ args, cwd, result }) {
        const command = "git " + args.map((token) => quoteGitToken(token)).join(" ");
        const stdout = String(result?.stdout || "").replace(/\r\n/g, "\n").trimEnd();
        const stderr = String(result?.stderr || "").replace(/\r\n/g, "\n").trimEnd();
        const combined = [stdout, stderr].filter(Boolean).join("\n");
        const failed = !result?.success;
        const displayText = combined || (failed ? t("git.noOutput") : t("git.successNoOutput"));
        const exitLine = failed
            ? `<p class="dialog-message dialog-error">Git failed${result?.exitCode === null || result?.exitCode === undefined ? "" : ` (exit code ${escapeHtml(result.exitCode)})`}.</p>`
            : "";
        openModal({
            title: `${command} — ${cwd}`,
            width: "min(720px, 94vw)",
            body: `
                <p class="git-output-cwd">${escapeHtml(t("git.workingDirectory", { path: cwd }))}</p>
                ${exitLine}
                <pre class="git-output" tabindex="0" autofocus>${escapeHtml(displayText)}</pre>`,
            buttons: [
                { label: t("common.copy"), value: "copy", keepOpen: true },
                { label: t("common.close"), value: "close", primary: true, cancel: true },
            ],
            onMount: (dialog) => {
                const copyButton = dialog.querySelector('[data-value="copy"]');
                copyButton?.addEventListener("click", async () => {
                    try {
                        await navigator.clipboard.writeText(combined);
                    } catch {
                        const area = document.createElement("textarea");
                        area.value = combined;
                        area.style.position = "fixed";
                        area.style.opacity = "0";
                        document.body.appendChild(area);
                        area.select();
                        try { document.execCommand("copy"); } catch { /* ignore */ }
                        area.remove();
                    }
                    const original = copyButton.innerHTML;
                    copyButton.textContent = t("common.copied");
                    setTimeout(() => { copyButton.innerHTML = original; }, 1200);
                });
            },
        });
    }

    // Runs the editable Git bar command in this pane's current local
    // directory. After every execution (success or failure) the output
    // dialog shows the full stdout/stderr with a clear status hint;
    // progress lines arrive via the shared mise-output event and the
    // pane refreshes itself on success.
    async runGitCommand() {
        const input = this.cloneInput;
        if (!input || this.cloning) return;
        // Strict check before executing: a command must be present and
        // every template placeholder (Link/Branchname/"Nachricht") must
        // have been replaced by the user.
        const state = this.updateGitPreview();
        if (!state.valid) {
            this.app.setStatus(state.problem, true);
            input.focus({ preventScroll: true });
            return;
        }
        if (this.mode !== "local" || !this.localPath) {
            this.app.setStatus(t("git.onlyLocal"), true);
            return;
        }
        const { args } = state;
        let outputDialogOpened = false;
        const directory = this.localPath;
        const jobId = `git-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this.cloning = true;
        input.disabled = true;
        if (this.gitRunButton) this.gitRunButton.disabled = true;
        this.app.setStatus(t("git.running", { args: args.slice(1).join(" "), directory }));
        this.app.cloneJobs?.set(jobId, (payload) => {
            if (payload.line) this.app.setStatus(t("git.lineOutput", { line: payload.line }));
        });
        const handleGitResult = async (result) => {
            outputDialogOpened = true;
            if (result.success) {
                if (this.mode === "local" && this.localPath === directory) {
                    await this.refresh();
                }
                this.app.setStatus(t("git.finished", { args: args.slice(1).join(" ") }));
            } else {
                const lines = String(result.stderr || result.stdout || "")
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean);
                const detail = lines[lines.length - 1] || "";
                const code = result.exitCode === null || result.exitCode === undefined
                    ? ""
                    : ` (exit code ${result.exitCode})`;
                this.app.setStatus(`Git failed${code}${detail ? `: ${detail}` : ""}`, true);
            }
            this.showGitOutputDialog({ args, cwd: directory, result });
        };
        const showGitFailure = (detail) => {
            outputDialogOpened = true;
            this.app.setStatus(t("git.failedGeneric", { error: detail }), true);
            this.showGitOutputDialog({
                args,
                cwd: directory,
                result: {
                    success: false,
                    exitCode: null,
                    stdout: "",
                    stderr: detail,
                },
            });
        };
        try {
            const result = await invoke("git_exec", { jobId, args, cwd: directory });
            await handleGitResult(result);
        } catch (error) {
            const message = String(error?.message || error);
            if (!message.includes("GIT_NOT_FOUND")) {
                showGitFailure(message);
                return;
            }
            // Git is missing: offer the winget installation, wait for it,
            // then retry the original command once.
            const confirmed = await showConfirm(
                t("git.missingTitle"),
                t("git.missingMessage"),
                { okLabel: t("git.installButton") },
            );
            if (!confirmed) {
                showGitFailure(t("git.missingMessage"));
                return;
            }
            this.app.showProgress(t("git.installingTitle"), t("git.installingMessage"));
            try {
                await invoke("install_git");
            } catch (installError) {
                this.app.closeProgress();
                this.app.setStatus(t("git.installFailed"), true);
                showGitFailure(String(installError?.message || installError));
                return;
            }
            this.app.closeProgress();
            try {
                const retry = await invoke("git_exec", { jobId, args, cwd: directory });
                this.app.setStatus(t("git.installedMessage"));
                await handleGitResult(retry);
            } catch (retryError) {
                const retryMessage = String(retryError?.message || retryError);
                this.app.setStatus(t("git.installFailed"), true);
                showGitFailure(retryMessage.includes("GIT_NOT_FOUND") ? t("git.installFailed") : retryMessage);
            }
        } finally {
            this.cloning = false;
            if (this.gitRunButton) this.gitRunButton.disabled = false;
            input.disabled = false;
            // Clean state reset after every execution (output dialog may
            // be open or already closed): the current text becomes the
            // new baseline, the next dropdown selection always refills
            // the text field (even for the same entry - the dropdown is
            // reset to its empty placeholder so "change" fires again),
            // and no "manual edit" freeze carries over from this run.
            this.gitLastTemplate = input.value.trim();
            this.gitForceRefill = true;
            if (this.gitCommandSelect) this.gitCommandSelect.value = "";
            this.updateGitPreview();
            this.app.cloneJobs?.delete(jobId);
            if (!outputDialogOpened) input.focus({ preventScroll: true });
        }
    }

    async refresh(options = {}) {
        this.app.closeQuickSearch?.();
        if (this.loading) return;
        this.loading = true;
        try {
            if (this.mode === "local") {
                if (!this.localPath) return;
                const entries = await invoke("list_local", {
                    path: this.localPath,
                    showHidden: this.showHidden,
                });
                this.allEntries = entries;
            } else if (this.mode === "remote") {
                if (!this.remoteDir) return;
                const entries = await invoke("remote_list", { directory: this.remoteDir });
                this.allEntries = entries;
                this.remoteInfo = await invoke("remote_info");
            } else if (this.archive) {
                this.allEntries = await invoke("archive_list", {
                    sessionId: this.archive.sessionId,
                    directory: this.archive.dir,
                });
            }
            const previousKey = options.preserveKey === undefined
                ? this.currentKey()
                : options.preserveKey;
            this.preview.close();
            this.rebuildView({
                focusName: options.focusName || null,
                focusPath: options.focusPath || null,
                preserveKey: previousKey,
            });
            this.updatePathBar();
            // File operations change free space: refresh drive data
            // (throttled/deduplicated in the app layer).
            this.app.refreshDrives?.();
        } catch (error) {
            this.reportError(t("panes.refreshFailed"), error);
        } finally {
            this.loading = false;
        }
    }

    currentKey() {
        const entry = this.entries[this.selectedIndex];
        return entry && !entry.parent ? this.keyOf(entry) : null;
    }

    keyOf(entry) {
        if (!entry) return "";
        if (entry.parent) return "..";
        return entry.path || entry.name;
    }

    computeView() {
        const parent = this.canGoUp()
            ? {
                  name: "..",
                  parent: true,
                  directory: true,
                  size: 0,
                  modified: "",
                  modifiedMs: 0,
                  extension: "",
                  path: null,
              }
            : null;
        let list = this.allEntries.filter((entry) => {
            if (entry.parent) return false;
            if (!this.filter) return true;
            const pattern = this.filter.includes("*") || this.filter.includes("?")
                ? this.filter
                : `*${this.filter}*`;
            return wildcardMatches(pattern, entry.name);
        });

        const left = parent ? [parent] : [];
        const columns = this.app.sortColumn;
        const direction = this.app.sortAsc ? 1 : -1;
        list.sort((a, b) => {
            if (a.directory !== b.directory) return a.directory ? -1 : 1;
            let result = 0;
            if (columns === "size") {
                result = (Number(a.size) || 0) - (Number(b.size) || 0);
            } else if (columns === "modified") {
                result = (Number(a.modifiedMs) || 0) - (Number(b.modifiedMs) || 0);
            } else if (columns === "ext") {
                result = (a.extension || extensionOf(a.name)).localeCompare(b.extension || extensionOf(b.name), undefined, { sensitivity: "base" });
                if (result === 0) {
                    result = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
                }
            } else {
                result = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
            }
            return result * direction;
        });
        return left.concat(list);
    }

    rebuildView({ focusName = null, focusPath = null, preserveKey = null } = {}) {
        const scrollTop = this.body.scrollTop;
        let targetKey = preserveKey;
        if (!targetKey && this.selectedIndex >= 0) {
            const previous = this.entries[this.selectedIndex];
            if (previous && !previous.parent) targetKey = this.keyOf(previous);
        }
        this.entries = this.computeView();
        if (this.mode === "archive") {
            this.entries = this.entries.map((entry) =>
                entry.parent
                    ? entry
                    : {
                          ...entry,
                          extension: entry.extension ?? extensionOf(entry.name),
                          modified: entry.modified || "-",
                      },
            );
        }

        let targetIndex = -1;
        if (focusPath) {
            targetIndex = this.entries.findIndex((entry) => !entry.parent && entry.path === focusPath);
        }
        if (targetIndex < 0 && focusName) {
            targetIndex = this.entries.findIndex((entry) => !entry.parent && entry.name.toLowerCase() === String(focusName).toLowerCase());
        }
        if (targetIndex < 0 && targetKey) {
            targetIndex = this.entries.findIndex((entry) => !entry.parent && this.keyOf(entry) === targetKey);
        }
        if (targetIndex < 0) {
            targetIndex = this.entries.length ? (this.entries[0].parent ? 1 : 0) : -1;
            if (targetIndex >= this.entries.length) targetIndex = this.entries.length - 1;
        }

        this.selection.clear();
        this.selectedIndex = targetIndex;
        this.anchorIndex = targetIndex;
        if (targetIndex >= 0 && this.entries[targetIndex]) {
            this.selection.add(this.keyOf(this.entries[targetIndex]));
        }
        this.body.scrollTop = scrollTop;
        this.render();
        this.scrollToIndex(targetIndex, false);
        this.updateFooter();
        this.afterSelectionChanged();
        this.app.updateSortIndicators();
    }

    scheduleRender() {
        if (this.renderScheduled) return;
        this.renderScheduled = true;
        requestAnimationFrame(() => {
            this.renderScheduled = false;
            this.render();
        });
    }

    render() {
        const total = this.entries.length;
        const height = this.body.clientHeight || 400;
        const scrollTop = this.body.scrollTop;
        const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 6);
        const visible = Math.ceil(height / ROW_HEIGHT) + 12;
        const end = Math.min(total, start + visible);
        this.spacer.style.height = `${Math.max(total * ROW_HEIGHT, 1)}px`;

        if (total === 0) {
            this.rows.style.transform = "translateY(0px)";
            const message = this.loading ? t("panes.loading") : t("panes.emptyFolder");
            this.rows.innerHTML = `<div class="empty-hint">${escapeHtml(message)}</div>`;
            return;
        }

        let html = "";
        for (let index = start; index < end; index += 1) {
            const entry = this.entries[index];
            const key = this.keyOf(entry);
            const classes = ["file-row"];
            if (entry.directory) classes.push("directory");
            if (entry.parent) classes.push("parent");
            if (this.markSet().has(key)) classes.push("marked");
            if (this.selection.has(key)) classes.push("selected");
            if (index === this.selectedIndex) classes.push("focused");
            const size = entry.directory ? "<DIR>" : formatSize(entry.size);
            html += `
                <div class="${classes.join(" ")}" data-index="${index}" data-key="${escapeHtml(key)}">
                    <div class="cell-name">
                        <span class="type-icon">${fileIcon(entry)}</span>
                        <span class="name-text">${escapeHtml(entry.name)}</span>
                    </div>
                    <div class="cell-ext">${escapeHtml(entry.extension || "")}</div>
                    <div class="cell-size">${escapeHtml(size)}</div>
                    <div class="cell-modified">${escapeHtml(entry.modified || "")}</div>
                </div>`;
        }
        this.rows.style.transform = `translateY(${start * ROW_HEIGHT}px)`;
        this.rows.innerHTML = html;
    }

    onRowClick(event) {
        const rowElement = event.target.closest(".file-row");
        if (!rowElement) return;
        const index = Number(rowElement.dataset.index);
        const entry = this.entries[index];
        if (!entry) return;
        if (event.shiftKey && this.anchorIndex >= 0) {
            this.selectRange(this.anchorIndex, index);
            return;
        } else if (event.ctrlKey || event.metaKey) {
            const key = this.keyOf(entry);
            if (this.selection.has(key) && this.selection.size > 1) {
                this.selection.delete(key);
            } else {
                this.selection.add(key);
            }
            this.selectedIndex = index;
            this.anchorIndex = index;
        } else if (!entry.parent && event.target.closest(".type-icon")) {
            // Icon click toggles the mark exactly like Space (cursor
            // follows the click, then advances one row). The in-place
            // updates keep the row DOM nodes alive so a second click on
            // the same icon still reaches the native dblclick handler
            // and opens the entry.
            this.selectedIndex = index;
            this.anchorIndex = index;
            this.toggleMark(index, { inPlace: true });
            this.selectIndex(Math.min(this.entries.length - 1, index + 1), { inPlace: true });
            return;
        } else {
            // In-place aktualisieren statt neu zu rendern: Ein render() würde
            // die Zeilen-Knoten ersetzen und damit den nativen dblclick
            // (zwei Klicks auf dasselbe Element) verhindern.
            this.selectIndex(index, { inPlace: true });
            return;
        }
        this.updateRowClasses();
        this.updateFooter();
        this.afterSelectionChanged();
    }

    // Aktualisiert Auswahl-/Fokus-/Markierungs-Klassen auf den vorhandenen
    // Zeilen-Knoten, ohne das DOM neu aufzubauen.
    updateRowClasses() {
        const marked = this.markSet();
        this.rows.querySelectorAll(".file-row").forEach((row) => {
            const index = Number(row.dataset.index);
            const entry = this.entries[index];
            if (!entry) return;
            const key = this.keyOf(entry);
            row.classList.toggle("selected", this.selection.has(key));
            row.classList.toggle("focused", index === this.selectedIndex);
            row.classList.toggle("marked", marked.has(key));
        });
    }

    selectIndex(index, options = {}) {
        if (index < 0 || index >= this.entries.length) return;
        this.selectedIndex = index;
        if (!options.extend) {
            this.selection.clear();
            this.selection.add(this.keyOf(this.entries[index]));
            this.anchorIndex = index;
        }
        if (options.inPlace) {
            this.updateRowClasses();
        } else {
            this.render();
        }
        this.scrollToIndex(index, true);
        this.updateFooter();
        this.afterSelectionChanged();
    }

    selectByKey(key) {
        const index = this.entries.findIndex((entry) => this.keyOf(entry) === key);
        if (index >= 0) this.selectIndex(index);
    }

    // Markiert alle Einträge zwischen zwei Indizes (inklusive) als Auswahl.
    // Wird von Shift+Klick und von Shift+ArrowUp/ArrowDown verwendet.
    selectRange(fromIndex, toIndex) {
        if (!this.entries.length) return;
        const focused = Math.max(0, Math.min(this.entries.length - 1, toIndex));
        const from = Math.max(0, Math.min(fromIndex, focused));
        const to = Math.min(this.entries.length - 1, Math.max(fromIndex, focused));
        this.selection.clear();
        for (let cursor = from; cursor <= to; cursor += 1) {
            this.selection.add(this.keyOf(this.entries[cursor]));
        }
        this.selectedIndex = focused;
        this.updateRowClasses();
        this.scrollToIndex(focused, true);
        this.updateFooter();
        this.afterSelectionChanged();
    }

    moveSelection(delta, extend = false) {
        if (!this.entries.length) return;
        const current = this.selectedIndex < 0 ? 0 : this.selectedIndex;
        const next = Math.max(0, Math.min(this.entries.length - 1, current + delta));
        if (!extend) {
            this.selectIndex(next);
            return;
        }
        // Shift+Richtung: Anker einmalig merken, dann Bereich bis zum Cursor
        // markieren. Weitere Shift-Schritte verschieben nur das Cursor-Ende.
        if (this.anchorIndex < 0) this.anchorIndex = current;
        this.selectRange(this.anchorIndex, next);
    }

    pageStep(direction, extend = false) {
        const rows = Math.max(1, Math.floor((this.body.clientHeight || 400) / ROW_HEIGHT) - 1);
        this.moveSelection(direction * rows, extend);
    }

    scrollToIndex(index, smooth) {
        if (index < 0) return;
        const top = index * ROW_HEIGHT;
        const viewTop = this.body.scrollTop;
        const viewBottom = viewTop + this.body.clientHeight;
        if (top < viewTop) {
            this.body.scrollTop = Math.max(0, top - ROW_HEIGHT);
        } else if (top + ROW_HEIGHT > viewBottom) {
            this.body.scrollTop = top + ROW_HEIGHT - this.body.clientHeight + ROW_HEIGHT;
        }
        if (smooth) this.scheduleRender();
    }

    focusFirst() {
        if (this.entries.length) this.selectIndex(0);
    }

    focusLast() {
        if (this.entries.length) this.selectIndex(this.entries.length - 1);
    }

    selectedEntry() {
        return this.entries[this.selectedIndex] || null;
    }

    selectedEntries() {
        const marks = this.markSet();
        if (marks.size > 0) {
            return this.entries.filter((entry) => !entry.parent && marks.has(this.keyOf(entry)));
        }
        const selected = this.entries.filter((entry) => !entry.parent && this.selection.has(this.keyOf(entry)));
        if (selected.length) return selected;
        const focused = this.selectedEntry();
        return focused && !focused.parent ? [focused] : [];
    }

    selectedPaths() {
        return this.selectedEntries()
            .filter((entry) => this.mode === "local")
            .map((entry) => entry.path);
    }

    selectedRemotePaths() {
        if (this.mode !== "remote") return [];
        return this.selectedEntries().map((entry) => entry.path);
    }

    toggleMark(index, options = {}) {
        const entry = this.entries[index];
        if (!entry || entry.parent) return;
        const marks = this.markSet();
        const key = this.keyOf(entry);
        if (marks.has(key)) {
            marks.delete(key);
        } else {
            marks.add(key);
        }
        // In-place mode (icon click) only updates classes on the existing
        // row nodes instead of rebuilding them, so dblclick keeps working.
        if (options.inPlace) {
            this.updateRowClasses();
        } else {
            this.render();
        }
        this.updateFooter();
        this.app.setStatus(t("panes.markedItem", { count: marks.size, name: entry.name }));
    }

    markAllVisible() {
        const marks = this.markSet();
        for (const entry of this.entries) {
            if (!entry.parent) marks.add(this.keyOf(entry));
        }
        this.render();
        this.updateFooter();
        this.app.setStatus(t("panes.markedItems", { count: marks.size }));
    }

    clearMarks(options = {}) {
        this.markSet().clear();
        this.render();
        this.updateFooter();
        if (!options.silent) this.app.setStatus(t("panes.marksCleared"));
    }

    selectAll() {
        this.selection.clear();
        for (const entry of this.entries) {
            this.selection.add(this.keyOf(entry));
        }
        this.render();
        this.updateFooter();
        this.afterSelectionChanged();
    }

    afterSelectionChanged() {
        this.updateFooter();
        this.app.onSelectionChanged(this, this.selectedEntry());
    }

    updateFooter() {
        const selected = this.selectedEntries().length;
        const marks = this.markSet().size;
        this.el.querySelector(".selection-info").textContent = t("footer.selected", { count: selected });
        this.el.querySelector(".mark-info").textContent = t("footer.marked", { count: marks });
        const total = this.entries.filter((entry) => !entry.parent).length;
        this.el.querySelector(".file-count").textContent = t("footer.items", { count: total });
    }

    async enter(options = {}) {
        const entry = this.selectedEntry();
        if (!entry) return;
        if (entry.parent) {
            await this.goUp();
            return;
        }
        if (entry.directory) {
            if (this.mode === "archive") {
                await this.navigateArchive(entry.path);
            } else {
                await this.navigate(entry.path);
            }
            return;
        }
        await this.app.openEntry(this, entry);
    }

    setRemote(info, entries) {
        this.mode = "remote";
        this.remoteInfo = info;
        this.remoteDir = info.currentDir || "/";
        this.archive = null;
        this.archiveHistory = [];
        this.allEntries = entries;
        this.markSet().clear();
        this.preview.close();
        this.rebuildView({ preserveKey: null });
        this.updatePathBar();
        this.updateDriveOptions();
        this.body.focus();
    }

    enterLocalMode(path, entries) {
        this.mode = "local";
        this.remoteInfo = null;
        this.archive = null;
        this.archiveHistory = [];
        this.localPath = path;
        this.allEntries = entries;
        this.preview.close();
        this.rebuildView({ preserveKey: null });
        this.updatePathBar();
        this.updateDriveOptions();
    }

    driveRows() {
        return Array.from(this.driveMenu?.querySelectorAll(".drive-option") || []);
    }

    // Total Commander-style drive type icons (distinguishable per kind).
    driveIcon(drive) {
        switch (drive?.kind) {
            case "fixed": return "💽";
            case "removable": return "🔌";
            case "network": return "🌐";
            case "cdrom": return "💿";
            case "ramdisk": return "⚡";
            default: return "❔";
        }
    }

    driveKindLabel(drive) {
        const keys = {
            fixed: "toolbar.driveKindFixed",
            removable: "toolbar.driveKindRemovable",
            network: "toolbar.driveKindNetwork",
            cdrom: "toolbar.driveKindCdrom",
            ramdisk: "toolbar.driveKindRamdisk",
        };
        return t(keys[drive?.kind] || "toolbar.driveKindUnknown");
    }

    renderDriveButton(drive) {
        if (!this.driveBtn) return;
        this.driveBtn.innerHTML = `<span class="drive-icon">${this.driveIcon(drive)}</span><span class="drive-root">${escapeHtml(drive?.root || "")}</span>`;
    }

    driveSpaceText(drive) {
        if (!(drive?.totalBytes > 0) || drive.freeBytes == null) return "";
        return t("toolbar.driveSpace", {
            free: formatSize(drive.freeBytes),
            used: formatSize(Math.max(0, drive.totalBytes - drive.freeBytes)),
            total: formatSize(drive.totalBytes),
        });
    }

    // Drive letter bar right of the dropdown: icon + letter (C:) for every
    // present drive; the current drive is highlighted. Rebuilt by
    // updateDriveOptions (also on dynamic drive-list refreshes); focus on
    // a letter button is restored after the rebuild.
    renderDriveBar(drives) {
        if (!this.driveBar) return;
        const focusedRoot = this.driveBar.contains(document.activeElement)
            ? document.activeElement?.dataset?.root
            : null;
        this.driveBar.innerHTML = drives
            .map((drive) => {
                const active = drive.root === this.driveActiveRoot;
                const letter = String(drive.root || "").replace(/[\\/]+$/, "");
                const space = this.driveSpaceText(drive);
                const title = `${drive.label} · ${this.driveKindLabel(drive)}${space ? ` · ${space}` : ""}`;
                return `<button type="button" class="drive-letter${active ? " active" : ""}" tabindex="-1" data-root="${escapeHtml(drive.root)}" aria-pressed="${active}" title="${escapeHtml(title)}"><span class="drive-icon">${this.driveIcon(drive)}</span><span class="drive-letter-text">${escapeHtml(letter)}</span></button>`;
            })
            .join("");
        const activeButton = this.driveBar.querySelector(".drive-letter.active");
        if (focusedRoot) {
            const button = Array.from(this.driveBar.querySelectorAll("[data-root]"))
                .find((entry) => entry.dataset.root === focusedRoot);
            button?.focus({ preventScroll: true });
            button?.scrollIntoView({ block: "nearest", inline: "nearest" });
        } else if (activeButton) {
            const barRect = this.driveBar.getBoundingClientRect();
            const buttonRect = activeButton.getBoundingClientRect();
            if (buttonRect.left < barRect.left || buttonRect.right > barRect.right) {
                activeButton.scrollIntoView({ block: "nearest", inline: "nearest" });
            }
        }
    }

    // Free/used space of the selected drive in the path row (bar + text).
    // Hidden for remote/archive panes and drives without space data
    // (e.g. an empty CD drive or a disconnected network drive).
    updateDriveStorage(drive) {
        if (!this.driveStorage) return;
        const total = Number(drive?.totalBytes) || 0;
        const free = drive?.freeBytes == null ? null : Number(drive.freeBytes);
        const show = this.mode === "local" && Boolean(drive) && free !== null && total > 0;
        this.driveStorage.hidden = !show;
        if (!show) {
            if (this.driveStorageText) this.driveStorageText.textContent = "";
            if (this.driveStorageFill) this.driveStorageFill.style.width = "0";
            return;
        }
        const used = Math.max(0, total - free);
        const text = t("toolbar.driveSpace", {
            free: formatSize(free),
            used: formatSize(used),
            total: formatSize(total),
        });
        if (this.driveStorageText) this.driveStorageText.textContent = text;
        if (this.driveStorageFill) {
            this.driveStorageFill.style.width = `${Math.min(100, Math.max(0, (used / total) * 100))}%`;
        }
        this.driveStorage.title = `${drive.label} · ${this.driveKindLabel(drive)} · ${text}`;
        if (this.driveBtn) this.driveBtn.title = this.driveStorage.title;
    }

    focusDriveRow(index) {
        const rows = this.driveRows();
        if (!rows.length) return;
        this.driveHighlight = ((index % rows.length) + rows.length) % rows.length;
        rows.forEach((row, rowIndex) => row.classList.toggle("highlighted", rowIndex === this.driveHighlight));
        rows[this.driveHighlight].focus({ preventScroll: true });
    }

    setDriveOpen(open, focusRow = false) {
        this.driveOpen = open;
        if (!this.driveMenu || !this.driveBtn) return;
        this.driveMenu.classList.toggle("hidden", !open);
        this.driveBtn.setAttribute("aria-expanded", String(open));
        if (!open) {
            this.driveRows().forEach((row) => row.classList.remove("highlighted"));
            return;
        }
        // Re-read the drive list (throttled in the app) so drives that were
        // connected/removed since startup appear correctly.
        this.app.refreshDrives?.();
        const rows = this.driveRows();
        const activeIndex = rows.findIndex((row) => row.dataset.root === this.driveActiveRoot);
        this.driveHighlight = activeIndex >= 0 ? activeIndex : 0;
        rows.forEach((row, rowIndex) => row.classList.toggle("highlighted", rowIndex === this.driveHighlight));
        if (focusRow && rows[this.driveHighlight]) {
            rows[this.driveHighlight].focus({ preventScroll: true });
        }
    }

    selectDrive(root) {
        if (!root) return;
        // Closed display always shows icon + short root (C:\); the full
        // label is visible in the open list (and in the tooltip).
        const drive = (this.app.drives || []).find((entry) => entry.root === root);
        this.renderDriveButton(drive || { root });
        this.driveActiveRoot = root;
        this.updateDriveStorage(drive);
        this.setDriveOpen(false);
        this.app.changeDrive(this, root);
    }

    updateDriveOptions() {
        if (!this.driveBtn || !this.driveMenu) return;
        const drives = this.app.drives || [];
        const wasOpen = this.driveOpen && this.mode === "local";
        const hadFocus = wasOpen && this.driveMenu.contains(document.activeElement);
        const current = String(this.localPath || "");
        const match = drives.find((drive) => current.toLowerCase().startsWith(drive.root.toLowerCase()));
        this.driveActiveRoot = match?.root || drives[0]?.root || "";
        // Closed: icon + short root only (C:\). Open list: full label
        // (C:\ (System)) with the type icon of every drive.
        this.renderDriveButton(match || drives[0]);
        this.driveBtn.title = match?.label || "";
        this.driveBtn.disabled = this.mode !== "local" || drives.length === 0;
        this.updateDriveStorage(match);
        this.renderDriveBar(drives);
        this.driveMenu.innerHTML = drives
            .map((drive) => {
                const active = drive.root === this.driveActiveRoot;
                const spaceText = this.driveSpaceText(drive);
                const space = spaceText ? ` · ${spaceText}` : "";
                return `<div class="drive-option${active ? " active" : ""}" role="option" aria-selected="${active}" tabindex="-1" data-root="${escapeHtml(drive.root)}" title="${escapeHtml(`${drive.label} · ${this.driveKindLabel(drive)}${space}`)}"><span class="drive-check">${active ? "✓" : ""}</span><span class="drive-icon">${this.driveIcon(drive)}</span><span class="drive-label">${escapeHtml(drive.label)}</span></div>`;
            })
            .join("");
        this.driveMenu.classList.toggle("hidden", !wasOpen);
        this.driveBtn.setAttribute("aria-expanded", String(wasOpen));
        this.driveOpen = wasOpen;
        if (wasOpen) {
            const rows = this.driveRows();
            const activeIndex = rows.findIndex((row) => row.dataset.root === this.driveActiveRoot);
            this.driveHighlight = activeIndex >= 0 ? activeIndex : 0;
            rows.forEach((row, rowIndex) => row.classList.toggle("highlighted", rowIndex === this.driveHighlight));
            if (hadFocus) this.focusDriveRow(this.driveHighlight);
        }
    }

    setHidden(show) {
        this.showHidden = show;
        if (this.mode === "local") this.refresh();
    }

    isRemote() {
        return this.mode === "remote";
    }

    isArchive() {
        return this.mode === "archive";
    }
}
