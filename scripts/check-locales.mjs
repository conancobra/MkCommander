// Verifies the JSON language system stays in sync (AGENTS.md rule):
// - every shipped language file has exactly the keys of en.json
//   (no missing keys - the frontend would fall back to English, but new
//   UI text must be translated in ALL existing language files)
// - the project-root locales/ and src-tauri/locales/ mirror copies are
//   identical to src/locales/
// - every context-menu label (CONTEXT_LABEL_KEYS) carries exactly one
//   <u>...</u> mnemonic and the letters are unique within the file,
//   otherwise letter-key activation in the context menu would be
//   ambiguous (hard failure, no warning-only mode)
// Run: node scripts/check-locales.mjs
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL(".", import.meta.url)));
const srcDir = join(root, "src", "locales");
const rootDir = join(root, "locales");
const tauriDir = join(root, "src-tauri", "locales");

const load = async (dir, file) => JSON.parse(await readFile(join(dir, file), "utf8"));

// Labels of the file/folder context menu (showContextMenu in main.js).
// Error-title keys such as context.openWithFailed are not menu entries
// and intentionally carry no mnemonic.
const CONTEXT_LABEL_KEYS = [
  "context.open",
  "context.edit",
  "context.print",
  "context.addFavorite",
  "context.viewOpposite",
  "context.openWith",
  "context.copyPath",
  "context.showInExplorer",
  "context.cut",
  "context.clipboardCopy",
  "context.packZip",
  "context.extract",
  "context.createShortcut",
  "context.delete",
  "context.rename",
  "context.copy",
  "context.move",
  "context.properties",
  "context.toggleHiddenFiles",
  "context.refresh",
  "context.disconnect",
  "context.leaveArchive",
];

// Labels of the free-field (folder) context menu - a separate menu
// instance, so its mnemonics only need to be unique within this set.
const FOLDER_CONTEXT_LABEL_KEYS = [
  "context.paste",
  "context.newFolder",
  "context.newFile",
  "context.toggleHiddenFiles",
  "context.refresh",
  "context.leaveArchive",
  "context.properties",
];

const files = (await readdir(srcDir)).filter((name) => name.endsWith(".json")).sort();
const english = await load(srcDir, "en.json");
const englishKeys = Object.keys(english);
const errors = [];

for (const file of files) {
  const data = await load(srcDir, file);
  const keys = Object.keys(data);
  const missing = englishKeys.filter((key) => !(key in data));
  const extra = keys.filter((key) => !(key in english));
  if (missing.length) errors.push(`${file} is missing ${missing.length} key(s): ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", …" : ""}`);
  if (extra.length) errors.push(`${file} has unknown key(s) not in en.json: ${extra.slice(0, 8).join(", ")}`);
  for (const key of keys) {
    if (typeof data[key] !== "string" || data[key].length === 0) {
      errors.push(`${file}: key "${key}" is empty or not a string`);
    }
  }
  for (const labelKeys of [CONTEXT_LABEL_KEYS, FOLDER_CONTEXT_LABEL_KEYS]) {
  const mnemonicOwners = new Map();
  for (const key of labelKeys) {
    const value = data[key];
    if (typeof value !== "string") continue; // missing keys are reported above
    const marks = [...value.matchAll(/<u>(.*?)<\/u>/g)];
    const openCount = (value.match(/<u>/g) || []).length;
    if (marks.length !== 1 || openCount !== 1) {
      errors.push(`${file}: context label "${key}" must contain exactly one <u>...</u> mnemonic (found ${openCount})`);
      continue;
    }
    const letter = marks[0][1].trim().toLowerCase();
    if (!/^[a-zäöüß]$/.test(letter)) {
      errors.push(`${file}: context label "${key}" mnemonic "${marks[0][1]}" is not a single letter`);
      continue;
    }
    if (mnemonicOwners.has(letter)) {
      errors.push(`${file}: duplicate context-menu mnemonic "${letter}" for "${mnemonicOwners.get(letter)}" and "${key}"`);
    } else {
      mnemonicOwners.set(letter, key);
    }
  }
  }
}

for (const [copyDir, label] of [[rootDir, "locales"], [tauriDir, "src-tauri/locales"]]) {
  for (const file of files) {
    let copyText;
    try {
      copyText = await readFile(join(copyDir, file), "utf8");
    } catch {
      errors.push(`${label}/${file} is missing - run: node scripts/sync-locales.mjs`);
      continue;
    }
    const srcText = await readFile(join(srcDir, file), "utf8");
    if (copyText.replace(/\r\n/g, "\n") !== srcText.replace(/\r\n/g, "\n")) {
      errors.push(`${label}/${file} differs from src/locales/${file} - run: node scripts/sync-locales.mjs`);
    }
  }
}

if (errors.length) {
  console.error(`Locale sync problems (${englishKeys.length} keys in en.json):`);
  for (const error of errors) console.error(` - ${error}`);
  process.exit(1);
}
console.log(`Locales consistent: ${files.join(", ")} (${englishKeys.length} keys each, root copies in sync)`);
