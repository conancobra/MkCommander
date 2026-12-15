// Verifies that every version location agrees with the stored SemVer in
// src-tauri/Cargo.toml (plain SemVer X.Y.Z; displayed form is identical,
// patch increments by 1 per change). Run after each version bump:
// node scripts/check-version.mjs
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, new URL("..", import.meta.url)), "utf8");
const errors = [];
const check = (condition, message) => { if (!condition) errors.push(message); };

const cargo = read("src-tauri/Cargo.toml");
const stored = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
if (!stored) {
    console.error("No version found in src-tauri/Cargo.toml");
    process.exit(1);
}
const display = stored;

const tauriConf = JSON.parse(read("src-tauri/tauri.conf.json"));
check(tauriConf.version === stored, `tauri.conf.json version ${tauriConf.version} != ${stored}`);
const windowTitle = tauriConf.app?.windows?.[0]?.title || "";
check(windowTitle.includes(`v${stored}`), `tauri.conf.json window title "${windowTitle}" does not contain v${stored}`);

const pkg = JSON.parse(read("package.json"));
check(pkg.version === stored, `package.json version ${pkg.version} != ${stored}`);
const lock = JSON.parse(read("package-lock.json"));
check(lock.version === stored, `package-lock.json version ${lock.version} != ${stored}`);
check(lock.packages?.[""]?.version === stored, `package-lock.json root package version != ${stored}`);

const cargoLock = read("src-tauri/Cargo.lock");
const lockEntry = cargoLock.match(/name = "mkcommander"\s*\nversion = "([^"]+)"/)?.[1];
check(lockEntry === stored, `Cargo.lock mkcommander version ${lockEntry} != ${stored}`);

const menubar = read("src/js/menubar.js");
// The About body lives in the locale files (help.aboutBody with a
// {version} placeholder), so accept either the literal text or the
// version parameter passed to t() in menubar.js.
check(
    menubar.includes(`MkCommander ${display}`)
        || menubar.includes(`{ version: "${stored}" }`),
    `menubar.js About text does not show MkCommander ${display}`,
);

const mainJs = read("src/js/main.js");
check(mainJs.includes(`setTitle("MkCommander v${stored}")`), `main.js setTitle does not contain MkCommander v${stored}`);

for (const doc of ["README.md", "docs/TECHNICAL.md", "AGENTS.md", "FINAL_REPORT.md"]) {
    const text = read(doc);
    for (const match of text.matchAll(/MkCommander_(\d+\.\d+\.\d+)_x64/g)) {
        check(match[1] === stored, `${doc} installer version ${match[1]} != ${stored}`);
    }
}

if (errors.length) {
    console.error(`Version mismatch (${stored} / display ${display}):`);
    for (const error of errors) console.error(` - ${error}`);
    process.exit(1);
}
console.log(`Versions consistent: stored ${stored} (display ${display})`);
