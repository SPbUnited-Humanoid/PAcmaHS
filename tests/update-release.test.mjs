import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  manifest,
  stage,
  updatePolicy,
  updaterConfig,
} from "../scripts/update-release.mjs";

test("release updater build requires a Tauri-formatted public key", () => {
  assert.deepEqual(updaterConfig(), {});
  assert.throws(() => updaterConfig("not-a-key"), /public key/);
  const pubkey = Buffer.from(
    "untrusted comment: minisign public key\nTEST",
  ).toString("base64");
  assert.equal(updaterConfig(pubkey).plugins.updater.pubkey, pubkey);
});
test("manifest lists all three installer formats; missing signature aborts publication", () => {
  const root = mkdtempSync(join(tmpdir(), "pacmahs-update-test-"));
  try {
    const out = join(root, "out");
    mkdirSync(out);
    const fixture = [
      ["windows-x86_64-nsis", "nsis", "PAcmaHS_0.3.0_x64-setup.exe"],
      ["linux-x86_64-deb", "deb", "PAcmaHS_0.3.0_amd64.deb"],
      ["darwin-aarch64-app", "macos", "PAcmaHS.app.tar.gz"],
    ];
    for (const [platform, bundle, file] of fixture) {
      mkdirSync(join(root, bundle));
      writeFileSync(join(root, bundle, file), platform);
      writeFileSync(join(root, bundle, file + ".sig"), "YWJjZA==\n");
      stage(platform, root, join(root, "stage"));
      const target = join(root, "Updater-" + platform);
      mkdirSync(target);
      for (const name of [file, file + ".sig"])
        writeFileSync(
          join(target, name),
          readFileSync(join(root, "stage", platform, name)),
        );
    }
    manifest(root, out, "0.3.0", "Changes");
    const result = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    assert.deepEqual(
      Object.keys(result.platforms),
      fixture.map(([platform]) => platform),
    );
    assert.equal(result.version, "0.3.0");
    for (const [platform, , file] of fixture) {
      assert.equal(readFileSync(join(out, file), "utf8"), platform);
      assert.match(
        result.platforms[platform].url,
        /\/releases\/download\/v0\.3\.0\//,
      );
      assert.equal(result.platforms[platform].signature, "YWJjZA==");
    }
    rmSync(join(root, "Updater-" + fixture[2][0], fixture[2][2] + ".sig"));
    assert.throws(() => manifest(root, out, "0.3.0", "Changes"), /ENOENT/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("manual is the default, but an invalid or incomplete signing setup never downgrades silently", () => {
  const key = Buffer.from(
    "untrusted comment: minisign public key\nTEST",
  ).toString("base64");
  assert.deepEqual(updatePolicy(), { mode: "manual", config: {} });
  assert.equal(updatePolicy("manual").mode, "manual");
  assert.deepEqual(updatePolicy("signed", key), {
    mode: "signed",
    config: updaterConfig(key),
  });
  assert.throws(() => updatePolicy("auto"), /manual or signed/);
  assert.throws(
    () => updatePolicy("signed", "  "),
    /PACMAHS_UPDATER_PUBLIC_KEY/,
  );
  assert.throws(() => updatePolicy("signed", "not-a-key"), /public key/);
  assert.throws(() => updatePolicy("manual", key), /signed/);
});
