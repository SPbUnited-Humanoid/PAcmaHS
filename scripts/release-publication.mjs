import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { checkCommitTags } from "./release-candidate.mjs";

// The write-scoped releases API includes interrupted drafts, unlike a public tag lookup.
export function publicationState({
  tag,
  sha,
  tags,
  prerelease,
  releases,
  files,
}) {
  const ref = tags.find(({ name }) => name === tag)?.commit.sha;
  checkCommitTags(
    tag,
    tags.filter(({ commit }) => commit.sha === sha).map(({ name }) => name),
  );
  const matches = releases.filter((item) => item.tag_name === tag);
  if (matches.length > 1)
    throw new Error(
      `Found multiple releases for ${tag}; inspect them manually.`,
    );
  const [release] = matches;
  if (release?.draft)
    throw new Error(
      `An unfinished draft exists for ${tag}. Inspect its attachments in GitHub Releases before retrying. Nothing was overwritten.`,
    );
  if ((ref || release) && ref !== sha)
    throw new Error(
      `Tag ${tag} is missing or not at the verified commit ${sha}.`,
    );
  if (!release) return ref ? "create-release" : "create-tag";
  if (release.draft !== false || !release.published_at)
    throw new Error(`Release ${tag} is not published.`);
  if (release.prerelease !== prerelease)
    throw new Error(`Release ${tag} has a different prerelease status.`);

  const assets = release.assets;
  if (!files.length || assets.length !== files.length)
    throw new Error(
      `Release ${tag} has missing or extra assets. Inspect the release before retrying.`,
    );
  for (const file of files) {
    const name = basename(file);
    const asset = assets.find((entry) => entry.name === name);
    const contents = readFileSync(file);
    const digest =
      "sha256:" + createHash("sha256").update(contents).digest("hex");
    if (
      asset?.state !== "uploaded" ||
      asset.size !== contents.length ||
      asset.digest !== digest
    )
      throw new Error(
        `Release ${tag}: ${name} is missing, incomplete or has a different SHA-256. Nothing was overwritten.`,
      );
  }
  return "published";
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , tags, metadata, ...files] = process.argv;
  const { VERSION, RELEASE_SHA, PRERELEASE } = process.env;
  console.log(
    publicationState({
      tag: "v" + VERSION,
      sha: RELEASE_SHA,
      tags: JSON.parse(readFileSync(tags, "utf8")).flat(),
      prerelease: PRERELEASE === "true",
      releases: JSON.parse(readFileSync(metadata, "utf8")).flat(),
      files,
    }),
  );
}
