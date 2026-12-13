import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { diagnostics, makeSummary } from "../scripts/ci-failure-summary.mjs";

const run = "https://github.com/example/project/actions/runs/10";
const step = {
  name: "Check dashboard sizes, interactions and Appearance",
  conclusion: "failure",
  started_at: "2026-12-12T22:15:40Z",
  completed_at: "2026-12-12T22:16:16Z",
};
const job = {
  id: 20,
  name: "Layout · Windows x64",
  conclusion: "failure",
  steps: [step],
};
const log = [
  "2026-12-12T22:15:39.0000000Z Error: unrelated setup output",
  "2026-12-12T22:16:15.2616939Z ✖ failing tests:",
  "2026-12-12T22:16:15.2617773Z ✖ Studio preset at 480×520 (331ms)",
  "2026-12-12T22:16:15.2618301Z   AssertionError [ERR_ASSERTION]: dashboard overflows horizontally by 8px (expected at most 1px)",
  "2026-12-12T22:16:15.2619003Z   at assertGeometry (file:///D:/a/tests/k1-layout.browser.mjs:39:3)",
  "2026-12-12T22:16:15.3016591Z ##[error]Process completed with exit code 1.",
  "2026-12-12T22:16:20.3016591Z Error: unrelated cleanup output",
].join("\r\n");

test("reports the specific Windows test, assertion, and source with the failed step", async () => {
  const result = await makeSummary(
    [job],
    async (id) => {
      assert.equal(id, 20);
      return log;
    },
    run,
  );
  assert.match(result, /Layout · Windows x64/);
  assert.match(result, /Check dashboard sizes, interactions and Appearance/);
  assert.match(result, /Studio preset at 480×520/);
  assert.match(
    result,
    /dashboard overflows horizontally by 8px \(expected at most 1px\)/,
  );
  assert.match(result, /k1-layout\.browser\.mjs:39:3/);
  assert.doesNotMatch(result, /unrelated|failing tests:/);
  assert.ok(result.indexOf("AssertionError") < result.indexOf("exit code 1"));
  assert.ok(result.includes(run + "/job/20"));
});

test("also reports native build errors and does not echo credential-looking diagnostics", () => {
  const result = diagnostics(
    [
      "\x1b[31merror[E0609]: no field on type\x1b[0m",
      "  --> src/k1/mod.rs:262:26",
      "npm error Authentication failed: TOKEN=example-test-secret",
      "##[error]password: ***",
      "##[error]Process completed with exit code 101.",
    ].join("\n"),
  );
  assert.deepEqual(result, [
    "error[E0609]: no field on type",
    "--> src/k1/mod.rs:262:26",
    "Process completed with exit code 101.",
  ]);
});

test("states that logs were unavailable instead of inventing a root cause", async () => {
  const result = await makeSummary(
    [job, { id: 21, name: "Skipped", conclusion: "skipped" }],
    async () => {
      throw new Error("not available");
    },
    run,
  );
  assert.match(result, /GitHub did not provide the job log/);
  assert.match(result, /Check dashboard sizes/);
  assert.doesNotMatch(result, /Skipped|not available/);
});

test("every top-level workflow calls the shared failure reporter only after a failing job", () => {
  for (const [file, dependencies] of Object.entries({
    "pr-check": "check, windows-setup-script",
    "desktop-ci": "prepare, desktop, publish",
    graphify: "graph",
    "installer-preview": "package",
    "k1-windows-reader": "loopback",
    "k1-soccer": "scenarios",
    "push-check":
      "scope, check, simulator, reader, installer, windows-setup-script",
  })) {
    const source = readFileSync(
      new URL("../.github/workflows/" + file + ".yml", import.meta.url),
      "utf8",
    );
    const reporter = source.split("\n  failure-summary:\n")[1];
    assert.ok(reporter, file);
    assert.ok(reporter.includes("needs: [" + dependencies + "]"), file);
    assert.ok(
      reporter.includes("always() && contains(needs.*.result, 'failure')"),
      file,
    );
    assert.ok(
      reporter.includes("uses: ./.github/workflows/failure-summary.yml"),
      file,
    );
  }
});
