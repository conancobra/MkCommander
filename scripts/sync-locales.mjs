// Copies the shipped language files (src/locales/*.json) to the
// project-root locales/ folder, which serves as the user-editable
// template/source copy. Run after editing any file in src/locales/:
//   node scripts/sync-locales.mjs
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL(".", import.meta.url)));
const source = join(root, "src", "locales");
const target = join(root, "locales");

await mkdir(target, { recursive: true });
for (const file of (await readdir(source)).filter((name) => name.endsWith(".json"))) {
  await copyFile(join(source, file), join(target, file));
  console.log(`copied locales/${file}`);
}
