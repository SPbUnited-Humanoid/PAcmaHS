---
name: verification-before-completion
description: Use before committing PAcmaHS changes or claiming completion. Match evidence to the exact code, environment and scope.
---

# Verification before completion

1. Map each requirement to an observable result. Use [the test matrix](../../../AGENTS.md#тесты) and the affected entry point. A typecheck is not a test, a browser is not Tauri, and a fixture is not a physical K1.
2. Run the relevant commands to completion. Inspect exit status, failures, skips and counts. For a regression, reproduce the original symptom and confirm the same case after the fix. Never revert someone else's work to demonstrate a failure.
3. Check the actual diff, including staged changes and new files. Before committing, inspect `git diff --cached --stat` and `git diff --cached --check`. Make sure the tested files match the change to be delivered.
4. Reuse evidence only for the same tested snapshot (base SHA plus identified diff), dependencies, configuration and environment. A status update, handoff or commit of the same content does not require rerunning the suite. Rerun affected checks after edits, integration, rebases, changed environment or uncertain provenance.
5. The integrator independently reviews each diff and checks the combined result. An agent's “done” is not proof. Verify the actual CI run for the PR head, not an earlier green run.

## Handoff

Report the scope, worktree/branch, commit or base SHA and patch, changed paths, OS/engine, commands, exit codes, pass/fail/skip counts and anything unverified. For failures include the smallest relevant error excerpt and reproduction, not full logs. Distinguish pending, blocked and failed. Do not claim broader coverage than you ran.
