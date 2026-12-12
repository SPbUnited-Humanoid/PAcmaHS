import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergedPull,
  releaseCandidate,
  versionedFiles,
} from "../scripts/release-candidate.mjs";

const repository = "SPbUnited-Humanoid/PAcmaHS";
const sha = "a".repeat(40);
const pr = {
  number: 42,
  title: "Fix motor view",
  merged_at: "2026-12-11",
  merge_commit_sha: sha,
  base: { ref: "main", repo: { full_name: repository } },
  head: { ref: "fix/motors", repo: { full_name: "fork/PAcmaHS" } },
};
const tags = [
  "v1.2.9",
  "v1.4.0",
  "v1.4.2",
  "v1.2.0",
  "v1.4.10",
  "v1.4.9",
  "v9.0.0-rc.1",
];
const stable = (tag_name) => ({
  tag_name,
  prerelease: false,
  draft: false,
  published_at: "2026-12-01T12:00:00Z",
});
const candidate = (overrides = {}, changelog = "") =>
  releaseCandidate(
    { ...pr, ...overrides },
    tags,
    changelog,
    repository,
    tags.map(stable),
  );

test("only the exact merged PR into this main qualifies, including fork PRs", () => {
  assert.equal(mergedPull([pr], repository, sha), pr);
  assert.equal(mergedPull([pr], repository, "b".repeat(40)), undefined);
  assert.equal(
    mergedPull([{ ...pr, merged_at: null }], repository, sha),
    undefined,
  );
  assert.equal(
    mergedPull([{ ...pr, base: { ...pr.base, ref: "dev" } }], repository, sha),
    undefined,
  );
});
test("major, minor/feat and default patch use numeric tag order", () => {
  assert.equal(
    candidate({ title: "feat!: Replace protocol" }).version,
    "2.0.0",
  );
  assert.equal(candidate({ labels: [{ name: "major" }] }).version, "2.0.0");
  assert.equal(
    candidate({ title: "feat(layout): Add presets" }).version,
    "1.5.0",
  );
  assert.equal(
    candidate({ title: "Release 1.5.0 (prerelease)" }).prerelease,
    true,
  );
  assert.throws(() => candidate({ title: "Release 1.7.0" }), /next major/);
  assert.equal(candidate().version, "1.4.11");
});
test("changelog beats PR notes; generated comparisons use the appropriate baseline", () => {
  assert.equal(
    candidate({}, "## 1.4.11\n\n- Changelog entry\n").notes,
    "- Changelog entry\n",
  );
  assert.match(
    candidate({ title: "major: Redesign" }).notes,
    /v1.2.0\.\.\.v2.0.0/,
  );
  assert.match(
    candidate({ title: "feat: Presets" }).notes,
    /v1.4.0\.\.\.v1.5.0/,
  );
  assert.match(
    candidate({ body: "## Changelog\n\n- Fix layout" }).notes,
    /Fix layout[\s\S]*v1.4.10\.\.\.v1.4.11/,
  );
});
test("all installer manifests agree without changing other packages", () => {
  const files = versionedFiles("1.5.0", (file) =>
    file.endsWith(".json")
      ? '{"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}'
      : '[[package]]\nname = "pacmahs"\nversion = "1.0.0"\n\n[[package]]\nname = "other"\nversion = "1.0.0"\n',
  );
  for (const contents of Object.values(files))
    assert.match(contents, /1\.5\.0/);
  assert.equal(
    JSON.parse(files["package-lock.json"]).packages[""].version,
    "1.5.0",
  );
  assert.match(
    files["src-tauri/Cargo.lock"],
    /name = "other"\nversion = "1.0.0"/,
  );
});
test("release PR fallback preserves the English and Russian changelog blocks", () => {
  const block =
    "### English\n\n- Download progress.\n\n### Русский\n\n- Ход скачивания.";
  const { notes } = candidate({
    body:
      "## English\n\nSummary only.\n\n## Changelog\n\n" +
      block +
      "\n\n## Review\n\nNot release notes.",
  });
  assert.ok(notes.startsWith(block));
  assert.doesNotMatch(notes, /Summary only|Not release notes/);
  assert.match(notes, /Changes since v1\.4\.10 \/ Изменения с v1\.4\.10/);
});

test("prerelease numbers remain reserved but comparisons start at a published stable ancestor", () => {
  const history = [
    stable("v1.2.0"),
    stable("v1.2.4"),
    { ...stable("v1.3.0"), prerelease: true },
    stable("v3.0.0"),
  ];
  const ancestors = ["v1.2.0", "v1.2.4", "v1.3.0"];
  const next = releaseCandidate(pr, ancestors, "", repository, history);
  assert.equal(next.version, "1.3.1");
  assert.match(next.notes, /v1\.2\.0\.\.\.v1\.3\.1/);
  const draft = { ...stable("v1.3.1"), draft: true, published_at: null };
  const skipped = releaseCandidate(
    pr,
    [...ancestors, "v1.3.1", "v1.3.2"],
    "",
    repository,
    [...history, draft],
  );
  assert.equal(skipped.version, "1.3.3");
  assert.match(skipped.notes, /v1\.2\.0\.\.\.v1\.3\.3/);
  const major = releaseCandidate(pr, [...ancestors, "v2.0.0"], "", repository, [
    ...history,
    { ...stable("v2.0.0"), prerelease: true },
  ]);
  assert.match(major.notes, /v1\.2\.0\.\.\.v2\.0\.1/);
  const first = releaseCandidate(pr, ["v1.3.0"], "", repository, history);
  assert.doesNotMatch(first.notes, /compare/);
});

test("editing a merged PR cannot mint a second numeric tag for a released commit", () => {
  const rerun = (edits, current) =>
    releaseCandidate(
      { ...pr, ...edits },
      tags,
      "",
      repository,
      tags.map(stable),
      current,
    );
  const current = ["ci-checkpoint", "v2.0.0-rc.2", "v1.4.11"];
  assert.equal(rerun({}, current).version, "1.4.11");
  assert.throws(
    () => rerun({ labels: [{ name: "minor" }] }, current),
    /v1\.4\.11/,
  );
  assert.throws(
    () => rerun({ title: "major: New runtime" }, current),
    /v1\.4\.11/,
  );
  assert.throws(() => rerun({}, [...current, "v2.0.0"]), /v2\.0\.0/);
});
