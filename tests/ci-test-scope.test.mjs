import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedScopes,
  rustSuites,
  confirmedPr,
  waitForPrChecks,
  fullPrWorkflows,
  ranScopePlanner,
  dispatch,
  pushPaths,
  scopedFiles,
  selectVerifiedBase,
} from "../scripts/ci-test-scope.mjs";

test("isolated UI, simulator, DualSense, robot and package changes have bounded scope", () => {
  for (const [file, expected] of [
    ["src/workspace.css", ["ui"]],
    ["src/ui/demo-panel.ts", ["ui"]],
    ["src/ui/sim-mode.ts", ["ui", "sim"]],
    ["tests/k1-demo-panel.browser.mjs", ["ui"]],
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
    ["src-tauri/src/k1_audio.rs", ["k1"]],
    ["src/ui/audio-panel.ts", ["k1"]],
    ["src/ui/audio-panel.css", ["k1"]],
    ["robot/k1-audio/service.py", ["k1"]],
    ["robot/k1-audio/test_service.py", ["k1"]],
    ["robot/k1-audio/pacmahs-k1-audio.service", ["k1"]],
    ["tests/k1-audio.browser.mjs", ["k1"]],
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
    ["ui", "dualsense", "sim"],
  );
});

test("K1 input safety has targeted unit, browser, and native checks on push", () => {
  for (const file of [
    "src/k1-control.ts",
    "src/k1-control.css",
    "src/k1-live-control.ts",
    "src-tauri/src/k1_motion/stock_sdk.py",
    "src-tauri/src/k1_motion/test_stock_sdk.py",
    "src-tauri/src/k1_motion.rs",
    "src-tauri/src/k1_velocity.rs",
    "tests/k1-control.browser.mjs",
    "tests/k1-control-live.browser.mjs",
    "tests/k1-control-read-only.test.mjs",
  ])
    assert.deepEqual(changedScopes([file]), ["k1"], file);
  assert.deepEqual(scopedFiles(["k1-control.browser.mjs"], "browser", ["k1"]), [
    "k1-control.browser.mjs",
  ]);
  assert.deepEqual(
    scopedFiles(["k1-control-read-only.test.mjs"], "unit", ["k1"]),
    ["k1-control-read-only.test.mjs"],
  );
  assert.ok(
    rustSuites(["k1"]).some((args) => args.join(" ") === "--lib k1_velocity::"),
  );
  assert.ok(
    rustSuites(["k1"]).some(
      (args) => args.join(" ") === "--bin pacmahs k1_motion::",
    ),
  );
});

test("simulator body-mode browser coverage runs in both K1 and simulator scopes", () => {
  const name = "k1-control-simulator.browser.mjs";
  assert.deepEqual(changedScopes(["tests/" + name]), ["k1", "sim"]);
  for (const scopes of [["k1"], ["sim"], ["k1", "sim"], ["all"]])
    assert.deepEqual(scopedFiles([name], "browser", scopes), [name], scopes);
  assert.deepEqual(scopedFiles([name], "browser", ["dualsense"]), []);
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
  assert.equal(dispatch(["sim"]).code, true);
  assert.equal(dispatch(["sim"]).browser, true);
  assert.equal(dispatch(["sim"]).rust, true);
  assert.equal(dispatch(["sim"]).reader, false);
  assert.equal(dispatch(["sim"]).installer, false);
  assert.equal(dispatch(["all"]).installer, true);
});

test("the full plan and simulator pushes cover offline simulation without live panels", () => {
  const tests = [
    "k1-layout.browser.mjs",
    "dualsense.browser.mjs",
    "k1-simulator.browser.mjs",
    "k1-sim-3d.browser.mjs",
    "k1-sim-controllers.test.mjs",
    "k1-audio.browser.mjs",
    "k1-bootstrap.browser.mjs",
    "ci-failure-summary.test.mjs",
    "k1-layout.test.mjs",
    "browser-fixture.mjs",
  ];
  assert.deepEqual(scopedFiles(tests, "browser", ["dualsense"]), [
    "dualsense.browser.mjs",
  ]);
  assert.deepEqual(scopedFiles(tests, "browser", ["sim"]), [
    "k1-sim-3d.browser.mjs",
    "k1-simulator.browser.mjs",
  ]);
  assert.deepEqual(scopedFiles(tests, "browser", ["k1"]), [
    "k1-audio.browser.mjs",
    "k1-bootstrap.browser.mjs",
  ]);
  assert.deepEqual(scopedFiles(tests, "unit", ["ui"]), ["k1-layout.test.mjs"]);
  assert.equal(scopedFiles(tests, "browser", ["all"]).length, 6);
  assert.equal(scopedFiles(tests, "unit", ["all"]).length, 3);
  const files = readdirSync(new URL(".", import.meta.url));
  for (const scopes of [["all"], ["sim"]]) {
    const units = scopedFiles(files, "unit", scopes);
    const browser = scopedFiles(files, "browser", scopes);
    for (const file of [
      "k1-sim-controllers.test.mjs",
      "k1-simulator.test.mjs",
      "k1-simulator-3d-assets.test.mjs",
      "k1-simulator-3d-package.test.mjs",
    ])
      assert.ok(units.includes(file), file);
    for (const file of [
      "k1-sim-3d-renderer.browser.mjs",
      "k1-sim-3d.browser.mjs",
      "k1-sim-field.browser.mjs",
      "k1-sim-mode.browser.mjs",
      "k1-simulator.browser.mjs",
    ])
      assert.ok(browser.includes(file), file);
    assert.ok(![...units, ...browser].includes("k1-simulator.panels.mjs"));
  }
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
  for (const name of ["pr-check", "k1-windows-reader", "installer-preview"]) {
    const trigger = workflow(name);
    assert.match(trigger, /pull_request:\n    branches: \[dev, main\]/, name);
    assert.doesNotMatch(trigger, /paths(?:-ignore)?:/, name);
  }
  assert.match(workflow("push-check"), /push:\n    branches: \["\*\*"\]/);
  assert.match(workflow("code-tests"), /default: '\["all"\]'/);
});

test("the Linux WebKit image matches the lockfile and Mac layout shares the code runner", () => {
  const source = readFileSync(
    new URL("../.github/workflows/code-tests.yml", import.meta.url),
    "utf8",
  );
  const lock = JSON.parse(
    readFileSync(new URL("../package-lock.json", import.meta.url)),
  );
  const version = lock.packages["node_modules/playwright"].version;
  assert.ok(
    source.includes(`mcr.microsoft.com/playwright:v${version}-noble@sha256:`),
  );
  assert.doesNotMatch(source, /playwright install --with-deps/);
  const [code, linux, windows] = source.split(
    /\n  layout-(?:linux|windows):\n/,
  );
  assert.match(code, /macos-15/);
  assert.match(code, /matrix\.runner == 'macos-15' && 35 \|\| 25/);
  for (const name of ["installer-preview.yml", "desktop-ci.yml"]) {
    const workflow = readFileSync(
      new URL(`../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    assert.match(workflow, /platform: macOS arm64\s+runner: macos-15/);
  }
  assert.match(code, /inputs\.browser && runner\.os == 'macOS'/);
  assert.match(code, /PACMAHS_BROWSER: webkit/);
  assert.match(linux, /runs-on: ubuntu-24\.04/);
  assert.match(linux, /PACMAHS_BROWSER: webkit/);
  assert.doesNotMatch(linux, /playwright install|apt-get/);
  assert.match(windows, /runs-on: windows-2022/);
  assert.match(windows, /PACMAHS_BROWSER: chromium/);
  for (const job of [code, linux, windows]) {
    assert.match(job, /if: inputs\.browser/);
    assert.match(job, /node scripts\/ci-test-scope\.mjs browser/);
  }
});

test("CI does not download the simulator, and the local entry points are unchanged", () => {
  const workflows = new URL("../.github/workflows/", import.meta.url);
  const localMakefile = readFileSync(
    new URL("../Makefile", import.meta.url),
    "utf8",
  );
  const names = readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(!names.includes("k1-soccer.yml"));
  for (const name of names) {
    const source = readFileSync(new URL(name, workflows), "utf8");
    assert.doesNotMatch(
      source,
      /k1-soccer|pacmahs-k1:sim|sim\/k1\/|\bmake sim-|\bnpm run test:sim/,
      name,
    );
  }
  for (const target of ["sim-test", "sim-panels", "sim-loop", "sim-vision"])
    assert.match(localMakefile, new RegExp("^" + target + ":", "m"));
  // Live Rust cases are #[ignore] and require an explicit local --ignored run.
  assert.deepEqual(rustSuites(["all"]), [[]]);
  assert.deepEqual(rustSuites(["sim"]), [
    ["--lib", "k1::"],
    ["--bin", "pacmahs", "k1_sim::"],
  ]);
  assert.deepEqual(rustSuites(["k1", "sim"]), rustSuites(["k1"]));
});

function prFixture() {
  const repo = "org/app";
  const branch = "feat/field";
  const sha = "a".repeat(40);
  const ownRepo = { full_name: repo };
  const pr = {
    number: 7,
    state: "open",
    head: { ref: branch, sha, repo: ownRepo },
    base: { ref: "dev", repo: ownRepo },
  };
  const good = fullPrWorkflows.map((file) => ({
    event: "pull_request",
    head_sha: sha,
    path: ".github/workflows/" + file,
    pull_requests: [{ number: pr.number }],
  }));
  const query = (pulls, workflow_runs) => async (path, params) => {
    if (path === "/pulls") {
      assert.equal(params.head, "org:feat/field");
      return pulls;
    }
    assert.equal(path, "/actions/runs");
    assert.equal(params.head_sha, sha);
    return { workflow_runs };
  };
  return { repo, branch, sha, pr, good, query };
}

test("push skips only when the exact open PR has all of its checks registered", async () => {
  const { repo, branch, sha, pr, good, query } = prFixture();
  assert.equal(await confirmedPr(repo, branch, sha, query([pr], good)), 7);
  for (const pulls of [
    [],
    [{ ...pr, state: "closed" }],
    [{ ...pr, base: { ...pr.base, ref: "feature" } }],
    [{ ...pr, head: { ...pr.head, repo: { full_name: "fork/app" } } }],
    [{ ...pr, head: { ...pr.head, sha: "b".repeat(40) } }],
  ]) {
    assert.equal(
      await confirmedPr(repo, branch, sha, query(pulls, good)),
      null,
    );
  }
  for (const runs of [
    [],
    good.slice(1),
    good.map((run) => ({ ...run, event: "push" })),
    good.map((run) => ({ ...run, pull_requests: [{ number: 99 }] })),
    good.map((run) => ({ ...run, conclusion: "cancelled" })),
  ]) {
    assert.equal(await confirmedPr(repo, branch, sha, query([pr], runs)), null);
  }
  assert.equal(
    await confirmedPr(repo, branch, sha, async () => {
      throw new Error("GitHub unavailable");
    }),
    null,
  );
});

test("wait for PR registration and stop polling as soon as the last workflow appears", async () => {
  const { repo, branch, sha, pr, good, query } = prFixture();
  const delays = [];
  const result = await waitForPrChecks(
    repo,
    branch,
    sha,
    (path, params) =>
      query(
        delays.length ? [pr] : [],
        delays.length === 1 ? good.slice(0, 2) : good,
      )(path, params),
    (ms) => delays.push(ms),
  );
  assert.equal(result, pr.number);
  assert.deepEqual(delays, [5000, 10000]);
  assert.equal(
    await waitForPrChecks(repo, branch, sha, query([pr], good), assert.fail),
    pr.number,
  );
});

test("keep the push plan after the last poll if coverage is incomplete or unknown", async () => {
  const { repo, branch, sha, pr, good, query } = prFixture();
  for (const lookup of [
    query([], []),
    query([pr], good.slice(0, 2)),
    query(
      [pr],
      good.map((run) => ({ ...run, head_sha: "b".repeat(40) })),
    ),
    async () => {
      throw new Error("offline");
    },
  ]) {
    const delays = [];
    assert.equal(
      await waitForPrChecks(repo, branch, sha, lookup, (ms) => delays.push(ms)),
      null,
    );
    assert.deepEqual(delays, [5000, 10000, 15000]);
  }
  for (const target of ["dev", "main"])
    assert.equal(
      await waitForPrChecks(repo, target, sha, assert.fail, assert.fail),
      null,
    );
});

test("a push that skipped its planner cannot become a verified diff baseline", () => {
  const job = {
    name: "Select affected components",
    steps: [{ name: "Plan checks from the Git diff", conclusion: "success" }],
  };
  assert.equal(ranScopePlanner([job]), true);
  assert.equal(ranScopePlanner([]), false);
  assert.equal(ranScopePlanner([{ ...job, steps: [] }]), false);
  assert.equal(
    ranScopePlanner([
      { ...job, steps: [{ ...job.steps[0], conclusion: "skipped" }] },
    ]),
    false,
  );
});
