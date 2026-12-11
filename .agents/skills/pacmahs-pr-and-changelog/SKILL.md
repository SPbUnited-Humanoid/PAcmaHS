---
name: pacmahs-pr-and-changelog
description: Write or review bilingual pull request descriptions, changelog entries, and published release notes for PAcmaHS.
---

# PAcmaHS pull requests and changelogs

Write the English version first, then an equivalent Russian version. Copy identifiers, versions, links, test results, and caveats exactly between the two. Translate the prose, not commands or names from the code. State any platform limitations prominently at the top of each language block, including where a feature does not work and why. Distinguish an untested system from a confirmed failure.

## Pull requests

Use the [repository template](../../../.github/pull_request_template.md). Start with what changes for the user and why, then list actual verification. Prefer concrete statements such as “WebKit: 43 passed” and “Physical K1: not tested” over “tested on all platforms.” For a visible change, add a single useful before/after pair or a short clip after approval to share it. Reference the same evidence in Russian rather than uploading it twice. Omit empty sections and hidden drafting prompts from hand-authored PRs.

## Changelogs and releases

Keep a single `## X.Y.Z` heading per release. Inside it, use `### English` then `### Русский`. Write user-facing changes as short bullets rather than listing commits. When a comparison is available, both blocks must point to the same baseline tag; choose it using the [release rules](../../../docs/development.md#changelog). Preserve the historical text of already-released versions unless asked to update it.

For a release PR without a matching version section in `CHANGELOG.md`, add a separate `## Changelog` section with `### English` and `### Русский` inside it. The release workflow extracts that section as a fallback; the PR summary alone is not release notes. Do not copy test commands or screenshot-heavy reviewer notes into the changelog.
