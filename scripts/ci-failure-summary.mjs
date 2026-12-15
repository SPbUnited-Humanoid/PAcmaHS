import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const unsuccessful = new Set([
  "failure",
  "timed_out",
  "action_required",
  "cancelled",
]);
const clean = (line) =>
  String(line)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim();

export function diagnostics(log, step) {
  const started = Date.parse(step?.started_at);
  const completed = Date.parse(step?.completed_at);
  const items = [];
  for (const raw of log.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const timestamp = raw.match(/^(\d{4}-\d\d-\d\dT\S+)\s+(.*)$/);
    if (timestamp) {
      const ms = Date.parse(timestamp[1]);
      if (
        (Number.isFinite(started) && ms < started) ||
        (Number.isFinite(completed) && ms >= completed + 1000)
      )
        continue;
    }
    const original = clean(timestamp?.[2] ?? raw);
    const line = original.replace(/^##\[error\]\s*/, "");
    if (
      !line ||
      /\*\*\*|authorization:|bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]/i.test(
        line,
      )
    )
      continue;
    if (/^Process completed with exit code/i.test(line)) {
      items.push({ line, priority: 2 });
    } else if (
      /^✖\s+(?!failing tests:)/.test(line) ||
      /^(?:AssertionError\b|(?:Uncaught )?(?:Error|TypeError|SyntaxError|ReferenceError):|error(?:\[\w+\]| [A-Z]+\d+)?\s*:|fatal(?: error)?\s*:|npm (?:ERR!|error)\b|FAIL(?:ED)?\s|FAILED:|Exception:|CMake Error\b|ParserError:|Throw\s*:)/i.test(
        line,
      ) ||
      /^##\[error\]/.test(original)
    ) {
      items.push({ line, priority: 1 });
    } else if (
      /^(?:at\s+assertGeometry\b|assert\(|-->\s+[^ ]+:\d+|Expected:|Received:|(?:locator|page)\.\w+: Timeout|-\s+waiting for locator\()/.test(
        line,
      )
    ) {
      items.push({ line, priority: 2 });
    }
  }
  return [...new Map(items.map((entry) => [entry.line, entry])).values()]
    .sort((a, b) => a.priority - b.priority)
    .slice(0, 12)
    .map(({ line }) => line.slice(0, 440));
}

function inline(value) {
  return clean(value)
    .replace(/[&<>\[\]()*_\x60\\]/g, (c) => "&#" + c.charCodeAt(0) + ";")
    .slice(0, 220);
}

// Annotations can contain untrusted build output. Only render known reasons,
// never arbitrary text or the user/branch named in a cancellation notice.
function interruption(job, annotations) {
  const messages = annotations.map((entry) => entry.message ?? "").join("\n");
  if (/higher priority waiting request|superseded by/i.test(messages))
    return "A newer run superseded this one.";
  if (/run was cancel+ed by @/i.test(messages))
    return "The run was cancelled manually.";
  if (/job was not acquired by Runner/i.test(messages))
    return /capacity constraints/i.test(messages)
      ? "GitHub reported limited runner capacity. No steps ran."
      : "GitHub could not assign a runner. No steps ran.";
  const limit = messages.match(
    /exceeded the maximum execution time of ([0-9hms]+)/i,
  );
  if (limit) return "The job exceeded its time limit of " + limit[1] + ".";
  if (job.conclusion === "timed_out") return "The job exceeded its time limit.";
  if (job.conclusion === "cancelled" && !job.steps?.length)
    return job.runner_id === 0
      ? "Cancelled before a runner was assigned. No steps ran."
      : "GitHub reported a cancellation without step details.";
  return null;
}

export async function makeSummary(
  jobs,
  logs,
  runUrl,
  annotations = async () => [],
) {
  const lines = ["## CI failure summary", ""];
  const bad = jobs.filter((job) => unsuccessful.has(job.conclusion));
  if (!bad.length) {
    return lines
      .concat(
        "A required job failed, but the job API did not return a failed job for this run attempt.",
        "",
        "[Open workflow run](" + runUrl + ")",
        "",
      )
      .join("\n");
  }
  for (const job of bad) {
    const id = Number(job.id);
    lines.push(
      "### " + inline(job.name) + " · " + inline(job.conclusion),
      "",
      ...(Number.isSafeInteger(id) && id > 0
        ? ["[Open job](" + runUrl + "/job/" + id + ")", ""]
        : []),
    );
    const steps = (job.steps ?? []).filter((step) =>
      unsuccessful.has(step.conclusion),
    );
    const checkId = Number(
      job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1] ?? id,
    );
    let notes = [];
    if (Number.isSafeInteger(checkId) && checkId > 0) {
      try {
        const result = await annotations(checkId);
        if (Array.isArray(result)) notes = result;
      } catch {
        // Check metadata may be unavailable even when job logs exist.
      }
    }
    const reason = interruption(job, notes);
    if (reason) {
      lines.push(reason, "");
      for (const step of steps)
        lines.push("**Interrupted step** " + inline(step.name), "");
      continue;
    }
    let log,
      unavailable = false;
    try {
      log = await logs(id);
    } catch {
      unavailable = true;
    }
    for (const step of steps.length ? steps : [undefined]) {
      lines.push(
        step ? "**Step** " + inline(step.name) : "No failed step was recorded.",
        "",
      );
      const detail = log ? diagnostics(log, step) : [];
      if (detail.length) {
        lines.push(...detail.map((line) => "    " + line), "");
      } else {
        lines.push(
          unavailable
            ? "GitHub did not provide the job log. The failed step above is the most specific available detail."
            : "No specific diagnostic was found in the step log. The failed step above identifies where to look.",
          "",
        );
      }
    }
  }
  return lines.join("\n");
}

function api(path, args = []) {
  return execFileSync("gh", ["api", ...args, path], {
    encoding: "utf8",
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 12_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

async function main(env) {
  const {
    GITHUB_SERVER_URL: server,
    GITHUB_REPOSITORY: repo,
    GITHUB_RUN_ID: id,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_STEP_SUMMARY: file,
  } = env;
  if (
    !/^https:\/\/[a-z0-9.-]+$/i.test(server ?? "") ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") ||
    !/^\d+$/.test(id ?? "") ||
    !/^\d+$/.test(attempt ?? "") ||
    !file
  ) {
    throw new Error("Missing GitHub run or summary metadata.");
  }
  const runUrl = server + "/" + repo + "/actions/runs/" + id;
  let summary;
  try {
    const pages = JSON.parse(
      api(
        "repos/" +
          repo +
          "/actions/runs/" +
          id +
          "/attempts/" +
          attempt +
          "/jobs?per_page=100",
        ["--paginate", "--slurp"],
      ),
    );
    const jobs = pages.flatMap((page) => page.jobs);
    summary = await makeSummary(
      jobs,
      async (jobId) => {
        // The workflow runner may briefly return 404 just after the job ends.
        for (let i = 0; i < 3; i++) {
          try {
            return api("repos/" + repo + "/actions/jobs/" + jobId + "/logs");
          } catch {
            if (i < 2) await new Promise((resolve) => setTimeout(resolve, 750));
          }
        }
        throw new Error("Job log unavailable.");
      },
      runUrl,
      (checkId) =>
        JSON.parse(
          api(
            "repos/" +
              repo +
              "/check-runs/" +
              checkId +
              "/annotations?per_page=100",
          ),
        ),
    );
  } catch {
    summary =
      "## CI failure summary\n\nGitHub did not provide the failed-job metadata. [Open workflow run](" +
      runUrl +
      ").\n";
  }
  appendFileSync(file, summary + "\n");
  process.stdout.write(
    "Wrote the English failure summary to the workflow run.\n",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.env);
