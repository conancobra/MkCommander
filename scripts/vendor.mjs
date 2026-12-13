// Copies the PDF.js browser build into src/vendor so the app works offline
// without a JavaScript bundler.
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL(".", import.meta.url)));
const source = join(root, "node_modules", "pdfjs-dist", "build");
const target = join(root, "src", "vendor");

await mkdir(target, { recursive: true });
for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
  await copyFile(join(source, file), join(target, file));
  console.log(`copied ${file}`);
}
