// Shared formatting and path helpers.

export function formatSize(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    const units = ["KB", "MB", "GB", "TB", "PB"];
    let size = value;
    let unit = 0;
    do {
        size /= 1024;
        if (size < 1024 || unit === units.length - 1) break;
        unit += 1;
    } while (true);
    return `${size.toFixed(1)} ${units[unit]}`;
}

export function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

export function debounce(fn, delay = 150) {
    let timer = null;
    return (...args) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            fn(...args);
        }, delay);
    };
}

export function basename(path) {
    if (!path) return "";
    const normalized = String(path).replaceAll("\\", "/").replace(/\/+$/, "");
    const index = normalized.lastIndexOf("/");
    return index >= 0 ? normalized.slice(index + 1) : normalized;
}

export function dirname(path) {
    if (!path) return "";
    const normalized = String(path).replaceAll("\\", "/").replace(/\/+$/, "");
    const index = normalized.lastIndexOf("/");
    if (index <= 0) return normalized.slice(0, index + 1) || "/";
    return normalized.slice(0, index);
}

export function extensionOf(name) {
    const index = name.lastIndexOf(".");
    if (index <= 0 || index === name.length - 1) return "";
    return name.slice(index + 1).toLowerCase();
}

export function wildcardMatches(pattern, text) {
    const regex = new RegExp(
        "^" +
            String(pattern)
                .replace(/[.+^${}()|[\]\\]/g, "\\$&")
                .replaceAll("*", ".*")
                .replaceAll("?", ".") +
            "$",
        "i",
    );
    return regex.test(text);
}

export function driveOf(path) {
    const match = /^([A-Za-z]:)[\\/]/.exec(String(path || ""));
    return match ? `${match[1].toUpperCase()}\\` : "";
}

const ARCHIVE_EXTENSIONS = [
    "zip", "rar", "cbr", "iso", "img", "tar", "tgz", "tbz", "tbz2", "txz", "tzst",
    "7z", "jar", "war", "ear", "apk", "cpio", "ar", "deb", "rpm", "cab", "chm",
    "wim", "dmg", "lha", "lzh", "xar", "gz", "gzip", "bz", "bz2", "xz", "lzma",
    "z", "zst", "zstd", "lz", "lz4", "br",
];

export function isArchiveName(name) {
    const lower = String(name || "").toLowerCase();
    if (lower.includes(".tar.")) return true;
    return ARCHIVE_EXTENSIONS.includes(extensionOf(lower));
}

const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico", "tif", "tiff"];
const AUDIO_EXT = ["mp3", "m4a", "aac", "wav", "aif", "aiff", "ogg", "flac", "opus", "wma"];
const VIDEO_EXT = ["mp4", "m4v", "mov", "webm", "flv", "mpg", "mpeg", "avi", "wmv", "asf", "mkv", "fxm"];
const TEXT_EXT = [
    "txt", "bat", "cmd", "log", "md", "json", "xml", "html", "htm", "css", "js", "mjs",
    "ts", "toml", "ini", "cfg", "yml", "yaml", "csv", "java", "cs", "rs", "c", "h",
    "cpp", "hpp", "py", "ps1", "sh", "sql", "php", "rb", "go", "gitignore", "properties",
];

export function previewKindForName(name) {
    const ext = extensionOf(name);
    if (ext === "pdf") return "pdf";
    if (IMAGE_EXT.includes(ext)) return "image";
    if (AUDIO_EXT.includes(ext)) return "audio";
    if (VIDEO_EXT.includes(ext)) return "video";
    if (TEXT_EXT.includes(ext)) return "text";
    return "unknown";
}

export function fileIcon(entry) {
    if (entry.directory) return "📁";
    const ext = extensionOf(entry.name);
    if (ext === "pdf") return "📕";
    if (IMAGE_EXT.includes(ext)) return "🖼";
    if (AUDIO_EXT.includes(ext)) return "🎵";
    if (VIDEO_EXT.includes(ext)) return "🎬";
    if (ARCHIVE_EXTENSIONS.includes(ext) || entry.name.toLowerCase().includes(".tar.")) return "🗜";
    if (TEXT_EXT.includes(ext)) return "📄";
    if (["exe", "bat", "cmd", "com", "lnk", "msi"].includes(ext)) return "⚙";
    return "📄";
}

export function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}
