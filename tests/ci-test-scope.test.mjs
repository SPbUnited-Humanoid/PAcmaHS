import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedScopes,
  dispatch,
  pushPaths,
  scopedFiles,
  selectVerifiedBase,
} from "../scripts/ci-test-scope.mjs";

test("isolated UI, simulator, DualSense, robot and package changes have bounded scope", () => {
  for (const [file, expected] of [
    ["src/workspace.css", ["ui", "simUi"]],
    ["src/sim-field.ts", ["sim"]],
    ["src/sim3d/window.ts", ["sim"]],
    ["src/sim3d/Three-LICENSE.txt", ["installer"]],
    ["simulator-3d.html", ["sim"]],
    ["src/sim-3d-renderer.ts", ["sim"]],
    ["public/sim-3d/k1.glb", ["sim"]],
    ["tests/k1-sim-3d.browser.mjs", ["sim"]],
    ["sim/k1/world.hpp", ["sim"]],
    ["src-tauri/src/k1_sim/runtime.rs", ["sim"]],
    ["src-tauri/src/k1_bootstrap.rs", ["k1"]],
    ["src-tauri/src/k1/telemetry.rs", ["k1", "sim"]],
    ["src-tauri/src/dualsense/macos.rs", ["dualsense"]],
    ["src/dualsense-input.ts", ["dualsense"]],
    ["scripts/installers/windows.ps1", ["installer"]],
    ["scripts/release-notes.mjs", ["release"]],
    ["src-tauri/src/layout_menu.rs", ["ui", "nativeUi"]],
    ["tests/k1-sim-field.browser.mjs", ["sim"]],
    ["tests/dualsense.browser.mjs", ["dualsense"]],
  ])
    assert.deepEqual(changedScopes([file]), expected, file);
  assert.deepEqual(
    changedScopes([
      "src/themes/graphite.ts",
      "sim/k1/main.cpp",
      "src/dualsense.ts",
    ]),
    ["ui", "dualsense", "sim", "simUi"],
  );
});

test("shared or unknown changes are conservative and docs-only changes run no suites", () => {
  assert.deepEqual(
    changedScopes([
      "AGENTS.md",
      "docs/development.md",
      "README.md",
      "sim/k1/README.md",
    ]),
    [],
  );
  for (const file of [
    "package-lock.json",
    "scripts/verify-frontend.mjs",
    "src-tauri/src/main.rs",
    "Makefile",
    "tests/browser-fixture.mjs",
    ".github/workflows/pr-check.yml",
    "new/thing",
  ]) {
    assert.deepEqual(changedScopes(["docs/readme.md", file]), ["all"]);
  }
  assert.equal(dispatch([]).code, false);
  assert.equal(dispatch(["ui"]).rust, false);
  assert.equal(dispatch(["dualsense"]).simulator, false);
  assert.equal(dispatch(["sim"]).reader, false);
  assert.equal(dispatch(["all"]).installer, true);
});

test("scoped runner uses component suites while the full plan includes every test", () => {
  const tests = [
    "k1-layout.browser.mjs",
    "dualsense.browser.mjs",
    "k1-simulator.browser.mjs",
    "k1-bootstrap.browser.mjs",
    "ci-failure-summary.test.mjs",
    "k1-layout.test.mjs",
    "browser-fixture.mjs",
  ];
  assert.deepEqual(scopedFiles(tests, "browser", ["dualsense"]), [
    "dualsense.browser.mjs",
  ]);
  assert.deepEqual(scopedFiles(tests, "browser", ["sim"]), [
    "k1-simulator.browser.mjs",
  ]);
  assert.deepEqual(scopedFiles(tests, "browser", ["k1"]), [
    "k1-bootstrap.browser.mjs",
  ]);
  assert.deepEqual(scopedFiles(tests, "unit", ["ui"]), ["k1-layout.test.mjs"]);
  assert.equal(scopedFiles(tests, "browser", ["all"]).length, 4);
  assert.equal(scopedFiles(tests, "unit", ["all"]).length, 2);
});

test("uses the entire push, a dev merge base on first push, and both sides of renames", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pacmahs-ci-plan-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  const put = (name, value) => writeFileSync(join(cwd, name), value);
  const commit = () => {
    git(["add", "--all"]);
    git([
      "-c",
      "user.name=CI fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    ]);
    return git(["rev-parse", "HEAD"]).trim();
  };
  git(["init", "-q"]);
  put("old", "same content");
  const base = commit();
  git(["update-ref", "refs/remotes/origin/dev", base]);
  git(["mv", "old", "new"]);
  const interrupted = commit();
  put("later", "another commit");
  const head = commit();
  for (const before of [base, "0".repeat(40)]) {
    assert.deepEqual(pushPaths(before, head, git), ["later", "new", "old"]);
  }
  assert.equal(pushPaths("a".repeat(40), head, git), null);
  assert.equal(pushPaths("not-a-sha", head, git), null);
  put("README.md", "doc-only push after an interrupted code check");
  const docs = commit();
  assert.deepEqual(changedScopes(pushPaths(head, docs, git)), []);
  assert.equal(
    selectVerifiedBase(docs, [docs, "a".repeat(40), base], git),
    base,
  );
  assert.equal(selectVerifiedBase(docs, [interrupted], git), interrupted);
  assert.equal(selectVerifiedBase(docs, [], git), base);
  assert.equal(selectVerifiedBase(docs, null, git), null);
  assert.deepEqual(
    changedScopes(pushPaths(selectVerifiedBase(docs, [base], git), docs, git)),
    ["all"],
  );
  git(["update-ref", "refs/remotes/origin/dev", docs]);
  assert.equal(selectVerifiedBase(docs, [], git), null);
});

test("PR test workflows have no path filter and push calls their reusable jobs", () => {
  const workflow = (name) =>
    readFileSync(
      new URL("../.github/workflows/" + name + ".yml", import.meta.url),
      "utf8",
    ).split("\npermissions:")[0];
  for (const name of [
    "pr-check",
    "k1-soccer",
    "k1-windows-reader",
    "installer-preview",
  ]) {
    const trigger = workflow(name);
    assert.match(trigger, /pull_request:\n    branches: \[dev, main\]/, name);
    assert.doesNotMatch(trigger, /paths(?:-ignore)?:/, name);
  }
  assert.match(workflow("push-check"), /push:\n    branches: \["\*\*"\]/);
  assert.match(workflow("code-tests"), /default: '\["all"\]'/);
});

test("shared simulator UI gets browser coverage without invoking Rust or Docker", () => {
  const scopes = changedScopes(["src/workspace.css"]);
  assert.equal(dispatch(scopes).browser, true);
  assert.equal(dispatch(scopes).simulator, false);
  assert.equal(dispatch(scopes).rust, false);
  assert.deepEqual(
    scopedFiles(
      ["k1-layout.browser.mjs", "k1-simulator.browser.mjs"],
      "browser",
      scopes,
    ),
    ["k1-layout.browser.mjs", "k1-simulator.browser.mjs"],
  );
  assert.deepEqual(scopedFiles(["k1-simulator.test.mjs"], "unit", scopes), []);
});

test("real simulator checks run once and only from the dedicated workflow", () => {
  const read = (file) =>
    readFileSync(
      new URL("../.github/workflows/" + file + ".yml", import.meta.url),
      "utf8",
    );
  assert.doesNotMatch(read("code-tests"), /make [^\n]*sim-/);
  assert.match(
    read("push-check"),
    /if: needs\.scope\.outputs\.simulator == 'true'\n[\s\S]*?uses: \.\/\.github\/workflows\/k1-soccer\.yml/,
  );
  const sim = read("k1-soccer");
  for (const target of [
    "sim-smoke",
    "sim-movement",
    "sim-odometry",
    "sim-test",
    "sim-measure",
    "sim-panels",
  ])
    assert.match(sim, new RegExp("\\b" + target + "\\b"));
});
