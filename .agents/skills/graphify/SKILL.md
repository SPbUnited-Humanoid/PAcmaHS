---
name: graphify
description: Navigate PAcmaHS source relationships, trace cross-module flows, or rebuild its local code graph.
---

# Graphify for PAcmaHS

Use the local AST graph as an index, not as evidence of runtime behavior. Start at the current repository root. Consult an existing graph for architectural questions rather than reading the whole report or dumping the JSON:

- `graphify def NAME` and `graphify callers NAME` for a symbol and its callers.
- `graphify chain FROM TO` for a directed call chain; use `graphify path A B` for general relationships.
- `graphify query "telemetry to dashboard"` for a narrow cross-module question.
- `graphify-out/graph.html` for visual exploration and `graphify-out/GRAPH_REPORT.md` for an overview.

Confirm important claims against the actual files. Tauri IPC and DDS connections may not appear in a static graph. If the graph is missing or from another commit, build locally with `make graph` when needed, or search the source directly when a focused lookup is faster. `make graph-update` refreshes a local copy on request; task branches do not update the team's graph. The shared graph comes from the **Graphify · dev** GitHub Actions artifact and is specific to its run's commit.

Do not use semantic extraction, cloud backends, global indexes or automatic editor hooks for this repository. Do not commit generated output or mix graphs from different branches. See [the Graphify CLI documentation](https://github.com/Graphify-Labs/graphify).
