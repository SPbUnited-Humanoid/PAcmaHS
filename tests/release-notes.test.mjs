import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseNotes } from "../scripts/release-notes.mjs";

test("release takes only the exact version, including its limitations", () => {
  const changelog = [
    "# Changelog",
    "## Unreleased",
    "- Future work",
    "## 0.1.0",
    "",
    "**Platform limits**",
    "",
    "- First preview",
    "",
    "### Controls",
    "",
    "- Local only",
    "",
    "## 0.0.1",
    "- Older release",
  ].join("\r\n");
  assert.equal(
    releaseNotes(changelog, "0.1.0"),
    "**Platform limits**\n\n- First preview\n\n### Controls\n\n- Local only\n",
  );
});

test("release rejects missing, empty, ambiguous and prefix-only entries", () => {
  for (const changelog of [
    "## 0.1.0\nDescription only\n## 0.0.1\n- Older",
    "## 0.1.00\n- Different",
    "## 0.1.0\n- A\n## 0.1.0\n- B",
    "",
  ]) {
    assert.throws(() => releaseNotes(changelog, "0.1.0"), /CHANGELOG\.md/);
  }
});
