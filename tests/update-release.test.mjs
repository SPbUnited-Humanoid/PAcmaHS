import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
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

// Public-only vectors made with Tauri CLI 2.13.0 and disposable keys.
// Each signed payload is its platform ID, with --app-version 0.3.0 unless noted.
const signatures = {
  wrongKey:
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDMzN0Y4REU1NzcxMTI1MzIKUldReUpSRjM1WTEvTXdCUG81NlJZMWtCMFRJWFN3UDg1NmxPdWtZZ28yTVEzQlQvLzJHR1VLMUkK",
  pubkey:
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDBGMEY2MzUyMDBDQTdGRUQKUldUdGY4b0FVbU1QRDZCZncrK0l0S2lFU3czMTFsV1lROHpYRW5VNjRWQTdmVSsxY0dCTHlJaHMK",
  "windows-x86_64-nsis":
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUdGY4b0FVbU1QRDlMMEM3SDBmMHk4Z2VYOTdTdGRWNUVITGo1TmtmNHArNDVsQWl1THlqVlFPa1E4bWJuS05uQTk0ZXpWUnJ5M1FDM3ovZzJDd2xQeiswdHlUemt2d1FVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDI0ODIzCWZpbGU6cGF5bG9hZAl2ZXJzaW9uOjAuMy4wCmI2VXovTVhDSmQwV0NPWFFWZ09XalJuRFlMcTFjUVN0SnFndGdnZ25DVExKL1lTMFVndG5hVDNlcFRrUENJYVJvUHBNOWkxRjQ2aGJpekxzaWRpUUFBPT0K",
  "linux-x86_64-deb":
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUdGY4b0FVbU1QRHpMSXZxTTRJRXpOL3I5Zk5Yb2p2dmg0T1pmc0diSm5XMXFVdklRK09nNi80czVqQ1lUeDB5eDk1eDFuUFJ3aVh2TUVvbm1DQjFGQWNoRi9SdXZJT2dzPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDI0ODIzCWZpbGU6cGF5bG9hZAl2ZXJzaW9uOjAuMy4wCitNTk1EMnZaVVUrV3kwdytTRk12QVU5NUhhdGNCekN4NFBYdjVlYnA0bXRWOXUxamphTHQwQ3BiWnNrcnE3Yy9XTFB0c0V6bnJQZFZWUFZKSmhNcEJ3PT0K",
  "darwin-aarch64-app":
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUdGY4b0FVbU1QRDhlZHR3Zk9HT0lZVUdJRUlndG5XaUJoVzQ4V3RHMVZsZjFaQ3djUUZuUmU1bEZSL3ZXOWtJUlJ0S0d3Vm8xdEp1STJSeXZaUDBnV1gybDhYclliVkFVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDI0ODIzCWZpbGU6cGF5bG9hZAl2ZXJzaW9uOjAuMy4wCi9rVDg3aDZpb1JKN0hpSmoyM1lEWHFqY1lzRmFpd1p6UTY4WVZIRXpHSU9GT0c3SEJyekMrblpwRG5VSDVBeTQvdWlhQmxVRGIrZFB5Qy9TMHBvb0NRPT0K",
  noVersion:
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUdGY4b0FVbU1QRHpzSWRvZlN0SFVGYnVuV21LczVDT25DWFlXeEw0bFRjY3pzTUNpZnoyMlNmQlUvcks1WEo2OHVqSG93Y0V4OGhFY0Z4VDZxamsrb0FldUxFMk1TK2dnPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDI0ODIzCWZpbGU6cGF5bG9hZAoyQVFEK3ZaVkVBRHRlRnl5UWZZTjgyTkEvVDNlOFl0VDRVV1VqWUdRUUM2TXFkWmVtZU42RFFSUXFmVTFhSUJMMXhweVVQZTF3L2dkY3d0eUExbk9EZz09Cg==",
  otherVersion:
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUdGY4b0FVbU1QRDlxTGszNDdVdFBSeW5PRnIxeWtzS2RGNldtVnlDZy9DNWpFdUNQT1lhcUdoUy8yeW5hWXNvdGFIK2htWmhTdFNnTlRLRkJlTW5EUWxtL1lHUUNXa0FrPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDI0ODI0CWZpbGU6cGF5bG9hZAl2ZXJzaW9uOjAuMi4wCk5NSjZId1kwdU5OaSt2b2E2YUUrTjJwNytkenQrajYvcjRiWE9ZL3IvRWhNaEhhR0VpL3lWMkV0U2xXVTZZUEhtQ1R4cnlkcEdwcFBXc2lIQnR5WERnPT0K",
};
const key = signatures.pubkey;
const packages = [
  ["windows-x86_64-nsis", "nsis", "PAcmaHS_0.3.0_x64-setup.exe"],
  ["linux-x86_64-deb", "deb", "PAcmaHS_0.3.0_amd64.deb"],
  ["darwin-aarch64-app", "macos", "PAcmaHS.app.tar.gz"],
];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pacmahs-update-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const out = join(root, "out");
  mkdirSync(out);
  const files = [];
  for (const [platform, bundle, file] of packages) {
    mkdirSync(join(root, bundle));
    writeFileSync(join(root, bundle, file), platform);
    writeFileSync(
      join(root, bundle, file + ".sig"),
      signatures[platform] + "\n",
    );
    stage(platform, root, join(root, "stage"));
    const target = join(root, "Updater-" + platform);
    mkdirSync(target);
    for (const name of [file, file + ".sig"])
      writeFileSync(
        join(target, name),
        readFileSync(join(root, "stage", platform, name)),
      );
    if (bundle !== "macos") writeFileSync(join(out, file), platform);
    files.push(join(target, file));
  }
  return {
    out,
    files,
    publish: (pubkey = key, verifyOnly = false) =>
      manifest(root, out, "0.3.0", "Changes", pubkey, verifyOnly),
  };
}

test("Tauri signatures bind all three packages to the announced version; no manifest for prereleases", (t) => {
  const { out, publish } = fixture(t);
  publish(key, true);
  assert.equal(existsSync(join(out, "latest.json")), false);
  assert.equal(existsSync(join(out, packages[2][2])), false);
  publish();
  const result = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
  assert.deepEqual(
    Object.keys(result.platforms),
    packages.map(([platform]) => platform),
  );
  assert.equal(result.version, "0.3.0");
  for (const [platform, , file] of packages) {
    assert.equal(readFileSync(join(out, file), "utf8"), platform);
    assert.ok(
      result.platforms[platform].url.endsWith(
        "/releases/download/v0.3.0/" + file,
      ),
    );
    assert.equal(result.platforms[platform].signature, signatures[platform]);
  }
});

test("reject a wrong public key, unsigned or mismatched version, damaged package or missing signature before staging", (t) => {
  const { out, files, publish } = fixture(t);
  assert.throws(
    () => publish(signatures.wrongKey),
    /invalid updater signature/i,
  );
  const sig = files[0] + ".sig";
  for (const bad of [signatures.noVersion, signatures.otherVersion]) {
    writeFileSync(sig, bad);
    assert.throws(() => publish(), /signed version/i);
  }
  writeFileSync(sig, signatures[packages[0][0]]);
  writeFileSync(files[2], "tampered app");
  assert.throws(() => publish(key, true), /invalid updater signature/i);
  rmSync(files[2] + ".sig");
  assert.throws(() => publish(), /ENOENT/);
  assert.equal(existsSync(join(out, "latest.json")), false);
  assert.equal(existsSync(join(out, packages[2][2])), false);
});

for (const [platform, , file] of packages.slice(0, 2)) {
  test(`a signed ${platform} payload cannot replace the installer that passed its smoke test`, (t) => {
    const { out, publish } = fixture(t);
    const original = join(out, file);
    writeFileSync(original, "verified original");
    assert.throws(() => publish(), /verified installer/);
    assert.equal(readFileSync(original, "utf8"), "verified original");
    assert.equal(existsSync(join(out, "latest.json")), false);
  });
}

test("manual is the default, but an invalid or incomplete signing setup never downgrades silently", () => {
  assert.deepEqual(updaterConfig(), {});
  assert.equal(updaterConfig(key).plugins.updater.pubkey, key);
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
