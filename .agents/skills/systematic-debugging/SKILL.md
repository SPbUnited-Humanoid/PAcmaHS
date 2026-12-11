---
name: systematic-debugging
description: Use for a recurring failure, an unclear cause or a fault spanning PAcmaHS components. Establish the cause before proposing a fix.
---

# Systematic debugging

1. **Reproduce.** Capture the failing scenario, expected and actual outcome, relevant version, OS, engine and the first meaningful error. Check the affected diff and recent changes. If intermittent, record frequency and isolate the environment before changing code.
2. **Locate the cause.** Compare with a working case. Trace the failing value back at the relevant component boundaries (e.g. IPC → parser → panel). Inspect focused code and stack frames first; expand only when evidence calls for it. Prefer sanitized fixtures. Never print secrets, private payloads, keychain entries or entire environments.
3. **Test one hypothesis.** State what observation would disprove it. Vary one input at a time; add minimal temporary diagnostics only when the evidence is missing. Remove them after diagnosis. If the hypothesis fails, return to the evidence rather than stacking speculative changes. After three failed attempts, stop and reassess the design with the coordinator.
4. **Fix and verify.** Make the smallest reproducible failing test, correct the root cause and repeat the same test. Follow [verification-before-completion](../verification-before-completion/SKILL.md). If hardware or a runner is missing, report exactly what remains unproven.

Consult only the matching technique: [trace an upstream value](root-cause-tracing.md), [wait for a condition instead of sleeping](condition-based-waiting.md), [validate multiple boundaries](defense-in-depth.md).
