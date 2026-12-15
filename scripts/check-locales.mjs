// Verifies the JSON language system stays in sync (AGENTS.md rule):
// - every shipped language file has exactly the keys of en.json
//   (no missing keys - the frontend would fall back to English, but new
//   UI text must be translated in ALL existing language files)
// - the project-root locales/ copies are identical to src/locales/
// Run: node scripts/check-locales.mjs
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL(".", import.meta.url)));
const srcDir = join(root, "src", "locales");
const rootDir = join(root, "locales");

const load = async (dir, file) => JSON.parse(await readFile(join(dir, file), "utf8"));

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
}

for (const file of files) {
  let rootText;
  try {
    rootText = await readFile(join(rootDir, file), "utf8");
  } catch {
    errors.push(`locales/${file} is missing - run: node scripts/sync-locales.mjs`);
    continue;
  }
  const srcText = await readFile(join(srcDir, file), "utf8");
  if (rootText.replace(/\r\n/g, "\n") !== srcText.replace(/\r\n/g, "\n")) {
    errors.push(`locales/${file} differs from src/locales/${file} - run: node scripts/sync-locales.mjs`);
  }
}

if (errors.length) {
  console.error(`Locale sync problems (${englishKeys.length} keys in en.json):`);
  for (const error of errors) console.error(` - ${error}`);
  process.exit(1);
}
console.log(`Locales consistent: ${files.join(", ")} (${englishKeys.length} keys each, root copies in sync)`);
