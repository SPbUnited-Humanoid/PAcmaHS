// CI-only selection. Local npm/Make commands deliberately keep their full suites.
import { appendFileSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const all = "all";
const sections = [
  "ui",
  "k1",
  "dualsense",
  "sim",
  "installer",
  "release",
  "nativeUi",
];
const rustSections = ["k1", "sim", "dualsense", "release", "nativeUi"];
const browserSections = ["ui", ...rustSections];

export function testScope(name) {
  if (/^(k1-sim|sim[-3]|world\.)/.test(name)) return "sim";
  if (/^(dualsense|k1-joystick)/.test(name)) return "dualsense";
  if (/^k1-(audio|bootstrap|control|profile|live-preview)/.test(name))
    return "k1";
  if (/^(app-update|release-|update-release)/.test(name)) return "release";
  if (/^(installer-|webview-doctor)/.test(name)) return "installer";
  if (
    /^k1-(battery-history|behavior-map|chart|demo-panel|dock-auto-scroll|layout|motors|native-layout-menu|workspace)/.test(
      name,
    )
  )
    return "ui";
  if (/^ci-[^/]+\.test\.mjs$/.test(name)) return "ci";
  return all; // New or cross-cutting test files are never silently dropped.
}

function testScopes(name) {
  // The K1 panel and the managed simulator both feed this browser regression.
  if (name === "k1-control-simulator.browser.mjs") return ["k1", "sim"];
  return [testScope(name)];
}

export function changedScopes(paths) {
  const relevant = new Set();
  for (const path of paths) {
    if (/\.md$/i.test(path)) continue;
    let scopes;
    if (/^tests\/[^/]+\.(test|browser)\.mjs$/.test(path))
      scopes = testScopes(path.slice("tests/".length));
    else if (/^tests\/browser-fixture\.mjs$/.test(path)) scopes = [all];
    else if (/^src\/.*-LICENSE\.txt$/.test(path)) scopes = ["installer"];
    else if (path === "src/ui/sim-mode.ts") scopes = ["ui", "sim"];
    else if (
      /^(simulator-3d\.html$|sim\/|public\/sim-3d\/|src\/(sim[-/]|sim3d\/|ui\/sim-)|src-tauri\/src\/(k1_sim[./]|k1\/simulator_contract\.rs)|tests\/k1-simulator\.panels\.mjs$)/.test(
        path,
      )
    )
      scopes = ["sim"];
    else if (
      /^(src\/(dualsense|joystick)|src-tauri\/src\/dualsense(?:[./]|$))/.test(
        path,
      )
    )
      scopes = ["dualsense"];
    else if (
      /^(?:robot\/k1-audio\/|src\/(?:ui\/audio-panel|k1-(?:control|live-control))\.|src-tauri\/src\/k1_(?:audio|bootstrap|credentials|motion|start_bridges|velocity))/.test(
        path,
      )
    )
      scopes = ["k1"];
    else if (
      /^(src\/(k1-client|live-camera)|src-tauri\/src\/(k1\/|k1_))/.test(path)
    )
      scopes = ["k1", "sim"];
    else if (
      /^(src-tauri\/k1-native-reader\/|scripts\/(?:stage-k1-reader|build-k1-windows-reader|smoke-k1-windows-reader)|src-tauri\/tauri\.k1-)/.test(
        path,
      )
    )
      scopes = ["k1", "installer"];
    else if (
      /^(src\/app-update|src-tauri\/src\/app_update\.rs|scripts\/(?:release-|update-release|verify-updater))/.test(
        path,
      )
    )
      scopes = ["release"];
    else if (/^src-tauri\/src\/layout_/.test(path)) scopes = ["ui", "nativeUi"];
    else if (
      /^(scripts\/(?:installers\/|desktop\.sh|ci-smoke-package)|src-tauri\/(?:icons\/|tauri\.bundle\.conf\.json))/.test(
        path,
      )
    )
      scopes = ["installer"];
    else if (/^src\/(?:main\.ts|ui\/shell\.ts)$/.test(path))
      scopes = ["ui", "k1", "dualsense", "sim", "release"];
    else if (/^src\/(?:workspace\.css$|themes\/)/.test(path)) scopes = ["ui"];
    else if (/^(src\/|index\.html$)/.test(path)) scopes = ["ui"];
    else if (
      /^(?:docs\/|\.agents\/|\.github\/(?:ISSUE_TEMPLATE\/|pull_request_template\.md$)|README\.md$|CHANGELOG\.md$|AGENTS\.md$|\.graphifyignore$|\.gitignore$)/.test(
        path,
      )
    )
      scopes = [];
    else scopes = [all]; // Workflows, lockfiles, shared Rust/TS and unknown areas.
    if (scopes.includes(all) || scopes.includes("ci")) return [all];
    for (const scope of scopes) relevant.add(scope);
  }
  return sections.filter((scope) => relevant.has(scope));
}

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function selectVerifiedBase(after, successful, run = git) {
  if (!sha.test(after ?? "")) return null;
  const ancestor = (candidate) => {
    if (!sha.test(candidate ?? "") || candidate === after) return false;
    try {
      run(["merge-base", "--is-ancestor", candidate, after]);
      return true;
    } catch {
      return false;
    }
  };
  if (Array.isArray(successful)) {
    const checked = successful.find(ancestor);
    if (checked) return checked;
    try {
      // A branch with no successful run still needs every change from dev,
      // not just the tip of an earlier cancelled or pending push.
      const fork = run(["merge-base", "refs/remotes/origin/dev", after]).trim();
      return ancestor(fork) ? fork : null;
    } catch {
      return null;
    }
  }
  return null; // No usable CI history: do not skip any suite.
}

function githubQuery(env = process.env) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN } = env;
  if (!GITHUB_API_URL || !GITHUB_REPOSITORY || !GH_TOKEN) return null;
  const root =
    GITHUB_API_URL.replace(/\/$/, "") + "/repos/" + GITHUB_REPOSITORY;
  return async (path, params) => {
    const endpoint = new URL(root + path);
    endpoint.search = new URLSearchParams(params);
    const response = await fetch(endpoint, {
      headers: { Authorization: "Bearer " + GH_TOKEN },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error("GitHub API returned " + response.status);
    return response.json();
  };
}

export const fullPrWorkflows = [
  "pr-check.yml",
  "k1-windows-reader.yml",
  "installer-preview.yml",
];

export async function confirmedPr(repo, branch, after, query) {
  if (!repo || !branch || !sha.test(after ?? "") || !query) return null;
  const owner = repo.split("/")[0];
  const sameRepo = (candidate) =>
    candidate?.full_name?.toLowerCase() === repo.toLowerCase();
  try {
    const pulls = await query("/pulls", {
      state: "open",
      head: owner + ":" + branch,
      per_page: "100",
    });
    const candidates = pulls.filter(
      (pr) =>
        pr.state === "open" &&
        pr.head?.ref === branch &&
        pr.head.sha === after &&
        sameRepo(pr.head.repo) &&
        ["dev", "main"].includes(pr.base?.ref) &&
        sameRepo(pr.base.repo),
    );
    if (!candidates.length) return null;
    const { workflow_runs: runs } = await query("/actions/runs", {
      event: "pull_request",
      head_sha: after,
      per_page: "100",
    });
    for (const { number } of candidates) {
      // An open PR alone is not enough: a merge conflict or disabled workflow
      // can prevent the PR checks from starting.
      const paths = new Set(
        runs
          .filter(
            (run) =>
              run.event === "pull_request" &&
              run.head_sha === after &&
              !["cancelled", "skipped", "stale"].includes(run.conclusion) &&
              run.pull_requests?.some((pr) => pr.number === number),
          )
          .map((run) => run.path?.split("@")[0]),
      );
      if (
        fullPrWorkflows.every((path) => paths.has(".github/workflows/" + path))
      )
        return number;
    }
  } catch {
    // When coverage cannot be confirmed, keep the selective push checks.
  }
  return null;
}

// A push can reach Actions before the PR (or its last workflow) is visible.
// Check the exact head again each time, including on the very first push.
export async function waitForPrChecks(
  repo,
  branch,
  after,
  query,
  wait = sleep,
) {
  if (!query || !branch || !repo || !sha.test(after ?? "")) return null;
  if (branch === "main" || branch === "dev") return null;
  for (const delay of [0, 5000, 10000, 15000]) {
    if (delay) await wait(delay);
    const number = await confirmedPr(repo, branch, after, query);
    if (number) return number;
  }
  return null;
}

export function ranScopePlanner(jobs) {
  return (
    Array.isArray(jobs) &&
    jobs.some(
      (job) =>
        job.name === "Select affected components" &&
        job.steps?.some(
          (step) =>
            step.name === "Plan checks from the Git diff" &&
            step.conclusion === "success",
        ),
    )
  );
}

async function successfulPushes(query, branch) {
  if (!query || !branch) return null;
  try {
    const { workflow_runs: runs } = await query(
      "/actions/workflows/push-check.yml/runs",
      {
        branch,
        event: "push",
        status: "success",
        per_page: "12",
      },
    );
    // The successful status of a duplicate-only run is not proof of coverage.
    const verified = await Promise.all(
      runs
        .filter(
          (run) =>
            run.conclusion === "success" &&
            run.event === "push" &&
            Number.isSafeInteger(run.id),
        )
        .map(async (run) => {
          const { jobs } = await query("/actions/runs/" + run.id + "/jobs", {
            filter: "latest",
            per_page: "100",
          });
          return ranScopePlanner(jobs) ? run.head_sha : null;
        }),
    );
    return verified.filter(Boolean);
  } catch {
    return null;
  }
}

export function pushPaths(before, after, run = git) {
  if (!sha.test(before ?? "") || !sha.test(after ?? "")) return null;
  try {
    const base = /^0+$/.test(before)
      ? run(["merge-base", "refs/remotes/origin/dev", after]).trim()
      : before;
    if (!sha.test(base)) return null;
    // A cross-component rename must cover both the deleted source and new destination.
    return run(["diff", "--no-renames", "--name-only", "-z", base, after, "--"])
      .split("\0")
      .filter(Boolean);
  } catch {
    return null;
  }
}

function git(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function dispatch(scopes) {
  const includes = (...groups) =>
    scopes.includes(all) || groups.some((group) => scopes.includes(group));
  return {
    scopes: JSON.stringify(scopes),
    code: scopes.length > 0,
    browser: includes(...browserSections),
    rust: includes(...rustSections),
    reader: includes("k1", "installer"),
    installer: includes("installer"),
  };
}

export function scopedFiles(names, kind, scopes) {
  const suffix = kind === "unit" ? ".test.mjs" : ".browser.mjs";
  return names
    .filter((name) => {
      const sections = testScopes(name);
      return (
        name.endsWith(suffix) &&
        (scopes.includes(all) ||
          sections.some(
            (section) =>
              section === all ||
              scopes.includes(section) ||
              (section === "ui" && scopes.includes("nativeUi")),
          ))
      );
    })
    .sort();
}

function run(binary, args) {
  console.log([binary, ...args].join(" "));
  const result = spawnSync(binary, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// Docker tests are explicitly #[ignore]. Use ordinary cargo test so the
// offline launcher, camera and IPC tests run without any simulator image.
export function rustSuites(scopes) {
  if (scopes.includes(all)) return [[]];
  const suites = [];
  if (scopes.includes("k1")) {
    suites.push(
      ["--lib", "k1::"],
      ["--lib", "k1_velocity::"],
      ["--bin", "pacmahs", "k1_motion::"],
      ["--bin", "pacmahs", "k1_"],
      ["--test", "k1_contract"],
    );
  } else if (scopes.includes("sim")) {
    suites.push(["--lib", "k1::"], ["--bin", "pacmahs", "k1_sim::"]);
  }
  if (scopes.includes("dualsense"))
    suites.push(["--bin", "pacmahs", "dualsense"]);
  if (scopes.includes("nativeUi")) suites.push(["--bin", "pacmahs", "layout_"]);
  if (scopes.includes("release"))
    suites.push(["--bin", "pacmahs", "app_update"]);
  return suites;
}

function runTests(kind, scopes) {
  if (kind === "rust") {
    for (const args of rustSuites(scopes))
      run("cargo", [
        "test",
        "--locked",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        ...args,
      ]);
    return;
  }
  if (!["unit", "browser"].includes(kind))
    throw new Error("Unknown CI suite: " + kind);
  const files = scopedFiles(readdirSync("tests"), kind, scopes).map(
    (name) => "tests/" + name,
  );
  if (!files.length) {
    console.log("No " + kind + " tests match the selected components.");
    return;
  }
  run(process.execPath, [
    ...(kind === "unit" ? ["--experimental-strip-types"] : []),
    "--test",
    // Each browser file starts its own Vite server and rendering processes.
    ...(kind === "browser" ? ["--test-concurrency=2"] : []),
    ...files,
  ]);
}

if (import.meta.main) {
  if (process.argv[2] === "detect-pr") {
    const pr = await waitForPrChecks(
      process.env.GITHUB_REPOSITORY,
      process.env.GITHUB_REF_NAME,
      process.env.PUSH_AFTER,
      githubQuery(),
    );
    const message = pr
      ? "All PR checks are already registered for #" +
        pr +
        " at this commit. No duplicate push jobs."
      : "Could not confirm all PR checks at this commit. Run the normal push plan.";
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        "covered=" + Boolean(pr) + "\n",
      );
  } else if (process.argv[2] === "plan") {
    const after = process.env.PUSH_AFTER;
    const verifiedBase = selectVerifiedBase(
      after,
      await successfulPushes(githubQuery(), process.env.GITHUB_REF_NAME),
    );
    const paths = verifiedBase ? pushPaths(verifiedBase, after) : null;
    const plan = dispatch(paths === null ? [all] : changedScopes(paths));
    const reason =
      paths === null ? " (could not establish an exact comparison)" : "";
    const summary =
      "### Push test scope\n\n" +
      (JSON.parse(plan.scopes).join(", ") || "No code changes") +
      reason +
      "\n";
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        Object.entries(plan)
          .map(([key, value]) => key + "=" + value + "\n")
          .join(""),
      );
  } else {
    const scopes = JSON.parse(process.env.PACMAHS_CI_SCOPES || "[]");
    if (
      !Array.isArray(scopes) ||
      scopes.some((scope) => ![all, ...sections].includes(scope))
    )
      throw new Error("Invalid CI scope");
    runTests(process.argv[2], scopes);
  }
}
