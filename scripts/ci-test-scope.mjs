// CI-only selection. Local npm/Make commands deliberately keep their full suites.
import { appendFileSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";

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
const browserSections = ["ui", "k1", "dualsense", "release", "nativeUi"];
const rustSections = ["k1", "dualsense", "release", "nativeUi"];
const localSimulatorRust = [
  "k1_sim::",
  "k1::simulator_contract::",
  "k1::sim_camera::",
  "k1::studio::tests::new_simulator_player_",
  "k1::studio::tests::only_a_marked_loopback_peer_can_supply_simulator_data",
];

export const ciRustArgs = (...filters) => [
  ...filters,
  "--",
  ...localSimulatorRust.flatMap((name) => ["--skip", name]),
];

export function testScope(name) {
  if (/^(k1-sim|sim[-3]|world\.)/.test(name)) return "sim";
  if (/^(dualsense|k1-joystick)/.test(name)) return "dualsense";
  if (/^k1-(bootstrap|profile|live-preview)/.test(name)) return "k1";
  if (/^(app-update|release-|update-release)/.test(name)) return "release";
  if (/^(installer-|webview-doctor)/.test(name)) return "installer";
  if (
    /^k1-(battery-history|behavior-map|chart|dock-auto-scroll|layout|motors|native-layout-menu|workspace)/.test(
      name,
    )
  )
    return "ui";
  if (/^ci-[^/]+\.test\.mjs$/.test(name)) return "ci";
  return all; // New or cross-cutting test files are never silently dropped.
}

export function changedScopes(paths) {
  const relevant = new Set();
  for (const path of paths) {
    if (/\.md$/i.test(path)) continue;
    let scopes;
    if (/^tests\/[^/]+\.(test|browser)\.mjs$/.test(path))
      scopes = [testScope(path.slice("tests/".length))];
    else if (/^tests\/browser-fixture\.mjs$/.test(path)) scopes = [all];
    else if (
      /^(sim\/|src\/(sim[-/]|ui\/sim-)|src-tauri\/src\/(k1_sim[./]|k1\/simulator_contract\.rs)|tests\/k1-simulator\.panels\.mjs$)/.test(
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
      /^src-tauri\/src\/k1_(?:bootstrap|credentials|start_bridges)/.test(path)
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
      /^(scripts\/(?:installers\/|desktop\.sh|ci-smoke-package)|src-tauri\/(?:icons\/|tauri\.bundle\.conf\.json)|src\/.*-LICENSE\.txt$)/.test(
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

async function successfulPushes(env = process.env) {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_REF_NAME, GH_TOKEN } = env;
  if (!GITHUB_API_URL || !GITHUB_REPOSITORY || !GITHUB_REF_NAME || !GH_TOKEN)
    return null;
  try {
    const endpoint = new URL(
      GITHUB_API_URL.replace(/\/$/, "") +
        "/repos/" +
        GITHUB_REPOSITORY +
        "/actions/workflows/push-check.yml/runs",
    );
    endpoint.search = new URLSearchParams({
      branch: GITHUB_REF_NAME,
      event: "push",
      status: "success",
      per_page: "50",
    });
    const response = await fetch(endpoint, {
      headers: { Authorization: "Bearer " + GH_TOKEN },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const result = await response.json();
    if (!Array.isArray(result.workflow_runs)) return null;
    return result.workflow_runs
      .filter((run) => run.conclusion === "success" && run.event === "push")
      .map((run) => run.head_sha);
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
    code: scopes.some((scope) => scope !== "sim"),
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
      const section = testScope(name);
      return (
        name.endsWith(suffix) &&
        section !== "sim" &&
        (scopes.includes(all) ||
          section === all ||
          scopes.includes(section) ||
          (section === "ui" && scopes.includes("nativeUi")))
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

function runTests(kind, scopes) {
  if (kind === "rust") {
    const cargo = (...args) =>
      run("cargo", [
        "test",
        "--locked",
        "--manifest-path",
        "src-tauri/Cargo.toml",
        ...ciRustArgs(...args),
      ]);
    if (scopes.includes(all)) return cargo();
    if (scopes.includes("k1")) {
      cargo("--lib", "k1::");
      cargo("--bin", "pacmahs", "k1_");
      cargo("--test", "k1_contract");
    }
    if (scopes.includes("dualsense")) cargo("--bin", "pacmahs", "dualsense");
    if (scopes.includes("nativeUi")) cargo("--bin", "pacmahs", "layout_");
    if (scopes.includes("release")) cargo("--bin", "pacmahs", "app_update");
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
    ...files,
  ]);
}

if (import.meta.main) {
  if (process.argv[2] === "plan") {
    const after = process.env.PUSH_AFTER;
    const verifiedBase = selectVerifiedBase(after, await successfulPushes());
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
