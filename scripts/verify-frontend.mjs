import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

// Check what Tauri will embed, not what the dev server can serve from source.
export function verifyFrontend() {
  let root;
  return {
    name: "pacmahs-desktop-assets",
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    async writeBundle({ dir }, bundle) {
      const entries = Object.values(bundle).filter(
        (file) => file.type === "chunk" && file.isEntry && file.facadeModuleId,
      );
      for (const page of ["index.html", "simulator-3d.html"]) {
        const entry = entries.find(
          (file) => basename(file.facadeModuleId) === page,
        );
        // Never accept a stale page left in a reused output directory.
        if (!bundle[page] || !entry)
          this.error("Missing desktop entry: " + page);
        const html = await readFile(join(dir, page), "utf8");
        if (
          !html.includes(entry.fileName) ||
          !(await readFile(join(dir, entry.fileName))).length
        )
          this.error("Missing desktop script for " + page);
      }
      const model = "sim-3d/k1.glb";
      const source = await readFile(join(root, "public", model));
      if (!source.length || !source.equals(await readFile(join(dir, model))))
        this.error("Incorrect bundled K1 model: " + model);
    },
  };
}
