// Modal dialogs built on native <dialog> elements.
import { escapeHtml } from "./util.js";

// Basis-Dialog für den Fortschrittsbalken (showProgress in main.js).
const modal = document.getElementById("modal");

// Von openModal verwaltete Dialoge. Jeder Aufruf erzeugt ein eigenes
// <dialog>-Element. So kann ein Bestätigungsdialog über einem bereits
// geöffneten Dialog (z. B. "Verzeichnisse synchronisieren") liegen, ohne
// dessen Inhalt zu ersetzen oder dessen Zustand zu verlieren.
const dialogs = [];

// ---------------------------------------------------------------------------
// Drag-to-move für interne Fenster/Dialoge
// ---------------------------------------------------------------------------
// Ein einziger mousedown-Handler auf Dokumentebene genügt: Er greift sich die
// Kopfzeile des jeweils getroffenen, offenen <dialog>-Elements. Dadurch sind
// alle Dialoge (auch der Fortschrittsdialog und künftige) verschiebbar, ohne
// dass jeder Aufrufer eigene Listener registrieren muss.
const DRAG_MARGIN = 8;
let dragState = null;

function clampPosition(value, low, high) {
    // Ist der Dialog größer als der sichtbare Bereich, bleibt die linke/obere
    // Kante am Rand stehen (low > high).
    return low > high ? low : Math.min(Math.max(value, low), high);
}

function setDragTranslate(dialog, x, y) {
    dialog.__dragOffset = { x, y };
    dialog.style.transform = `translate(${x}px, ${y}px)`;
}

// Hält einen bereits verschobenen Dialog nach einem Fenster-Resize im
// sichtbaren Bereich.
function clampDialogToViewport(dialog) {
    if (!dialog.open) return;
    const offset = dialog.__dragOffset || { x: 0, y: 0 };
    const rect = dialog.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const baseLeft = rect.left - offset.x;
    const baseTop = rect.top - offset.y;
    const x = clampPosition(
        offset.x,
        DRAG_MARGIN - baseLeft,
        window.innerWidth - DRAG_MARGIN - baseLeft - rect.width,
    );
    const y = clampPosition(
        offset.y,
        DRAG_MARGIN - baseTop,
        window.innerHeight - DRAG_MARGIN - baseTop - rect.height,
    );
    setDragTranslate(dialog, x, y);
}

function stopDragging() {
    if (!dragState) return;
    dragState.dialog.classList.remove("dragging");
    document.body.classList.remove("dialog-dragging");
    dragState = null;
    window.getSelection()?.removeAllRanges();
}

document.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const title = target.closest(".dialog-title");
    if (!title) return;
    const dialog = title.closest("dialog");
    if (!dialog || !dialog.open) return;
    // Buttons/Links in der Kopfzeile sollen klickbar bleiben.
    if (target.closest("button, a, input, select, textarea")) return;

    event.preventDefault();
    window.getSelection()?.removeAllRanges();

    const rect = dialog.getBoundingClientRect();
    const offset = dialog.__dragOffset || { x: 0, y: 0 };
    dragState = {
        dialog,
        startX: event.clientX,
        startY: event.clientY,
        originX: offset.x,
        originY: offset.y,
        baseLeft: rect.left - offset.x,
        baseTop: rect.top - offset.y,
        width: rect.width,
        height: rect.height,
    };
    dialog.classList.add("dragging");
    document.body.classList.add("dialog-dragging");
});

window.addEventListener("mousemove", (event) => {
    if (!dragState) return;
    // Falls das mouseup außerhalb des Fensters verloren ging: abbrechen, sobald
    // die linke Taste nicht mehr gedrückt ist.
    if ((event.buttons & 1) === 0) {
        stopDragging();
        return;
    }
    event.preventDefault();

    const x = dragState.originX + (event.clientX - dragState.startX);
    const y = dragState.originY + (event.clientY - dragState.startY);
    const clampedX = clampPosition(
        x,
        DRAG_MARGIN - dragState.baseLeft,
        window.innerWidth - DRAG_MARGIN - dragState.baseLeft - dragState.width,
    );
    const clampedY = clampPosition(
        y,
        DRAG_MARGIN - dragState.baseTop,
        window.innerHeight - DRAG_MARGIN - dragState.baseTop - dragState.height,
    );
    setDragTranslate(dragState.dialog, clampedX, clampedY);
});

window.addEventListener("mouseup", stopDragging);
window.addEventListener("blur", stopDragging);

// Textmarkierung während des Ziehens unterbinden, ohne Eingabefelder
// dauerhaft zu beeinträchtigen.
document.addEventListener("selectstart", (event) => {
    if (!dragState) return;
    const target = event.target;
    if (target instanceof Element && target.closest("input, textarea")) return;
    event.preventDefault();
});

window.addEventListener("resize", () => {
    document.querySelectorAll("dialog[open]").forEach(clampDialogToViewport);
});

const FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type='hidden'])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])",
].join(",");

// Alle sichtbaren, fokussierbaren Elemente eines Dialogs in DOM-Reihenfolge.
function focusableElements(root) {
    return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter((element) => element.getClientRects().length > 0);
}

// Wird von main.js als Guard verwendet, damit Tastaturkürzel nicht in die
// Dateiliste durchschlagen, solange irgendein Dialog offen ist.
export function isDialogOpen() {
    return dialogs.some((dialog) => dialog.open) || modal.open;
}

function activePaneBody() {
    return document.querySelector(".pane.active .list-body") || document.querySelector(".pane .list-body");
}

// Fokus nach dem Schließen: zuerst in den nächsttieferen offenen Dialog
// (z. B. zurück auf "Synchronize"), sonst an das aktive Datei-Panel.
function restoreFocus() {
    for (let index = dialogs.length - 1; index >= 0; index -= 1) {
        const dialog = dialogs[index];
        if (!dialog.open) continue;
        const target = dialog.__lastFocused && dialog.contains(dialog.__lastFocused)
            ? dialog.__lastFocused
            : focusableElements(dialog)[0];
        target?.focus({ preventScroll: true });
        return;
    }
    if (modal.open) return;
    const target = activePaneBody();
    if (target) target.focus({ preventScroll: true });
}

function buttonHtml(button) {
    const classes = [];
    if (button.primary) classes.push("primary");
    if (button.secondary) classes.push("secondary");
    if (button.danger) classes.push("danger");
    return `<button type="button" data-value="${escapeHtml(button.value ?? button.label)}" data-keep-open="${button.keepOpen ? "true" : "false"}" class="${classes.join(" ")}">${escapeHtml(button.label)}</button>`;
}

/**
 * Opens a modal dialog and resolves with the value of the clicked button.
 * Each call creates its own <dialog>, so nested confirmations stack on top
 * of an already open dialog instead of replacing it.
 * `onMount(dialog, close, bodyElement)` may wire up additional behaviour.
 */
export function openModal({
    title,
    body = "",
    buttons = [{ label: "OK", value: true, primary: true }],
    width = "",
    onMount = null,
    className = "",
}) {
    return new Promise((resolve) => {
        const dialog = document.createElement("dialog");
        dialog.className = className;
        dialog.style.width = width;
        dialog.innerHTML = `
            <div class="dialog-title">${escapeHtml(title)}</div>
            <div class="dialog-body">${body}</div>
            <div class="dialog-buttons"></div>`;
        dialogs.push(dialog);
        document.body.appendChild(dialog);

        const footer = dialog.querySelector(".dialog-buttons");
        footer.innerHTML = buttons
            .map((button) => (button.spacer ? '<span class="spacer"></span>' : buttonHtml(button)))
            .join("");

        let settled = false;
        let cleaned = false;
        const controller = new AbortController();

        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            controller.abort();
            dialog.remove();
            const index = dialogs.indexOf(dialog);
            if (index >= 0) dialogs.splice(index, 1);
            restoreFocus();
        };

        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (dialog.open) dialog.close();
            else cleanup();
            resolve(value);
        };

        footer.querySelectorAll("button").forEach((element) => {
            element.addEventListener("click", () => {
                if (element.dataset.keepOpen === "true") return;
                const raw = element.dataset.value;
                let value = raw;
                if (raw === "true") value = true;
                else if (raw === "false") value = false;
                finish(value);
            });
        });

        // Letztes fokussiertes Element merken, damit der Fokus nach einem
        // gestapelten Dialog genau dorthin zurückkehrt.
        dialog.addEventListener("focusin", (event) => {
            dialog.__lastFocused = event.target;
        }, { signal: controller.signal });

        dialog.addEventListener(
            "close",
            () => {
                if (!settled) {
                    settled = true;
                    resolve(null);
                }
                cleanup();
            },
            { once: true, signal: controller.signal },
        );
        dialog.addEventListener(
            "cancel",
            (event) => {
                event.preventDefault();
                const cancel = buttons.find((button) => button.cancel);
                if (cancel) finish(cancel.value ?? null);
                else finish(null);
            },
            { signal: controller.signal },
        );

        // Tastatursteuerung für den Dialog:
        // - Tab / Shift+Tab: Focus Trap innerhalb des Dialogs
        // - Pfeiltasten: Auswahl zwischen den Buttons wechseln
        // - Enter / Leertaste: fokussierten Button auslösen
        // - Escape: Dialog schließen (Cancel-Button, sonst null)
        // In Eingabefeldern bleiben Pfeil-, Tab- und Leertasten normal, damit
        // Textbearbeitung und Checkboxen unverändert funktionieren.
        const keyHandler = (event) => {
            const target = event.target;
            const typing = target instanceof HTMLElement
                && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

            if (event.key === "Tab") {
                event.preventDefault();
                event.stopPropagation();
                const items = focusableElements(dialog);
                if (!items.length) return;
                const current = items.indexOf(document.activeElement);
                let next;
                if (current < 0) next = event.shiftKey ? items.length - 1 : 0;
                else next = (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
                items[next].focus({ preventScroll: true });
                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                const cancel = buttons.find((button) => button.cancel);
                finish(cancel ? (cancel.value ?? null) : null);
                return;
            }

            if (typing) return;

            if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "ArrowRight" || event.key === "ArrowDown") {
                event.preventDefault();
                event.stopPropagation();
                const list = Array.from(dialog.querySelectorAll(".dialog-buttons button:not([disabled])"))
                    .filter((button) => button.getClientRects().length > 0);
                if (!list.length) return;
                const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                const current = list.indexOf(document.activeElement);
                const next = current < 0
                    ? (direction > 0 ? 0 : list.length - 1)
                    : (current + direction + list.length) % list.length;
                list[next].focus({ preventScroll: true });
                return;
            }

            if (event.key === "Enter" || event.key === " ") {
                const active = document.activeElement;
                if (active instanceof HTMLButtonElement && dialog.contains(active) && !active.disabled) {
                    event.preventDefault();
                    event.stopPropagation();
                    active.click();
                }
            }
        };
        dialog.addEventListener("keydown", keyHandler, { signal: controller.signal });

        dialog.showModal();
        const bodyElement = dialog.querySelector(".dialog-body");
        if (onMount) onMount(dialog, finish, bodyElement);

        // Startfokus: erster fokussierbarer Button/Option im Dialog.
        const initial = dialog.querySelector("[autofocus]") || focusableElements(dialog)[0];
        initial?.focus({ preventScroll: true });
    });
}

export function showMessage(title, message, options = {}) {
    return openModal({
        title,
        body: `<p class="dialog-message ${options.error ? "dialog-error" : ""}">${escapeHtml(message)}</p>`,
        buttons: [{ label: "OK", value: true, primary: true }],
        width: options.width || "",
    });
}

export function showError(title, message) {
    return showMessage(title, message, { error: true });
}

export function showConfirm(title, message, options = {}) {
    return openModal({
        title,
        body: `<p class="dialog-message">${escapeHtml(message)}</p>`,
        buttons: [
            { label: options.cancelLabel || "Cancel", value: false, cancel: true },
            {
                label: options.okLabel || "OK",
                value: true,
                primary: !options.danger,
                danger: Boolean(options.danger),
            },
        ],
        width: options.width || "",
    }).then((value) => value === true);
}

export function promptText(title, label, value = "", options = {}) {
    let inputRef = null;
    return openModal({
        title,
        body: `<label for="prompt-input">${escapeHtml(label)}</label><input id="prompt-input" type="${options.password ? "password" : "text"}" spellcheck="false" value="${escapeHtml(value)}" />`,
        buttons: [
            { label: "Cancel", value: null, cancel: true },
            { label: options.okLabel || "OK", value: "ok", primary: true },
        ],
        onMount(dialog) {
            const input = dialog.querySelector("#prompt-input");
            inputRef = input;
            setTimeout(() => {
                input.focus();
                input.select();
            }, 0);
            input.addEventListener("keydown", (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    dialog.querySelector('.dialog-buttons button[data-value="ok"]').click();
                }
            });
        },
    }).then((result) => (result === "ok" && inputRef ? inputRef.value : null));
}

export { modal };
