import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicationState } from "../scripts/release-publication.mjs";

const sha = "a".repeat(40);
const tag = "v1.3.1";
const names = [
  "setup.exe",
  "app.deb",
  "app.dmg",
  "SHA256SUMS.txt",
  "latest.json",
  "app.tar.gz",
];
const assets = names.map((name) => ({
  name,
  state: "uploaded",
  size: Buffer.byteLength(name),
  digest: "sha256:" + createHash("sha256").update(name).digest("hex"),
}));
const published = {
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: "2026-12-11T00:00:00Z",
  assets,
};
const check = (releases, overrides = {}) =>
  publicationState({
    tag,
    sha,
    tags: [{ name: tag, commit: { sha } }],
    prerelease: false,
    releases,
    ...overrides,
  });

test("prepare a missing tag or resume after tag creation, never modify a mismatched tag or draft", () => {
  assert.equal(check([], { tags: [] }), "create-tag");
  assert.equal(
    check([{ ...published, tag_name: tag + "0" }]),
    "create-release",
  );
  assert.throws(
    () =>
      check([published], {
        tags: [{ name: tag, commit: { sha: "b".repeat(40) } }],
      }),
    /commit/,
  );
  assert.throws(() => check([published], { tags: [] }), /commit/);
  assert.throws(
    () => check([{ ...published, draft: true, assets: [] }], { tags: [] }),
    /draft/,
  );
  assert.throws(
    () => check([{ ...published, published_at: null }]),
    /published/,
  );
  assert.throws(() => check([published], { prerelease: true }), /prerelease/);
  assert.throws(() => check([published, published]), /multiple/);
});

test("a retry accepts only the expected uploaded files with identical bytes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pacmahs-publication-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = names.map((name) => {
    const file = join(dir, name);
    writeFileSync(file, name);
    return file;
  });
  const retry = (list) => check([{ ...published, assets: list }], { files });
  assert.equal(retry([...assets].reverse()), "published");
  assert.equal(
    check([{ ...published, prerelease: true, assets: assets.slice(0, 4) }], {
      prerelease: true,
      files: files.slice(0, 4),
    }),
    "published",
  );
  assert.throws(() => retry(assets.slice(0, 4)), /assets/);
  assert.throws(() => retry([...assets, assets[0]]), /assets/);
  for (const mismatch of [
    { name: "other.exe" },
    { state: "starter" },
    { size: 0 },
    { digest: null },
    { digest: assets[1].digest },
  ]) {
    assert.throws(
      () => retry([{ ...assets[0], ...mismatch }, ...assets.slice(1)]),
      /setup.exe/,
    );
  }
  writeFileSync(files[5], "tampered!!");
  assert.throws(() => retry(assets), /app.tar.gz/);
});

test("a tag added after preparation still prevents publishing another version at this SHA", () => {
  const tags = [
    { name: "v1.2.0", commit: { sha: "b".repeat(40) } },
    { name: "v2.0.0-rc.1", commit: { sha } },
    { name: "nightly", commit: { sha } },
  ];
  assert.equal(check([], { tags }), "create-tag");
  tags.push({ name: "v1.4.0", commit: { sha } });
  assert.throws(() => check([], { tags }), /v1\.4\.0/);
  tags.push({ name: tag, commit: { sha } });
  assert.throws(() => check([], { tags }), /v1\.4\.0/);
});
