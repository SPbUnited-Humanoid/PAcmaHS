// Inno packages the --no-bundle executable, so copy the common Tauri resource map explicitly.
import { constants, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, root] = process.argv.slice(2);
if (!root || !["stage", "verify"].includes(mode))
  throw new Error("Usage: bundle-resources.mjs stage|verify <directory>");
const tauri = fileURLToPath(new URL("../../src-tauri/", import.meta.url));
const { bundle } = JSON.parse(
  readFileSync(join(tauri, "tauri.conf.json"), "utf8"),
);
const files = Object.entries(bundle.resources);
if (files.length === 0 || Array.isArray(bundle.resources))
  throw new Error("Expected a non-empty Tauri file resource map");
for (const [source, target] of files) {
  const file = resolve(tauri, source);
  const destination = resolve(root, target);
  if (!destination.startsWith(resolve(root) + sep))
    throw new Error(`Invalid resource destination: ${target}`);
  if (mode === "stage") {
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(file, destination, constants.COPYFILE_EXCL);
  } else if (!readFileSync(file).equals(readFileSync(destination))) {
    throw new Error(`Incorrect installed resource: ${target}`);
  }
}
