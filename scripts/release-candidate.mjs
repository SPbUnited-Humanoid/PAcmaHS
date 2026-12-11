import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { releaseNotes } from "./release-notes.mjs";

export function releaseCandidate(event, repository, read, preview = false) {
  const pr = event.pull_request;
  if (
    !repository ||
    pr?.base?.ref !== "main" ||
    pr.head?.ref !== "dev" ||
    pr.head?.repo?.full_name !== repository ||
    (preview
      ? ![
          "opened",
          "synchronize",
          "reopened",
          "edited",
          "ready_for_review",
        ].includes(event.action) || pr.merged === true
      : event.action !== "closed" ||
        pr.merged !== true ||
        !/^[0-9a-f]{40}$/.test(pr.merge_commit_sha ?? ""))
  )
    throw new Error("Only a merged same-repository dev → main PR can release");

  const match =
    /^Release ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))( \(prerelease\))?$/.exec(
      pr.title,
    );
  if (!match)
    throw new Error("Use Release X.Y.Z or Release X.Y.Z (prerelease)");

  const version = match[1];
  for (const file of [
    "package.json",
    "package-lock.json",
    "src-tauri/tauri.conf.json",
  ]) {
    const data = JSON.parse(read(file));
    if (
      data.version !== version ||
      (file === "package-lock.json" && data.packages?.[""]?.version !== version)
    )
      throw new Error(file + ": version must match " + version);
  }

  for (const file of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]) {
    const entry = read(file)
      .split(/^\[.+\]\s*$/m)
      .find((section) => /^name\s*=\s*"pacmahs"\s*$/m.test(section));
    if (entry?.match(/^version\s*=\s*"([^"]+)"\s*$/m)?.[1] !== version)
      throw new Error(file + ": version must match " + version);
  }
  releaseNotes(read("CHANGELOG.md"), version);
  return { version, prerelease: Boolean(match[2]) };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const read = (file) => readFileSync(file, "utf8");
  const { version, prerelease } = releaseCandidate(
    JSON.parse(read(process.env.GITHUB_EVENT_PATH)),
    process.env.GITHUB_REPOSITORY,
    read,
    process.argv[2] === "--preview",
  );
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `version=${version}\nprerelease=${prerelease}\n`,
  );
}
