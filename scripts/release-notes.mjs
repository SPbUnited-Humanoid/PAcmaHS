import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function releaseNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const title = "## " + version;
  const start = lines.indexOf(title);
  if (start < 0 || lines.lastIndexOf(title) !== start)
    throw new Error("CHANGELOG.md must contain exactly one section " + title);
  const next = lines.findIndex((line, i) => i > start && /^##\s/.test(line));
  const body = lines
    .slice(start + 1, next < 0 ? undefined : next)
    .join("\n")
    .trim();
  if (!/^\s*-\s+\S/m.test(body))
    throw new Error("CHANGELOG.md: add a change bullet under " + title);
  return body + "\n";
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.stdout.write(
    releaseNotes(readFileSync("CHANGELOG.md", "utf8"), process.argv[2]),
  );
}
