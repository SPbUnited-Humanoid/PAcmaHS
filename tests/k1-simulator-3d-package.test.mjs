import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "vite";

// The browser tests use the dev server; Tauri ships the production output.
async function bundle(t, options = {}, plugins = []) {
  const outDir = await mkdtemp(join(tmpdir(), "pacmahs 3d package "));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  await build({
    build: { ...options, outDir, emptyOutDir: true },
    logLevel: "silent", // The negative cases intentionally fail a build.
    plugins,
  });
  return outDir;
}

test("the desktop bundle has separate working entries and the local K1 model", async (t) => {
  const dir = await bundle(t);
  const entries = new Set();
  for (const page of ["index.html", "simulator-3d.html"]) {
    const html = await readFile(join(dir, page), "utf8");
    const script = html.match(/<script[^>]+src="\/([^"]+\.js)"/)?.[1];
    assert.ok(script, page);
    assert.ok((await readFile(join(dir, script))).length > 0, script);
    entries.add(script);
  }
  assert.equal(entries.size, 2);
  assert.ok(
    (await readFile(join(dir, "sim-3d/k1.glb"))).equals(
      await readFile("public/sim-3d/k1.glb"),
    ),
  );
});

test("a missing 3D page fails the production build", async (t) => {
  await assert.rejects(
    bundle(t, {}, [
      {
        name: "drop-secondary-entry",
        options(options) {
          options.input = ["index.html"];
        },
      },
    ]),
    /simulator-3d\.html/,
  );
});

test("a missing bundled K1 model fails the production build", async (t) => {
  await assert.rejects(bundle(t, { copyPublicDir: false }), /k1\.glb/);
});
