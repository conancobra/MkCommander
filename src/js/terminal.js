// Shared streaming output console (used by the mise dialog and by the
// integrated terminal view in the right pane) plus the terminal pane itself.
import { invoke, listen } from "./api.js";
import { isDialogOpen } from "./dialogs.js";

const MAX_OUTPUT_LINES = 2000;

/**
 * Creates an append-only console bound to a <pre> element. Lines are kept
 * capped and the view auto-scrolls when it is already at the bottom.
 */
export function createConsole(pre) {
    return {
        clear() {
            pre.textContent = "";
        },
        append(text, kind = "stdout") {
            const value = String(text ?? "");
            if (!value) return;
            const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 12;
            const line = document.createElement("span");
            line.className = `mise-line ${kind}`;
            line.textContent = `${value}\n`;
            pre.appendChild(line);
            while (pre.childElementCount > MAX_OUTPUT_LINES) {
                pre.removeChild(pre.firstElementChild);
            }
            if (atBottom) pre.scrollTop = pre.scrollHeight;
        },
    };
}

const view = {
    app: null,
    panelEl: null,
    hostPaneEl: null,
    cwdEl: null,
    outputEl: null,
    inputEl: null,
    console: null,
    sessionId: null,
    cwd: "",
    open: false,
    history: [],
    historyIndex: -1,
    listenerReady: false,
};

async function ensureListener() {
    if (view.listenerReady) return;
    view.listenerReady = true;
    await listen("terminal-output", (event) => {
        const payload = event.payload || {};
        if (!view.sessionId || payload.jobId !== view.sessionId) return;
        const kind = payload.stream === "stderr" ? "stderr" : payload.stream === "info" ? "dim" : "stdout";
        view.console?.append(payload.line, kind);
    });
}

function errorText(error) {
    if (typeof error === "string") return error;
    if (error && typeof error.message === "string") return error.message;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

function ensureView(app, targetPane) {
    const paneEl = targetPane?.el || app.rightPane?.el;
    if (!paneEl) return null;
    view.app = app;

    if (view.panelEl) {
        // Move the single terminal panel into the requested (active) pane.
        if (view.panelEl.parentElement !== paneEl) {
            const footer = paneEl.querySelector(".list-footer");
            if (footer) footer.before(view.panelEl);
            else paneEl.appendChild(view.panelEl);
        }
        view.hostPaneEl = paneEl;
        return view.panelEl;
    }

    const panel = document.createElement("div");
    panel.className = "terminal-panel";
    panel.innerHTML = `
        <div class="terminal-head">
            <span class="terminal-title">Terminal</span>
            <span class="terminal-cwd" title=""></span>
            <span class="spacer"></span>
            <button type="button" class="secondary terminal-close" title="Close terminal (Escape)">Close</button>
        </div>
        <pre class="mise-output terminal-output" aria-live="polite" aria-label="Terminal output"></pre>
        <div class="terminal-input-row">
            <span class="terminal-prompt">❯</span>
            <input class="terminal-input" type="text" spellcheck="false" autocomplete="off"
                placeholder="PowerShell command, e.g. dir, git status, mise upgrade" />
        </div>`;
    const footer = paneEl.querySelector(".list-footer");
    if (footer) footer.before(panel);
    else paneEl.appendChild(panel);

    view.panelEl = panel;
    view.hostPaneEl = paneEl;
    view.cwdEl = panel.querySelector(".terminal-cwd");
    view.outputEl = panel.querySelector(".terminal-output");
    view.inputEl = panel.querySelector(".terminal-input");
    view.console = createConsole(view.outputEl);

    panel.querySelector(".terminal-close")?.addEventListener("click", () => toggleTerminal(view.app));

    view.inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            submitInput();
            return;
        }
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            if (!view.history.length) return;
            event.preventDefault();
            event.stopPropagation();
            const direction = event.key === "ArrowUp" ? -1 : 1;
            let next = view.historyIndex + direction;
            if (next < 0) next = 0;
            if (next >= view.history.length) {
                view.historyIndex = -1;
                view.inputEl.value = "";
                return;
            }
            view.historyIndex = next;
            view.inputEl.value = view.history[view.historyIndex];
        }
    });

    // Escape closes the terminal view (unless a modal dialog sits on top).
    // Focus handling and all other keyboard paths stay untouched.
    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || !view.open || isDialogOpen()) return;
        toggleTerminal(view.app);
    });

    return panel;
}

async function submitInput() {
    const input = view.inputEl;
    if (!input || !view.sessionId) return;
    const value = input.value;
    input.value = "";
    view.historyIndex = -1;
    // PowerShell echoes prompt + command itself (redirected stdin), so the
    // frontend must not echo the line again or it would appear twice.
    if (value) {
        view.history.push(value);
    }
    try {
        await invoke("terminal_write", { sessionId: view.sessionId, line: value });
    } catch (error) {
        view.console?.append(errorText(error), "error");
    }
}

function resolveCwd(app, targetPane) {
    // The terminal runs in the target (active) pane's directory: left active
    // -> left directory, right active -> right directory. Fallbacks (right
    // pane, then active pane) only apply when the target pane itself has no
    // local directory (remote/archive); "" lets the backend use home.
    if (targetPane?.mode === "local" && targetPane.localPath) return targetPane.localPath;
    const right = app.rightPane;
    if (right?.mode === "local" && right.localPath) return right.localPath;
    const active = app.activePane;
    if (active?.mode === "local" && active.localPath) return active.localPath;
    return "";
}

/**
 * Toggles the terminal view in the currently active pane (left or right,
 * via app.activePane). Opening moves the single terminal panel into that
 * pane, starts (or restarts) a PowerShell session in that pane's local
 * directory, and closing terminates the session in the pane it was opened
 * in, returning focus to the active pane.
 */
export async function toggleTerminal(app) {
    if (!app?.rightPane?.el) return;
    view.app = app;

    if (view.open) {
        view.open = false;
        const sessionId = view.sessionId;
        view.sessionId = null;
        view.hostPaneEl?.classList.remove("terminal-open");
        if (sessionId) {
            invoke("terminal_close", { sessionId }).catch(() => {});
        }
        app.activePane?.body?.focus?.({ preventScroll: true });
        return;
    }

    const targetPane = app.activePane ?? app.rightPane;
    if (!ensureView(app, targetPane)) return;
    const paneEl = targetPane.el;

    await ensureListener();

    // A preview in the target pane must give way to the terminal.
    targetPane.preview?.close?.();

    const cwd = resolveCwd(app, targetPane);
    view.cwd = cwd;
    view.open = true;
    paneEl.classList.add("terminal-open");
    if (view.cwdEl) {
        view.cwdEl.textContent = cwd || "Home";
        view.cwdEl.title = cwd || "Home directory";
    }

    try {
        view.sessionId = await invoke("terminal_open", { cwd });
        view.console?.append(`Terminal started${cwd ? ` in ${cwd}` : ""}. Type a command; Escape closes.`, "dim");
    } catch (error) {
        view.sessionId = null;
        view.console?.append(errorText(error), "error");
    }
    view.inputEl?.focus({ preventScroll: true });
}
