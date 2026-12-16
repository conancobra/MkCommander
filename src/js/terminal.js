// Shared line console for the mise dialog plus the integrated terminal.
// The terminal itself is a real PTY session rendered with xterm.js:
// every keystroke reaches the PTY exactly once via term.onData, and raw
// PTY bytes (base64 from the backend) are decoded with a streaming
// TextDecoder into xterm, which handles echo/redraws/ANSI/`cls` natively.
import { invoke, listen } from "./api.js";
import { isDialogOpen } from "./dialogs.js";
import { t } from "./i18n.js";
import { Terminal } from "../vendor/xterm/xterm.mjs";
import { FitAddon } from "../vendor/xterm/addon-fit.mjs";

const MAX_OUTPUT_LINES = 2000;

/**
 * Creates an append-only line console bound to a <pre> element (mise dialog).
 * Lines are kept capped and the view auto-scrolls when already at the bottom.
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

// One independent terminal view per pane (left/right), keyed by the pane
// object itself so pane swaps keep each terminal with its own half.
// Both terminals can be visible and running at the same time; toggling
// only ever affects the currently active pane's view.
const views = new Map();
let listenerReady = false;
let escapeRegistered = false;
let lastApp = null;

function createPaneView(pane) {
    return {
        app: null,
        pane,
        panelEl: null,
        hostPaneEl: null,
        cwdEl: null,
        outputEl: null,
        term: null,
        fitAddon: null,
        decoder: null,
        resizeObserver: null,
        lastSize: null,
        sessionId: null,
        cwd: "",
        open: false,
    };
}

function viewFor(pane) {
    let view = views.get(pane);
    if (!view) {
        view = createPaneView(pane);
        views.set(pane, view);
    }
    return view;
}

function base64ToBytes(data) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function ensureListener() {
    if (listenerReady) return;
    listenerReady = true;
    await listen("terminal-output", (event) => {
        const payload = event.payload || {};
        if (typeof payload.data !== "string" || !payload.data) return;
        // Route by session id to the owning pane's terminal (both
        // terminals may be running at once).
        const view = [...views.values()].find((candidate) => candidate.sessionId && candidate.sessionId === payload.jobId);
        if (!view) return;
        // Streaming decode: incomplete multi-byte sequences at chunk
        // borders are held by the decoder instead of becoming replacement
        // characters, and escape sequences stay intact for xterm.
        view.decoder ??= new TextDecoder("utf-8");
        const text = view.decoder.decode(base64ToBytes(payload.data), { stream: true });
        if (text) view.term?.write(text);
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

/** Sends one input chunk to the PTY. This is the ONLY write path. */
function sendToPty(view, data) {
    const sessionId = view.sessionId;
    if (!sessionId || !data) return;
    invoke("terminal_write", { sessionId, line: data }).catch((error) => {
        // Show the ended-session error once; later in-flight writes for
        // the same dead session are suppressed instead of spamming.
        if (view.sessionId !== sessionId) return;
        view.sessionId = null;
        view.term?.write(`${errorText(error)}\r\n`);
    });
}

function fitTerminal(view) {
    if (!view.open || !view.term || !view.fitAddon || !view.outputEl) return null;
    // FitAddon needs a visible element; during open the class is already set.
    if (!view.outputEl.clientWidth || !view.outputEl.clientHeight) return null;
    try {
        view.fitAddon.fit();
    } catch {
        return null;
    }
    const size = { cols: view.term.cols, rows: view.term.rows };
    if (view.sessionId && (!view.lastSize || view.lastSize.cols !== size.cols || view.lastSize.rows !== size.rows)) {
        view.lastSize = size;
        invoke("terminal_resize", { sessionId: view.sessionId, cols: size.cols, rows: size.rows }).catch(() => {});
    }
    return size;
}

function ensureView(app, targetPane) {
    const paneEl = targetPane?.el || app.rightPane?.el;
    if (!paneEl) return null;
    const view = viewFor(targetPane);
    view.app = app;
    lastApp = app;

    if (view.panelEl) {
        // Each pane keeps its own panel forever (never moved between panes).
        view.hostPaneEl = paneEl;
        return view.panelEl;
    }

    const panel = document.createElement("div");
    panel.className = "terminal-panel";
    panel.innerHTML = `
        <div class="terminal-head">
            <span class="terminal-title">${t("terminal.title")}</span>
            <span class="terminal-cwd" title=""></span>
            <span class="spacer"></span>
            <button type="button" class="secondary terminal-close" title="${t("terminal.closeTitle")}">${t("common.close")}</button>
        </div>
        <div class="terminal-output" aria-label="${t("terminal.aria")}"></div>`;
    const footer = paneEl.querySelector(".list-footer");
    if (footer) footer.before(panel);
    else paneEl.appendChild(panel);

    view.panelEl = panel;
    view.hostPaneEl = paneEl;
    view.cwdEl = panel.querySelector(".terminal-cwd");
    view.outputEl = panel.querySelector(".terminal-output");

    panel.querySelector(".terminal-close")?.addEventListener("click", () => closeTerminalSession(view));

    // Escape hides the active pane's terminal view (unless a modal dialog
    // sits on top). Registered once for the whole module.
    if (!escapeRegistered) {
        escapeRegistered = true;
        document.addEventListener("keydown", (event) => {
            if (event.key !== "Escape" || isDialogOpen()) return;
            const activeView = lastApp ? views.get(lastApp.activePane) : null;
            if (activeView?.open) toggleTerminal(activeView.app);
        });
    }

    return panel;
}

/**
 * Creates the xterm.js emulator exactly once. Must run while the panel is
 * visible (after the `terminal-open` class is set), otherwise xterm
 * measures a character size of 0 in the hidden panel.
 */
function ensureTerminalEmulator(view) {
    if (view.term || !view.outputEl) return;
    // Real terminal emulation (vendored xterm.js; see scripts/vendor.mjs).
    const term = new Terminal({
        cursorBlink: true,
        fontFamily: 'Consolas, "Courier New", monospace',
        fontSize: 12,
        lineHeight: 1.2,
        scrollback: 5000,
        convertEol: false,
        theme: {
            background: "#161a1e",
            foreground: "#e6e6e6",
            cursor: "#ffd75e",
        },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(view.outputEl);
    view.term = term;
    view.fitAddon = fitAddon;
    view.decoder = new TextDecoder("utf-8");

    // App shortcuts (F-keys, Alt+mnemonics incl. Alt+F10) and Escape keep
    // working from inside the terminal: returning false lets the event
    // propagate to the document handlers without producing PTY input.
    // PageUp/PageDown are forwarded to the PTY exactly once here (xterm
    // would otherwise only scroll its viewport).
    term.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown") return true;
        if (event.key === "Tab") {
            // Tab belongs to the window, not the shell: switch the
            // focused half (to its terminal or its file list) instead of
            // sending a tab character to the PTY. Handled and stopped
            // here so the document-level Tab shortcut does not switch a
            // second time. Neither session is touched by this.
            event.preventDefault();
            event.stopPropagation();
            view.app?.switchPane?.();
            return false;
        }
        if (event.key === "Escape" || event.altKey || /^F\d{1,2}$/.test(event.key || "")) {
            return false;
        }
        if (event.key === "PageUp" || event.key === "PageDown") {
            sendToPty(view, event.key === "PageUp" ? "\u001b[5~" : "\u001b[6~");
            return false;
        }
        return true;
    });

    // Single input path: xterm's onData fires exactly once per keystroke,
    // paste or bracketed-paste chunk. No manual keydown forwarding.
    term.onData((data) => {
        if (!view.open) return;
        if (!view.sessionId) {
            // Session ended (e.g. shell exited): Enter restarts it, other
            // keys are ignored silently instead of spamming write errors.
            if (data === "\r" || data === "\n") restartTerminal(view);
            return;
        }
        sendToPty(view, data);
    });

    // Keep the PTY size in sync with the visible terminal size.
    if (typeof ResizeObserver !== "undefined") {
        view.resizeObserver = new ResizeObserver(() => fitTerminal(view));
        view.resizeObserver.observe(view.outputEl);
    }

}

async function restartTerminal(view) {
    const size = fitTerminal(view);
    try {
        view.sessionId = await invoke("terminal_open", {
            cwd: view.cwd,
            cols: size?.cols ?? view.term?.cols ?? 80,
            rows: size?.rows ?? view.term?.rows ?? 24,
        });
        view.lastSize = size;
        view.decoder = new TextDecoder("utf-8");
        view.term?.write(`${t("terminal.restarted")}\r\n`);
    } catch (error) {
        view.sessionId = null;
        view.term?.write(`${errorText(error)}\r\n`);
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
 * Terminates this pane's terminal session and hides its view (the head
 * close button of that pane's terminal). Distinct from toggleTerminal:
 * toggling only hides/shows the active pane's view while its session
 * continues in the background.
 */
function closeTerminalSession(view) {
    view.open = false;
    const sessionId = view.sessionId;
    view.sessionId = null;
    view.lastSize = null;
    view.hostPaneEl?.classList.remove("terminal-open");
    if (sessionId) {
        invoke("terminal_close", { sessionId }).catch(() => {});
    }
    (view.pane?.body ?? view.app?.activePane?.body)?.focus?.({ preventScroll: true });
}

/**
 * Focuses the given pane's terminal if it is open (used on Tab pane
 * switching so keyboard input passes cleanly to the other half's
 * terminal instead of the file list). Returns whether focus moved;
 * the other pane's session/view state is never touched.
 */
export function focusTerminalForPane(pane) {
    const view = views.get(pane);
    if (!view?.open || !view.term) return false;
    view.term.focus();
    return true;
}

/**
 * Toggles the terminal view of the currently active pane only (Extras ->
 * Terminal). Each pane owns an independent terminal: opening one half
 * never touches the other half's terminal, and both can be visible and
 * running at the same time. Toggling while visible hides only that
 * pane's view - its PTY session keeps running and its output keeps
 * accumulating in xterm. Toggling again shows the existing session
 * (refitted to the pane); a new session is started only when none
 * exists for that pane (first open, or after its head close button
 * terminated it).
 */
export async function toggleTerminal(app) {
    if (!app?.rightPane?.el) return;
    lastApp = app;

    const targetPane = app.activePane ?? app.rightPane;
    const existingView = views.get(targetPane);
    if (existingView?.open) {
        existingView.open = false;
        existingView.hostPaneEl?.classList.remove("terminal-open");
        app.activePane?.body?.focus?.({ preventScroll: true });
        return;
    }

    if (!ensureView(app, targetPane)) return;
    const view = views.get(targetPane);
    const paneEl = targetPane.el;

    await ensureListener();

    // A preview in the target pane must give way to the terminal.
    targetPane.preview?.close?.();

    const existingSession = Boolean(view.sessionId);
    if (!existingSession) {
        view.cwd = resolveCwd(app, targetPane);
    }
    const cwd = view.cwd;
    view.open = true;
    paneEl.classList.add("terminal-open");
    // First open only: create xterm while visible so it measures correctly.
    ensureTerminalEmulator(view);
    if (view.cwdEl) {
        view.cwdEl.textContent = cwd || t("terminal.home");
        view.cwdEl.title = cwd || t("terminal.homeDirectory");
    }

    // Fit first (panel is visible now); fitTerminal also resizes a
    // still-running PTY when the pane size changed while hidden.
    const size = fitTerminal(view);
    if (existingSession) {
        view.term?.focus();
        return;
    }
    try {
        view.sessionId = await invoke("terminal_open", {
            cwd,
            cols: size?.cols ?? view.term?.cols ?? 80,
            rows: size?.rows ?? view.term?.rows ?? 24,
        });
        view.lastSize = size;
        view.decoder = new TextDecoder("utf-8");
        view.term?.write(`${cwd ? t("terminal.startedIn", { cwd }) : t("terminal.started")}\r\n`);
    } catch (error) {
        view.sessionId = null;
        view.term?.write(`${errorText(error)}\r\n`);
    }
    view.term?.focus();
}
