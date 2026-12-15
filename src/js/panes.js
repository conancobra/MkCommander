// Dual-pane file list: local, remote and archive browsing.
import { invoke } from "./api.js";
import { openModal } from "./dialogs.js";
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
// Pane Git bar: exactly three controls (command dropdown, middle text
// field, options/flags dropdown). Everything is data-driven per command
// and per flag: allowedFlags (the right-dropdown entries), textMode
// ("argument_before_flag" | "argument_after_flag" | "no_argument"),
// textRequired, placeholder, quoteText and validate for the middle field.
// New commands only need an entry in GIT_COMMANDS plus the matching
// backend allowlist in terminal.rs (validate_git_args).
// ---------------------------------------------------------------------------

const GIT_TEXT_VALIDATORS = {
    url: (value) => Boolean(value) && !/\s/.test(value) && !value.startsWith("-"),
    token: (value) => Boolean(value) && !value.startsWith("-") && !/[\s\u0000-\u001f]/.test(value),
    path: (value) => Boolean(value) && !value.startsWith("-") && !/[\u0000-\u001f]/.test(value),
    message: (value) => Boolean(value.trim()) && !/[\u0000-\u001f]/.test(value),
    // Remote target for push/pull: one token (remote or branch) or two
    // ("origin main"); each token must be a plain git token.
    refTarget: (value) => {
        const tokens = String(value || "").trim().split(/\s+/).filter(Boolean);
        return tokens.length >= 1 && tokens.length <= 2
            && tokens.every((token) => !token.startsWith("-") && !/[\u0000-\u001f]/.test(token));
    },
    // Push target text: one to three tokens - remote/branch/refspec, or
    // "origin --delete <branch>" / "origin --tags".
    pushTarget: (value) => {
        const tokens = String(value || "").trim().split(/\s+/).filter(Boolean);
        return tokens.length >= 1 && tokens.length <= 3
            && tokens.every((token) => token === "--delete" || token === "--tags"
                || (!token.startsWith("-") && !/[\u0000-\u001f]/.test(token)));
    },
    // `remote add` text: either a bare URL (origin is inserted) or
    // "<name> <url>" (e.g. "origin https://…").
    remoteTarget: (value) => {
        const tokens = String(value || "").trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 1) return GIT_TEXT_VALIDATORS.url(tokens[0]);
        if (tokens.length === 2) {
            return GIT_TEXT_VALIDATORS.token(tokens[0]) && GIT_TEXT_VALIDATORS.url(tokens[1]);
        }
        return false;
    },
    any: (value) => Boolean(value) && !/[\u0000-\u001f]/.test(value),
};

function gitFlagTokens(flag) {
    return flag?.value ? String(flag.value).trim().split(/\s+/).filter(Boolean) : [];
}

const GIT_NONE_FLAG = { value: "", label: "(none)" };

const GIT_COMMANDS = [
    {
        id: "status", label: "git status",
        textMode: "no_argument", textRequired: false, placeholder: "No text required",
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "-s", label: "-s" },
            { value: "--short", label: "--short" },
            { value: "-b", label: "-b" }],
        build: (text, flag) => ["status", ...gitFlagTokens(flag)],
    },
    {
        id: "add", label: "git add",
        textMode: "argument_before_flag", textRequired: false,
        placeholder: "File or folder name (optional)…", validate: "path", quoteText: true,
        textLabel: "file/folder",
        allowedFlags: () => [
            { value: "", label: "(none)", textRequired: true },
            { value: ".", label: ".", textMode: "no_argument" },
            { value: "-A", label: "-A", textMode: "no_argument" },
            { value: "-p", label: "-p (patch)", textMode: "argument_after_flag", placeholder: "File or folder name (optional)…" }],
        build: (text, flag) => {
            if (flag?.value === "-p") return text ? ["add", "-p", text] : ["add", "-p"];
            if (flag?.value) return ["add", flag.value];
            return ["add", text];
        },
    },
    {
        id: "commit", label: "git commit",
        textMode: "argument_after_flag", textRequired: true,
        placeholder: "Commit message…", validate: "message", quoteText: true,
        textLabel: "commit message",
        allowedFlags: () => [
            { value: "-m", label: "-m" },
            { value: "-a", label: "-a" },
            { value: "--amend", label: "--amend", textMode: "argument_after_flag", textRequired: false, placeholder: "New commit message (optional)…" },
            { value: "--no-edit", label: "--no-edit", textMode: "no_argument", textRequired: false },
        ],
        build: (text, flag) => {
            if (flag?.value === "--no-edit") return ["commit", "--no-edit"];
            if (flag?.value === "-a") return ["commit", "-a", "-m", text];
            if (flag?.value === "--amend") return text ? ["commit", "--amend", "-m", text] : ["commit", "--amend"];
            return ["commit", "-m", text];
        },
    },
    {
        id: "clone", label: "git clone",
        textMode: "argument_before_flag", textRequired: true,
        placeholder: "Repository URL…", validate: "url", textLabel: "repository URL",
        // No flags offered: every clone flag would need its own tested
        // backend pattern, and an untested combination previously produced
        // "invalid git command" - so clone stays a bare URL command.
        allowedFlags: () => [],
        build: (text) => ["clone", text],
    },
    {
        id: "checkout", label: "git checkout",
        textMode: "argument_before_flag", textRequired: true,
        placeholder: "Branch or commit…", validate: "token", quoteText: true,
        textLabel: "branch/commit",
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "-b", label: "-b", textMode: "argument_after_flag", placeholder: "New branch name…", textLabel: "new branch name" }],
        build: (text, flag) => (flag?.value === "-b" ? ["checkout", "-b", text] : ["checkout", text]),
    },
    {
        id: "branch", label: "git branch",
        textMode: "argument_before_flag", textRequired: false,
        placeholder: "Branch name (optional)…", validate: "token", textLabel: "branch name",
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "-v", label: "-v", textMode: "no_argument" },
            { value: "-a", label: "-a", textMode: "no_argument" },
            { value: "-d", label: "-d", textMode: "argument_after_flag", textRequired: true, placeholder: "Branch to delete…", textLabel: "branch to delete" },
            { value: "-D", label: "-D", textMode: "argument_after_flag", textRequired: true, placeholder: "Branch to force-delete…", textLabel: "branch to force-delete" },
            { value: "-m", label: "-m", textMode: "argument_after_flag", textRequired: true, placeholder: "New name for the current branch…", textLabel: "new branch name" }],
        build: (text, flag) => {
            if (flag?.value === "-d" || flag?.value === "-D" || flag?.value === "-m") {
                return ["branch", flag.value, text];
            }
            if (flag?.value === "-a") return ["branch", "-a"];
            if (flag?.value === "-v") return ["branch", "-v"];
            return text ? ["branch", text] : ["branch"];
        },
    },
    {
        id: "log", label: "git log",
        textMode: "no_argument", textRequired: false, placeholder: "No text required",
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "--oneline", label: "--oneline" },
            { value: "-n 5", label: "-n 5" },
            { value: "--graph", label: "--graph" },
            { value: "-p", label: "-p" }],
        build: (text, flag) => ["log", ...gitFlagTokens(flag)],
    },
    {
        id: "fetch", label: "git fetch",
        textMode: "argument_after_flag", textRequired: false,
        placeholder: "Remote — e.g. origin (optional)…", validate: "token", textLabel: "remote",
        clearTextOnSuccess: false,
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "--all", label: "--all" },
            { value: "--prune", label: "--prune" },
            { value: "--tags", label: "--tags" }],
        build: (text, flag) => ["fetch",
            ...gitFlagTokens(flag),
            ...(text ? [text] : [])],
    },
    {
        id: "pull", label: "git pull",
        textMode: "argument_after_flag", textRequired: false,
        placeholder: "Remote/branch — e.g. origin main (optional)…", validate: "refTarget", textLabel: "remote/branch",
        clearTextOnSuccess: false,
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "--rebase", label: "--rebase" },
            { value: "--ff-only", label: "--ff-only" },
            { value: "--all", label: "--all" }],
        build: (text, flag) => ["pull",
            ...gitFlagTokens(flag),
            ...String(text || "").trim().split(/\s+/).filter(Boolean)],
    },
    {
        id: "push", label: "git push",
        textMode: "argument_after_flag", textRequired: false,
        placeholder: "Remote/branch — e.g. origin main (optional)…", validate: "pushTarget", textLabel: "remote/branch",
        clearTextOnSuccess: false,
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "-u", label: "-u" },
            { value: "--force-with-lease", label: "--force-with-lease" }],
        build: (text, flag) => ["push",
            ...gitFlagTokens(flag),
            ...String(text || "").trim().split(/\s+/).filter(Boolean)],
    },
    {
        id: "remote-add", label: "git remote add origin",
        textMode: "argument_before_flag", textRequired: true,
        placeholder: "origin https://… or repository URL…", validate: "remoteTarget", textLabel: "remote/URL",
        allowedFlags: () => [],
        build: (text) => {
            const tokens = String(text || "").trim().split(/\s+/).filter(Boolean);
            if (tokens.length === 2) return ["remote", "add", tokens[0], tokens[1]];
            return ["remote", "add", "origin", tokens[0] || ""];
        },
    },
    {
        id: "init", label: "git init",
        textMode: "no_argument", textRequired: false, placeholder: "No text required",
        allowedFlags: () => [],
        build: () => ["init"],
    },
    {
        id: "merge", label: "git merge",
        textMode: "argument_before_flag", textRequired: true,
        placeholder: "Branch to merge…", validate: "token", textLabel: "branch to merge",
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "--no-ff", label: "--no-ff" },
            { value: "--abort", label: "--abort", textMode: "no_argument", textRequired: false }],
        build: (text, flag) => (flag?.value === "--abort"
            ? ["merge", "--abort"]
            : ["merge", text, ...gitFlagTokens(flag)]),
    },
    {
        id: "diff", label: "git diff",
        textMode: "argument_after_flag", textRequired: false,
        placeholder: "File or folder name (optional)…", validate: "path", quoteText: true,
        textLabel: "file/folder",
        clearTextOnSuccess: false,
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "--staged", label: "--staged" },
            { value: "--stat", label: "--stat" },
            { value: "--name-only", label: "--name-only" }],
        build: (text, flag) => ["diff",
            ...gitFlagTokens(flag),
            ...(text ? [text] : [])],
    },
    {
        id: "stash", label: "git stash",
        textMode: "no_argument", textRequired: false, placeholder: "No text required",
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "push", label: "push", textMode: "argument_after_flag", textRequired: false, placeholder: "Stash message (optional)…", validate: "message", quoteText: true, textLabel: "stash message" },
            { value: "pop", label: "pop" },
            { value: "apply", label: "apply" },
            { value: "list", label: "list" }],
        build: (text, flag) => {
            if (flag?.value === "push") return text ? ["stash", "push", "-m", text] : ["stash", "push"];
            return ["stash", ...gitFlagTokens(flag)];
        },
    },
    {
        id: "reset", label: "git reset",
        textMode: "argument_after_flag", textRequired: false,
        placeholder: "Commit/ref or file name (optional)…", validate: "path", quoteText: true,
        textLabel: "commit/ref or file",
        clearTextOnSuccess: false,
        allowedFlags: () => [GIT_NONE_FLAG,
            { value: "--soft", label: "--soft" },
            { value: "--mixed", label: "--mixed" },
            { value: "--hard", label: "--hard" },
            { value: "--", label: "--", textMode: "argument_after_flag", textRequired: false, placeholder: "File or folder name (optional)…", validate: "path", quoteText: true, textLabel: "file/folder" }],
        build: (text, flag) => ["reset",
            ...gitFlagTokens(flag),
            ...(text ? [text] : [])],
    },
];

const GIT_COMMANDS_BY_ID = new Map(GIT_COMMANDS.map((command) => [command.id, command]));

// Effective middle-field config for the selected command + flag: flag
// entries override the command defaults (textMode/textRequired/
// placeholder/validate/quoteText/textLabel).
function resolveGitTextConfig(command, flag) {
    return {
        mode: flag?.textMode ?? command?.textMode ?? "no_argument",
        required: flag?.textRequired ?? command?.textRequired ?? false,
        placeholder: flag?.placeholder ?? command?.placeholder ?? "No text required",
        validate: flag?.validate ?? command?.validate ?? "any",
        quoteText: flag?.quoteText ?? command?.quoteText ?? false,
        label: flag?.textLabel ?? command?.textLabel ?? "text",
    };
}

// Info-only commands whose full output is shown in a dialog after the run
// (branch only for listing/creating, never for -d/-D/-m; stash only list).
function isGitInfoCommand(commandId, flag) {
    switch (commandId) {
        case "status":
        case "log":
        case "diff":
            return true;
        case "branch":
            return !["-d", "-D", "-m"].includes(flag?.value);
        case "stash":
            return flag?.value === "list";
        default:
            return false;
    }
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
        this.driveSelect = this.el.querySelector(".drive");
        this.filterInput = this.el.querySelector(".filter-input");
        this.cloneInput = this.el.querySelector(".clone-input");
        this.gitCommandSelect = this.el.querySelector(".git-command-select");
        this.gitOptionSelect = this.el.querySelector(".git-option-select");
        this.gitPreviewEl = this.el.querySelector(".git-preview");
        this.gitRunButton = this.el.querySelector(".git-run-btn");
        this.gitFlagOptions = [];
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
        // Execution is triggered only by the run icon button at the right
        // end of the bar (many commands are composed from the dropdowns
        // alone) - Enter in the text field no longer runs anything.
        this.gitRunButton?.addEventListener("click", () => this.runGitCommand());
        this.cloneInput?.addEventListener("input", () => this.updateGitPreview());
        this.gitCommandSelect?.addEventListener("change", () => this.updateGitBar({ commandChanged: true }));
        this.gitOptionSelect?.addEventListener("change", () => {
            this.syncGitTextField(false);
            this.updateGitPreview();
        });
        this.updateGitBar();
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

    // Rebuilds the right-hand dropdown from the selected command's
    // allowedFlags, then syncs the middle text field
    // (mode/required/placeholder) and the live preview. Without a command
    // both other fields stay disabled; an options list with only "(none)"
    // disables the right dropdown as well.
    async updateGitBar({ commandChanged = false } = {}) {
        const select = this.gitOptionSelect;
        const input = this.cloneInput;
        if (!select || !input) return;
        const commandId = this.gitCommandSelect?.value || "";
        const command = GIT_COMMANDS_BY_ID.get(commandId) || null;

        if (!command) {
            this.gitFlagOptions = [GIT_NONE_FLAG];
            select.innerHTML = `<option value="">— select a command first —</option>`;
            select.disabled = true;
            input.disabled = true;
            input.value = "";
            input.placeholder = "Select a Git command first";
            input.classList.remove("invalid");
            this.updateGitPreview();
            return;
        }

        // On a command change, clear the second dropdown immediately (and
        // never carry a previous command's flag over), so no stale or
        // foreign option can be selected while new options load.
        const previous = commandChanged ? "" : select.value;
        if (commandChanged) {
            this.gitFlagOptions = [];
            select.innerHTML = `<option value="">(none)</option>`;
            select.disabled = true;
            select.value = "";
        }

        const rawOptions = command.allowedFlags(this.gitContext);
        // Commands without any (tested) flags declare allowedFlags: [];
        // the dropdown then shows only a disabled "(none)" placeholder.
        const options = rawOptions.length ? rawOptions : [GIT_NONE_FLAG];
        this.gitFlagOptions = options;
        select.innerHTML = options
            .map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`)
            .join("");
        select.value = options.some((option) => option.value === previous)
            ? previous
            : (options[0]?.value ?? "");
        select.disabled = options.length <= 1;
        this.syncGitTextField(commandChanged);
        this.updateGitPreview();
    }

    selectedGitFlag() {
        const value = this.gitOptionSelect?.value || "";
        return this.gitFlagOptions?.find((option) => option.value === value) || null;
    }

    // Applies the effective text config (command defaults overridden by
    // the selected flag): mode no_argument disables and clears the field;
    // a leftover value that fails the new validator is cleared on command
    // change so stale input never forms an invalid combination.
    syncGitTextField(commandChanged = false) {
        const input = this.cloneInput;
        if (!input) return;
        const command = GIT_COMMANDS_BY_ID.get(this.gitCommandSelect?.value || "") || null;
        if (!command) return;
        const cfg = resolveGitTextConfig(command, this.selectedGitFlag());
        input.disabled = cfg.mode === "no_argument";
        input.placeholder = cfg.mode === "no_argument" ? "No text required" : cfg.placeholder;
        if (cfg.mode === "no_argument") {
            input.value = "";
        } else if (commandChanged && input.value.trim()) {
            const validate = GIT_TEXT_VALIDATORS[cfg.validate] || GIT_TEXT_VALIDATORS.any;
            if (!validate(input.value.trim())) input.value = "";
        }
    }

    // Current composed state of the Git bar: argv, validity and the exact
    // preview string (with quoting for tokens containing spaces).
    gitCommandState() {
        const command = GIT_COMMANDS_BY_ID.get(this.gitCommandSelect?.value || "") || null;
        const text = (this.cloneInput?.value || "").trim();
        if (!command) {
            return {
                valid: false, problem: "Select a Git command first.", preview: "git …",
                command: null, flag: null, cfg: null, text, args: [], textRelevant: false,
            };
        }
        const flag = this.selectedGitFlag();
        const cfg = resolveGitTextConfig(command, flag);
        const args = command.build(text, flag);
        const preview = "git " + args
            .filter((token) => token !== "")
            .map((token) => quoteGitToken(token, cfg.quoteText && text && token === text))
            .join(" ");
        // Strict combination check (also used as the run gate): the flag
        // must belong to the command, no_argument forbids text, required
        // text must be present and valid for the effective validator.
        let problem = "";
        const rawFlagValue = this.gitOptionSelect?.value || "";
        if (rawFlagValue && !flag) {
            problem = "Selected option does not belong to this command.";
        } else if (cfg.mode === "no_argument" && text) {
            problem = "No text is allowed for this command/option.";
        } else if (cfg.mode !== "no_argument" && cfg.required && !text) {
            problem = `Missing required ${cfg.label}.`;
        } else if (cfg.mode !== "no_argument" && text) {
            const validate = GIT_TEXT_VALIDATORS[cfg.validate] || GIT_TEXT_VALIDATORS.any;
            if (!validate(text)) problem = `Invalid ${cfg.label}.`;
        }
        return {
            valid: !problem,
            problem,
            preview: problem ? `${preview}  — ${problem}` : preview,
            command, flag, cfg, text, args,
            textRelevant: cfg.mode !== "no_argument",
        };
    }

    // Live preview + visual highlight of missing/invalid required text.
    updateGitPreview() {
        const state = this.gitCommandState();
        if (this.gitPreviewEl) {
            this.gitPreviewEl.textContent = state.preview;
            this.gitPreviewEl.classList.toggle("invalid", !state.valid);
            this.gitPreviewEl.title = state.valid ? state.preview : state.problem;
        }
        if (this.cloneInput) {
            const highlighted = Boolean(state.problem && state.textRelevant);
            this.cloneInput.classList.toggle("invalid", highlighted);
            this.cloneInput.setAttribute("aria-invalid", String(highlighted));
        }
        return state;
    }

    // Modal output dialog for info-only Git commands: title shows the
    // executed command and working directory, body shows the complete
    // stdout/stderr in a scrollable monospace area with Copy/Close
    // (Escape closes via the Cancel button of openModal).
    showGitOutputDialog({ args, cwd, result }) {
        const command = "git " + args.map((token) => quoteGitToken(token)).join(" ");
        const stdout = String(result?.stdout || "").replace(/\r\n/g, "\n").trimEnd();
        const stderr = String(result?.stderr || "").replace(/\r\n/g, "\n").trimEnd();
        const combined = [stdout, stderr].filter(Boolean).join("\n");
        const displayText = combined || "No output — no changes.";
        const failed = !result?.success;
        const exitLine = failed
            ? `<p class="dialog-message dialog-error">Git failed${result?.exitCode === null || result?.exitCode === undefined ? "" : ` (exit code ${escapeHtml(result.exitCode)})`}.</p>`
            : "";
        openModal({
            title: `${command} — ${cwd}`,
            width: "min(720px, 94vw)",
            body: `
                <p class="git-output-cwd">Working directory: ${escapeHtml(cwd)}</p>
                ${exitLine}
                <pre class="git-output" tabindex="0" autofocus>${escapeHtml(displayText)}</pre>`,
            buttons: [
                { label: "Copy", value: "copy", keepOpen: true },
                { label: "Close", value: "close", primary: true, cancel: true },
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
                    copyButton.textContent = "Copied!";
                    setTimeout(() => { copyButton.innerHTML = original; }, 1200);
                });
            },
        });
    }

    // Runs the composed Git bar command in this pane's current local
    // directory. Progress lines arrive via the shared mise-output event
    // (matched by job id) and are shown in the status bar; on success this
    // pane refreshes itself (and the clone input is cleared after clone).
    async runGitCommand() {
        const input = this.cloneInput;
        if (!input || this.cloning) return;
        // Block execution while the composed command is incomplete/invalid
        // (no command selected, required text missing, or text invalid for
        // the selected command/flag) - the preview shows the reason live.
        const state = this.updateGitPreview();
        if (!state.command) {
            this.app.setStatus("Please select a Git command first.", true);
            this.gitCommandSelect?.focus({ preventScroll: true });
            return;
        }
        if (this.mode !== "local" || !this.localPath) {
            this.app.setStatus("Git commands are only available in a local directory.", true);
            return;
        }
        if (!state.valid) {
            this.app.setStatus(state.problem, true);
            if (state.textRelevant) input.focus({ preventScroll: true });
            else this.gitOptionSelect?.focus({ preventScroll: true });
            return;
        }
        const { args } = state;
        const infoOnly = isGitInfoCommand(state.command.id, state.flag);
        let outputDialogOpened = false;
        const directory = this.localPath;
        const jobId = `git-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this.cloning = true;
        input.disabled = true;
        if (this.gitRunButton) this.gitRunButton.disabled = true;
        this.app.setStatus(`Running git ${args.slice(1).join(" ")} in ${directory} …`);
        this.app.cloneJobs?.set(jobId, (payload) => {
            if (payload.line) this.app.setStatus(`Git: ${payload.line}`);
        });
        try {
            const result = await invoke("git_exec", { jobId, args, cwd: directory });
            if (result.success) {
                if (state.cfg.mode !== "no_argument" && state.command.clearTextOnSuccess !== false) {
                    input.value = "";
                }
                this.gitContextDir = "";
                if (this.mode === "local" && this.localPath === directory) {
                    await this.refresh();
                }
                this.app.setStatus(`Git finished: git ${args.slice(1).join(" ")}`);
                if (infoOnly) {
                    outputDialogOpened = true;
                    this.showGitOutputDialog({ args, cwd: directory, result });
                }
            } else if (infoOnly) {
                // Info commands always show their full output; failures
                // additionally carry the exit code inside the dialog.
                outputDialogOpened = true;
                this.app.setStatus(`Git failed: git ${args.slice(1).join(" ")}`, true);
                this.showGitOutputDialog({ args, cwd: directory, result });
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
            if (this.gitRunButton) this.gitRunButton.disabled = false;
            this.syncGitTextField(false);
            this.updateGitPreview();
            this.app.cloneJobs?.delete(jobId);
            if (!outputDialogOpened && !input.disabled) input.focus({ preventScroll: true });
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
