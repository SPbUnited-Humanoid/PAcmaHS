import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Inno stages the Tauri notices and rejects a missing or altered copy", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pacmahs installer "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function run(mode, expected) {
    const { status, stderr } = spawnSync(
      process.execPath,
      ["scripts/installers/bundle-resources.mjs", mode, root],
      { encoding: "utf8" },
    );
    assert.equal(status, expected, stderr);
  }
  run("stage", 0);
  run("verify", 0);
  const notices = join(root, "third-party");
  writeFileSync(join(notices, "Booster-LICENSE.txt"), "wrong");
  run("verify", 1);
  rmSync(root, { recursive: true });
  run("stage", 0);
  rmSync(join(notices, "NUSim-LICENSE.txt"));
  run("verify", 1);
});
