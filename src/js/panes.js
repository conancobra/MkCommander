// Dual-pane file list: local, remote and archive browsing.
import { invoke } from "./api.js";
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

// Commands whose second field (URL) is active. All other commands
// (fetch/pull/push/status/branch/tag) run against the pane's repository
// as-is, so their URL field is disabled and skipped by Tab navigation.
const GIT_LINK_COMMANDS = new Set(["clone", "remote-add", "remote-set-url", "ls-remote"]);

// Right-hand dropdown entries for the pane Git bar, filtered by the selected
// base command. Branch/tag/remote entries come from the repository context
// of the pane directory; without a repository a static "main" fallback is
// offered where a branch target makes sense.
function gitRightOptions(commandId, context) {
    const none = { value: "", label: "(keine)" };
    const inRepo = Boolean(context?.isRepo);
    const branches = inRepo && Array.isArray(context.branches) ? context.branches : [];
    const current = inRepo ? String(context.currentBranch || "") : "";
    const tags = inRepo && Array.isArray(context.tags) ? context.tags : [];
    const remotes = inRepo && Array.isArray(context.remotes) ? context.remotes : [];
    const orderedBranches = [...new Set([current, ...branches].filter(Boolean))];
    const fallbackBranches = orderedBranches.length ? orderedBranches : ["main"];

    switch (commandId) {
        case "fetch":
            return [none, ...remotes.map((name) => ({ value: name, label: name }))];
        case "status":
            return [none,
                { value: "--short", label: "--short" },
                { value: "--branch", label: "--branch" }];
        case "branch":
            return [none, { value: "-a", label: "alle Branches (-a)" }];
        case "tag":
            return [none, { value: "--sort=-v:refname", label: "--sort=-v:refname" }];
        case "pull":
            return [none, ...fallbackBranches.map((name) => ({ value: name, label: name }))];
        case "push": {
            const options = [none, ...fallbackBranches.map((name) => ({ value: name, label: name }))];
            if (current) {
                options.push({ value: `-u ${current}`, label: `-u ${current}` });
                for (const other of orderedBranches) {
                    if (other !== current) {
                        options.push({ value: `${current}:${other}`, label: `${current}:${other}` });
                    }
                }
            }
            options.push({ value: "--tags", label: "--tags" });
            for (const tag of tags) options.push({ value: tag, label: tag });
            for (const name of fallbackBranches) {
                options.push({ value: `--delete ${name}`, label: `--delete ${name}` });
            }
            return options;
        }
        default:
            // clone, remote add/set-url, fetch, ls-remote: no extra parameter,
            // so the composed command stays clean.
            return [none];
    }
}

// Composes the argv for the selected Git bar command. `url` may be empty for
// fetch/pull/push/ls-remote; for pull/push a branch target without a remote
// gets "origin" inserted, because a bare branch would be read as remote name.
function buildGitArgs(commandId, url, rightValue) {
    const value = String(url || "").trim();
    const tokens = rightValue ? String(rightValue).trim().split(/\s+/).filter(Boolean) : [];
    switch (commandId) {
        case "clone":
            return ["clone", value];
        case "remote-add":
            return ["remote", "add", "origin", value];
        case "remote-set-url":
            return ["remote", "set-url", "origin", value];
        case "fetch":
            // No URL field for fetch: the optional token is the remote
            // selected in the right-hand dropdown.
            return tokens.length ? ["fetch", ...tokens] : ["fetch"];
        case "status":
            return ["status", ...tokens];
        case "branch":
            return ["branch", ...tokens];
        case "tag":
            return ["tag", ...tokens];
        case "ls-remote":
            return value ? ["ls-remote", value] : ["ls-remote"];
        case "pull": {
            const args = ["pull"];
            if (value) args.push(value);
            else if (tokens.length) args.push("origin");
            args.push(...tokens);
            return args;
        }
        case "push": {
            if (!tokens.length) return value ? ["push", value] : ["push"];
            if (tokens[0] === "-u") return ["push", "-u", value || "origin", ...tokens.slice(1)];
            if (tokens[0] === "--delete") return ["push", value || "origin", ...tokens];
            if (tokens[0] === "--tags") return ["push", value || "origin", "--tags"];
            return ["push", value || "origin", ...tokens];
        }
        default:
            return ["clone", value];
    }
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
        this.driveSelect = this.el.querySelector(".drive");
        this.filterInput = this.el.querySelector(".filter-input");
        this.cloneInput = this.el.querySelector(".clone-input");
        this.gitCommandSelect = this.el.querySelector(".git-command-select");
        this.gitOptionSelect = this.el.querySelector(".git-option-select");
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
        this.rows.addEventListener("mousedown", (event) => {
            if (event.button !== 2) return;
            const rowElement = event.target.closest(".file-row");
            if (rowElement) {
                const index = Number(rowElement.dataset.index);
                if (!this.selection.has(this.keyOf(this.entries[index]))) {
                    this.selectIndex(index);
                } else {
                    this.selectedIndex = index;
                    this.render();
                }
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
        this.cloneInput?.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                this.runGitCommand();
            }
        });
        this.gitCommandSelect?.addEventListener("change", () => this.updateGitOptions());
        this.updateGitOptions();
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
        this.driveSelect.addEventListener("change", () => {
            this.app.changeDrive(this, this.driveSelect.value);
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
            this.app.setStatus("File list shown.");
            this.body.focus();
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
            this.app.setStatus("Folder selection is only available for local panels.");
            return;
        }
        try {
            const selected = await invoke("pick_folder", {
                title: "Choose folder",
                defaultPath: this.localPath || null,
            });
            if (selected) {
                await this.navigate(selected);
            }
        } catch (error) {
            this.app.reportError("Folder selection failed", error);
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
            this.app.setStatus("Archive browsing is read-only. Enter a path inside the archive or press Backspace to leave.");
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
                this.app.setStatus(`Opening ${target} ...`);
                const entries = await invoke("remote_list", { directory: target });
                this.remoteDir = target;
                this.allEntries = entries;
                this.marks.remote.clear();
                this.remoteInfo = await invoke("remote_info");
                this.preview.close();
                this.rebuildView({ focusName: options.focusName || null, preserveKey: null });
                this.updatePathBar();
                this.app.setStatus(`Remote directory: ${target}`);
            } catch (error) {
                this.remoteDir = previous;
                this.updatePathBar();
                this.app.reportError("Remote directory could not be opened", error);
            }
            return;
        }

        const previous = this.localPath;
        try {
            this.app.setStatus(`Opening ${target} ...`);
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
            this.app.setStatus(`${entries.length} item(s) in ${target}`);
        } catch (error) {
            this.localPath = previous;
            this.updatePathBar();
            this.app.reportError("Directory could not be opened", error);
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
            this.app.setStatus(`Archive: ${directory || "/"}`);
        } catch (error) {
            this.app.reportError("Archive directory could not be opened", error);
        }
    }

    async goUp() {
        if (this.mode === "archive") {
            return this.leaveArchiveStep();
        }
        if (this.mode === "remote") {
            if (this.remoteDir === "/") {
                this.app.setStatus("Already at the remote root.");
                return;
            }
            const focusName = basename(this.remoteDir);
            const parent = parentRemote(this.remoteDir);
            await this.navigate(parent || "/", { focusName });
            return;
        }
        const parent = parentLocal(this.localPath);
        if (!parent) {
            this.app.setStatus("Already at the drive root.");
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
                this.app.reportError("Archive could not be reopened", error);
                this.allEntries = [];
            }
            this.rebuildView({ preserveKey: null });
            this.updatePathBar();
            this.app.setStatus("Returned to the previous archive.");
            return;
        }
        this.archive = null;
        this.mode = "local";
        this.remoteInfo = null;
        this.markSet().clear();
        this.updatePathBar();
        await this.refresh({ focusPath: closingRoot });
        this.app.setStatus("Archive closed.");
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
        this.app.setStatus(`Archive ${result.name}: ${result.fileCount} file(s)${result.truncated ? " (truncated)" : ""}`);
    }

    async refreshGitContext() {
        if (this.mode !== "local" || !this.localPath) {
            this.gitContext = null;
            this.gitContextDir = "";
            return;
        }
        try {
            this.gitContext = await invoke("git_context", { cwd: this.localPath });
        } catch {
            this.gitContext = null;
        }
        this.gitContextDir = this.localPath;
    }

    // Rebuilds the right-hand dropdown from the selected base command,
    // fetching branch/tag/remote context for fetch/pull/push when the
    // directory changed. Commands without a URL need disable the middle
    // field (skipped by Tab), and an options list with only "(keine)"
    // disables the right dropdown as well.
    async updateGitOptions() {
        const select = this.gitOptionSelect;
        if (!select) return;
        const commandId = this.gitCommandSelect?.value || "clone";
        if (this.cloneInput) {
            this.cloneInput.disabled = !GIT_LINK_COMMANDS.has(commandId);
        }
        if ((commandId === "fetch" || commandId === "pull" || commandId === "push")
            && this.mode === "local" && this.localPath
            && this.gitContextDir !== this.localPath) {
            await this.refreshGitContext();
        }
        const options = gitRightOptions(commandId, this.gitContext);
        const previous = select.value;
        select.innerHTML = options
            .map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`)
            .join("");
        if (options.some((option) => option.value === previous)) select.value = previous;
        select.disabled = options.length <= 1;
    }

    // Runs the composed Git bar command in this pane's current local
    // directory. Progress lines arrive via the shared mise-output event
    // (matched by job id) and are shown in the status bar; on success this
    // pane refreshes itself (and the clone input is cleared after clone).
    async runGitCommand() {
        const input = this.cloneInput;
        if (!input || this.cloning) return;
        const commandId = this.gitCommandSelect?.value || "clone";
        // Link-less commands ignore any leftover text in the disabled field.
        const url = GIT_LINK_COMMANDS.has(commandId) ? input.value.trim() : "";
        const rightValue = this.gitOptionSelect?.value || "";
        if (this.mode !== "local" || !this.localPath) {
            this.app.setStatus("Git commands are only available in a local directory.", true);
            return;
        }
        const needsUrl = commandId === "clone" || commandId === "remote-add" || commandId === "remote-set-url";
        if (needsUrl && !url) {
            this.app.setStatus("Please enter a Git URL first.", true);
            input.focus({ preventScroll: true });
            return;
        }
        if (url && (/\s/.test(url) || url.startsWith("-"))) {
            this.app.setStatus("Please enter a valid Git URL.", true);
            return;
        }
        const args = buildGitArgs(commandId, url, rightValue);
        const directory = this.localPath;
        const jobId = `git-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this.cloning = true;
        input.disabled = true;
        this.app.setStatus(`Running git ${args.slice(1).join(" ")} in ${directory} …`);
        this.app.cloneJobs?.set(jobId, (payload) => {
            if (payload.line) this.app.setStatus(`Git: ${payload.line}`);
        });
        try {
            const result = await invoke("git_exec", { jobId, args, cwd: directory });
            if (result.success) {
                if (commandId === "clone") input.value = "";
                this.gitContextDir = "";
                if (this.mode === "local" && this.localPath === directory) {
                    await this.refresh();
                }
                this.app.setStatus(`Git finished: git ${args.slice(1).join(" ")}`);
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
        } catch (error) {
            this.app.setStatus(`Git failed: ${error?.message || error}`, true);
        } finally {
            this.cloning = false;
            input.disabled = false;
            this.app.cloneJobs?.delete(jobId);
            input.focus({ preventScroll: true });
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
        } catch (error) {
            this.app.reportError("Directory could not be refreshed", error);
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
            const message = this.loading ? "Loading ..." : "This folder is empty.";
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
                    <div class="cell-mark"><span class="mark-box"></span></div>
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
        if (event.target.closest(".cell-mark")) {
            event.preventDefault();
            this.toggleMark(index);
            return;
        }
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

    toggleMark(index) {
        const entry = this.entries[index];
        if (!entry || entry.parent) return;
        const marks = this.markSet();
        const key = this.keyOf(entry);
        if (marks.has(key)) {
            marks.delete(key);
        } else {
            marks.add(key);
        }
        this.render();
        this.updateFooter();
        this.app.setStatus(`${marks.size} marked item(s) — ${entry.name}`);
    }

    markAllVisible() {
        const marks = this.markSet();
        for (const entry of this.entries) {
            if (!entry.parent) marks.add(this.keyOf(entry));
        }
        this.render();
        this.updateFooter();
        this.app.setStatus(`${marks.size} marked item(s).`);
    }

    clearMarks(options = {}) {
        this.markSet().clear();
        this.render();
        this.updateFooter();
        if (!options.silent) this.app.setStatus("Marks cleared.");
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
        this.el.querySelector(".selection-info").textContent = `${selected} selected`;
        this.el.querySelector(".mark-info").textContent = `${marks} marked`;
        const total = this.entries.filter((entry) => !entry.parent).length;
        this.el.querySelector(".file-count").textContent = `${total} item(s)`;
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

    updateDriveOptions() {
        const drives = this.app.drives || [];
        this.driveSelect.innerHTML = drives
            .map((drive) => `<option value="${escapeHtml(drive.root)}">${escapeHtml(drive.label)}</option>`)
            .join("");
        const current = String(this.localPath || "");
        const match = drives.find((drive) => current.toLowerCase().startsWith(drive.root.toLowerCase()));
        this.driveSelect.value = match ? match.root : drives[0]?.root || "";
        this.driveSelect.disabled = this.mode !== "local";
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
