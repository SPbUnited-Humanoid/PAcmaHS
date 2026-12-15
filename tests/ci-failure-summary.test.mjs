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

test("keep Playwright timeout and locator details without publishing secrets", () => {
  const details = [
    "page.goto: Timeout 4500ms exceeded.",
    "locator.waitFor: Timeout 30000ms exceeded.",
    "  - waiting for locator('.live-camera') to be visible",
  ];
  assert.deepEqual(
    diagnostics(
      [...details, "  - waiting for locator('token=private')"].join("\n"),
    ),
    details.map((line) => line.trim()),
  );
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

test("explain a job that never acquired a runner using its check run, without fetching a missing log", async () => {
  let logCalls = 0;
  const result = await makeSummary(
    [
      {
        ...job,
        name: "Code · macos-15",
        conclusion: "cancelled",
        steps: [],
        runner_id: 0,
        check_run_url:
          "https://api.github.com/repos/example/project/check-runs/31",
      },
    ],
    async () => {
      logCalls++;
    },
    run,
    async (id) => {
      assert.equal(id, 31);
      return [
        {
          message:
            "The job was not acquired by Runner of type hosted even after multiple attempts",
        },
        {
          message:
            "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
        },
        { message: "TOKEN=do-not-echo" },
      ];
    },
  );
  assert.match(result, /runner capacity/i);
  assert.match(result, /No steps ran/);
  assert.doesNotMatch(result, /do-not-echo|log unavailable/);
  assert.equal(logCalls, 0);
});

test("a timeout reports the interrupted setup step, even when GitHub says cancelled", async () => {
  const result = await makeSummary(
    [
      {
        ...job,
        conclusion: "cancelled",
        steps: [
          {
            name: "Install browser and Linux dependencies",
            conclusion: "cancelled",
          },
          { name: "Run browser tests", conclusion: "skipped" },
        ],
      },
    ],
    async () => "",
    run,
    async () => [
      { message: "The job has exceeded the maximum execution time of 10m0s" },
    ],
  );
  assert.match(result, /time limit of 10m0s/);
  assert.match(result, /Install browser and Linux dependencies/);
  assert.doesNotMatch(result, /Run browser tests/);
});

test("distinguish superseded and manual runs from infrastructure failures", async () => {
  for (const [message, expected] of [
    [
      "Canceling since a higher priority waiting request for push-check-refs/heads/feature exists",
      /newer run/i,
    ],
    ["The run was canceled by @example.", /manually/i],
  ]) {
    const result = await makeSummary(
      [{ ...job, conclusion: "cancelled", runner_id: 0, steps: [] }],
      async () => "",
      run,
      async () => [
        { message: "Due to capacity constraints, jobs may wait." },
        { message },
      ],
    );
    assert.match(result, expected);
    assert.doesNotMatch(result, /runner capacity|@example|failed step/i);
  }
});

test("annotation errors do not hide test failures or turn unknown cancellations into timeouts", async () => {
  const result = await makeSummary(
    [
      job,
      { ...job, id: 22, name: "Layout", conclusion: "cancelled", steps: null },
    ],
    async () => log,
    run,
    async () => {
      throw new Error("forbidden");
    },
  );
  assert.match(result, /dashboard overflows/);
  assert.match(result, /Layout · cancelled/);
  assert.doesNotMatch(result, /forbidden|runner capacity|time limit/i);
});

test("every top-level workflow reports failed and cancelled jobs with read-only checks access", () => {
  for (const [file, dependencies] of Object.entries({
    "pr-check": "check, windows-setup-script",
    "desktop-ci": "prepare, desktop, publish",
    graphify: "graph",
    "installer-preview": "package",
    "k1-windows-reader": "loopback",
    "push-check": "scope, check, reader, installer, windows-setup-script",
  })) {
    const source = readFileSync(
      new URL("../.github/workflows/" + file + ".yml", import.meta.url),
      "utf8",
    );
    const reporter = source.split("\n  failure-summary:\n")[1];
    assert.ok(reporter, file);
    assert.ok(reporter.includes("needs: [" + dependencies + "]"), file);
    assert.ok(reporter.includes("always()"), file);
    assert.ok(reporter.includes("contains(needs.*.result, 'failure')"), file);
    assert.ok(reporter.includes("contains(needs.*.result, 'cancelled')"), file);
    assert.ok(reporter.includes("checks: read"), file);
    assert.ok(
      reporter.includes("uses: ./.github/workflows/failure-summary.yml"),
      file,
    );
  }
});
