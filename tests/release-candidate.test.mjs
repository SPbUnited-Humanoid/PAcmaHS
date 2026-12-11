import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseCandidate } from "../scripts/release-candidate.mjs";

const repository = "SPbUnited-Humanoid/PAcmaHS";
const event = {
  action: "closed",
  pull_request: {
    title: "Release 0.3.0",
    merged: true,
    merge_commit_sha: "a".repeat(40),
    head: { ref: "dev", repo: { full_name: repository } },
    base: { ref: "main" },
  },
};
const files = {
  "package.json": '{"version":"0.3.0"}',
  "package-lock.json":
    '{"version":"0.3.0","packages":{"":{"version":"0.3.0"}}}',
  "src-tauri/tauri.conf.json": '{"version":"0.3.0"}',
  "src-tauri/Cargo.toml": '[package]\nname = "pacmahs"\nversion = "0.3.0"\n',
  "src-tauri/Cargo.lock": '[[package]]\nname = "pacmahs"\nversion = "0.3.0"\n',
  "CHANGELOG.md": "## 0.3.0\n\n- New panel.\n",
};
const candidate = (payload = event, overrides = {}) =>
  releaseCandidate(
    payload,
    repository,
    (file) => overrides[file] ?? files[file],
  );

test("only the approved release title controls version and prerelease status", () => {
  assert.deepEqual(candidate(), { version: "0.3.0", prerelease: false });
  const rc = structuredClone(event);
  rc.pull_request.title += " (prerelease)";
  assert.equal(candidate(rc).prerelease, true);
  rc.pull_request.title = "Release 0.03.0";
  assert.throws(() => candidate(rc), /Use Release/);
});

test("a push, unmerged PR, task branch, fork and wrong destination cannot release", () => {
  for (const change of [
    (e) => (e.action = "synchronize"),
    (e) => (e.pull_request.merged = false),
    (e) => (e.pull_request.head.ref = "fix/resize"),
    (e) => (e.pull_request.head.repo.full_name = "fork/PAcmaHS"),
    (e) => (e.pull_request.base.ref = "dev"),
    (e) => (e.pull_request.merge_commit_sha = ""),
  ]) {
    const payload = structuredClone(event);
    change(payload);
    assert.throws(() => candidate(payload), /Only a merged/);
  }
});

test("metadata drift and a missing changelog stop the candidate", () => {
  for (const [file, value] of Object.entries(files))
    assert.throws(() =>
      candidate(event, { [file]: value.replaceAll("0.3.0", "0.2.0") }),
    );
  assert.throws(() =>
    candidate(event, {
      "package-lock.json":
        '{"version":"0.3.0","packages":{"":{"version":"0.2.0"}}}',
    }),
  );
});

test("pre-merge validation checks metadata but cannot authorize a build", () => {
  const draft = structuredClone(event);
  draft.action = "opened";
  draft.pull_request.merged = false;
  delete draft.pull_request.merge_commit_sha;
  const read = (file) => files[file];
  assert.equal(
    releaseCandidate(draft, repository, read, true).version,
    "0.3.0",
  );
  assert.throws(
    () => releaseCandidate(draft, repository, read),
    /Only a merged/,
  );
  assert.throws(
    () => releaseCandidate(event, repository, read, true),
    /Only a merged/,
  );
});
