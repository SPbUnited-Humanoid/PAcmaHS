---
name: writing-plans
description: Use before implementing a substantial multi-step PAcmaHS request. Small local fixes do not need a separate plan.
---

# Writing plans

Plan decisions a contributor cannot infer from the code. Keep one-off plans in a unique temporary directory outside the repository unless the user requests another location. Use one plan for a cohesive result, not a plan or branch per control.

- **Goal.** Describe one user-visible outcome, the acceptance criteria and explicit exclusions. Reference the relevant requirement or excerpt rather than copying the whole conversation.
- **Scope.** Identify the base commit, assigned worktree, branch, owned files, shared interfaces, platform constraints and integration owner. Coordinate overlapping edits before starting. Only one agent owns a native app session.
- **Steps.** For each independently testable change list paths, affected interfaces, a failing example, the minimal implementation and an exact check with the expected outcome. Use [the project commands](../../../AGENTS.md#тесты). Cover each requirement and plausible failure once. Do not prewrite full implementations or repeat common setup in every step.
- **Handoff.** Send the assigned slice, shared contracts, required skills and tests. State whether the worker should return a patch or commit. One owner integrates; do not assume authority to push, merge or publish. Respect the project's visual review gate.

Check that names and types agree across tasks, resolve any missing test or dependency, then follow the execution method already agreed with the user. Use [verification-before-completion](../verification-before-completion/SKILL.md) before committing or reporting completion.
