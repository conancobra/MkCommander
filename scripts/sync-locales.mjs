// Copies the shipped language files (src/locales/*.json) to their mirror
// folders: the project-root locales/ folder (user-editable template) and
// src-tauri/locales/ (Tauri bundle resources, installed next to the EXE).
// Run after editing any file in src/locales/:
//   node scripts/sync-locales.mjs
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL(".", import.meta.url)));
const source = join(root, "src", "locales");
const targets = [
  { dir: join(root, "locales"), label: "locales" },
  { dir: join(root, "src-tauri", "locales"), label: "src-tauri/locales" },
];

const files = (await readdir(source)).filter((name) => name.endsWith(".json"));
for (const { dir, label } of targets) {
  await mkdir(dir, { recursive: true });
  for (const file of files) {
    await copyFile(join(source, file), join(dir, file));
    console.log(`copied ${label}/${file}`);
  }
}
