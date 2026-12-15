// JSON-based UI language system.
//
// Canonical language files live in src/locales/*.json (embedded in the
// release build and served in dev). Additional files dropped into a
// `locales` folder next to the executable (or into the project-root
// locales/ copy) are discovered via the locale_list/locale_read backend
// commands and offered in the language selector as well.
//
// Fallback chain per key: selected language -> English -> the key itself
// (never an empty string, never an exception). Invalid locale files are
// ignored and also fall back to English. The backend serves en/de from
// copies embedded in the binary (see src-tauri/src/locales.rs), so the
// chain ends at real English text even in the packaged Store build where
// the working directory is unknown and the asset fetch may fail.
//
// Sync rule (see AGENTS.md): every new/changed UI string must be added as
// a key to en.json AND to every other language file in the folder
// (shipped src/locales/*.json and the root locales/ copies).
import { invoke } from "./api.js";

let currentLanguage = "en";
let fallbackMessages = {};
let messages = {};
let availableLanguages = ["en", "de"];

async function fetchEmbeddedLocale(name) {
    const response = await fetch(`locales/${name}.json`);
    if (!response.ok) throw new Error(`locale ${name} not found`);
    return response.json();
}

async function loadLocale(name) {
    // External files (next to the exe / project locales/) win over the
    // embedded copies so user-supplied translations take effect.
    try {
        const external = await invoke("locale_read", { name });
        if (typeof external === "string" && external.trim()) {
            return JSON.parse(external);
        }
    } catch {
        /* fall through to the embedded file */
    }
    return fetchEmbeddedLocale(name);
}

async function discoverLanguages() {
    const names = new Set(["en", "de"]);
    try {
        const external = await invoke("locale_list");
        if (Array.isArray(external)) {
            for (const name of external) names.add(name);
        }
    } catch {
        /* backend discovery is optional */
    }
    availableLanguages = [...names].sort((a, b) => {
        if (a === "en") return -1;
        if (b === "en") return 1;
        return a.localeCompare(b);
    });
}

export async function initI18n(preferred) {
    try {
        fallbackMessages = await loadLocale("en");
    } catch {
        fallbackMessages = {};
    }
    if (!Object.keys(fallbackMessages).length) {
        // Should be unreachable (the backend embeds en.json), but never
        // fail silently: raw keys in the UI are the symptom to report.
        console.error("MkCommander: built-in English locale unavailable; UI texts will fall back to keys.");
    }
    await discoverLanguages();
    const wanted = preferred && preferred !== "en" && fallbackMessages
        ? preferred
        : "en";
    currentLanguage = wanted;
    if (wanted === "en") {
        messages = { ...fallbackMessages };
    } else {
        try {
            const selected = await loadLocale(wanted);
            messages = { ...fallbackMessages, ...selected };
        } catch {
            currentLanguage = "en";
            messages = { ...fallbackMessages };
        }
    }
    return currentLanguage;
}

export async function setLanguage(name) {
    return initI18n(name);
}

export function getLanguage() {
    return currentLanguage;
}

export function getAvailableLanguages() {
    return [...availableLanguages];
}

// Translates a key, interpolating {param} placeholders. Falls back to
// English, then to the key itself - never empty, never throws.
export function t(key, params = {}) {
    let text = messages[key] ?? fallbackMessages[key] ?? key;
    text = String(text);
    for (const [name, value] of Object.entries(params)) {
        text = text.replaceAll(`{${name}}`, String(value ?? ""));
    }
    return text;
}

// Applies translations to static markup: [data-i18n] text, [data-i18n-html]
// inner HTML (menu mnemonics), [data-i18n-title], [data-i18n-placeholder]
// and [data-i18n-aria-label] attributes.
export function applyI18n(root = document) {
    root.querySelectorAll("[data-i18n]").forEach((element) => {
        element.textContent = t(element.dataset.i18n);
    });
    root.querySelectorAll("[data-i18n-html]").forEach((element) => {
        element.innerHTML = t(element.dataset.i18nHtml);
    });
    root.querySelectorAll("[data-i18n-title]").forEach((element) => {
        element.title = t(element.dataset.i18nTitle);
    });
    root.querySelectorAll("[data-i18n-placeholder]").forEach((element) => {
        element.placeholder = t(element.dataset.i18nPlaceholder);
    });
    root.querySelectorAll("[data-i18n-aria-label]").forEach((element) => {
        element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel));
    });
}
