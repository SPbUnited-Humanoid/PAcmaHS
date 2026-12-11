import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { releaseNotes } from "./release-notes.mjs";

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const numbers = (version) => version.split(".").map(Number);

export function mergedPull(pulls, repository, sha) {
  return pulls.find(
    (pr) =>
      pr.merged_at &&
      pr.merge_commit_sha === sha &&
      pr.base?.ref === "main" &&
      pr.base?.repo?.full_name === repository,
  );
}

// Every numeric tag reserves its number, but only a published stable ancestor
// can be the baseline. A patch after a minor prerelease may still span a minor.
function changelogBase(versions, releases, next) {
  const published = new Set(
    releases
      .filter(
        ({ draft, prerelease, published_at }) =>
          draft === false && prerelease === false && published_at,
      )
      .map(({ tag_name }) => tag_name),
  );
  const stable = versions.filter((v) => published.has("v" + v.join(".")));
  const last = stable.at(-1);
  if (!last) return;
  if (next[0] !== last[0]) return stable.find((v) => v[0] === last[0]);
  if (next[1] !== last[1])
    return stable.find((v) => v[0] === last[0] && v[1] === last[1]);
  return last;
}

const isReleaseTag = (tag) =>
  tag.startsWith("v") && versionPattern.test(tag.slice(1));

// Re-run at publication as well: a failed-job retry can skip preparation.
export function checkCommitTags(expected, currentTags) {
  for (const tag of currentTags) {
    if (isReleaseTag(tag) && tag !== expected)
      throw new Error(
        `This commit already has release tag ${tag}. Refusing to publish ${expected}; check the merged PR's version and labels.`,
      );
  }
}

export function releaseCandidate(
  pr,
  tags,
  changelog,
  repository,
  releases,
  currentTags = [],
) {
  const versions = tags
    .filter(isReleaseTag)
    .map((tag) => numbers(tag.slice(1)))
    .sort(compare);
  const old = versions.at(-1) ?? [0, 0, 0];
  const title = pr.title.trim();
  const labels = new Set(
    (pr.labels ?? []).map(({ name }) => name.toLowerCase()),
  );
  const breaking = /^(major|breaking)\b|^[\w-]+(?:\([^)]*\))?!\s*:/i;
  const feature = /^(minor|feat)(?:\([^)]*\))?(?=[:\s]|$)/i;
  const explicit = /^Release (\d+\.\d+\.\d+)(?: \(prerelease\))?$/i.exec(title);
  const candidates = [
    [old[0] + 1, 0, 0],
    [old[0], old[1] + 1, 0],
    [old[0], old[1], old[2] + 1],
  ];
  let change =
    labels.has("major") || labels.has("breaking") || breaking.test(title)
      ? 0
      : labels.has("minor") || labels.has("feat") || feature.test(title)
        ? 1
        : 2;
  if (explicit) {
    change = candidates.findIndex((v) => v.join(".") === explicit[1]);
    if (change < 0)
      throw new Error(
        "Requested version must be the next major, minor or patch",
      );
  }
  const version = candidates[change].join(".");
  checkCommitTags("v" + version, currentTags);
  const prerelease = labels.has("prerelease") || /\(prerelease\)$/i.test(title);
  let notes;
  if (changelog.split(/\r?\n/).includes("## " + version)) {
    notes = releaseNotes(changelog, version);
  } else {
    const heading =
      /(?:^|\n)## (?:Changelog|Изменения)\s*\r?\n([\s\S]*?)(?=\r?\n##\s|$)/i;
    const body =
      typeof pr.body === "string" ? pr.body.match(heading)?.[1]?.trim() : "";
    const base = changelogBase(versions, releases, candidates[change]);
    notes = (body || "- " + title + " (#" + pr.number + ")") + "\n";
    if (base) {
      const tag = "v" + base.join(".");
      notes +=
        "\n[Changes since " +
        tag +
        " / Изменения с " +
        tag +
        "](https://github.com/" +
        repository +
        "/compare/" +
        tag +
        "...v" +
        version +
        ")\n";
    }
  }
  if (Buffer.byteLength(notes) > 40000)
    throw new Error("Release notes are too long");
  return { version, prerelease, notes };
}

export function versionedFiles(version, read) {
  if (!versionPattern.test(version)) throw new Error("Invalid release version");
  return Object.fromEntries(
    [
      "package.json",
      "package-lock.json",
      "src-tauri/tauri.conf.json",
      "src-tauri/Cargo.toml",
      "src-tauri/Cargo.lock",
    ].map((file) => {
      const source = read(file);
      if (file.endsWith(".json")) {
        const data = JSON.parse(source);
        data.version = version;
        if (file === "package-lock.json") data.packages[""].version = version;
        return [file, JSON.stringify(data, null, 2) + "\n"];
      }
      const pattern = /(^name = "pacmahs"\r?\nversion = ")[^"]+(")/gm;
      if ([...source.matchAll(pattern)].length !== 1)
        throw new Error(file + ": expected one pacmahs package version");
      return [
        file,
        source.replace(pattern, (_, left, right) => left + version + right),
      ];
    }),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const read = (file) => readFileSync(file, "utf8");
  if (process.argv[2] === "--apply") {
    const files = versionedFiles(process.env.RELEASE_VERSION, read);
    for (const [file, contents] of Object.entries(files))
      writeFileSync(file, contents);
  } else {
    const {
      GITHUB_REPOSITORY: repo,
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: out,
    } = process.env;
    const pr = mergedPull(JSON.parse(read(process.argv[2])).flat(), repo, sha);
    if (!pr) {
      console.log("Not a merged pull request into main; skipping the release.");
      appendFileSync(out, "eligible=false\n");
    } else {
      const tagList = (...args) =>
        execFileSync("git", ["tag", ...args], { encoding: "utf8" })
          .trim()
          .split(/\r?\n/);
      const current = new Set(tagList("--points-at", sha));
      const tags = tagList("--merged", sha).filter((tag) => !current.has(tag));
      const { version, prerelease, notes } = releaseCandidate(
        pr,
        tags,
        read("CHANGELOG.md"),
        repo,
        JSON.parse(read(process.argv[3])).flat(),
        current,
      );
      if (
        tagList("--list", "v" + version).includes("v" + version) &&
        !current.has("v" + version)
      )
        throw new Error(
          "Tag v" + version + " already points to a different commit.",
        );
      appendFileSync(
        out,
        `eligible=true\nversion=${version}\nprerelease=${prerelease}\nnotes=${Buffer.from(notes).toString("base64")}\n`,
      );
    }
  }
}
