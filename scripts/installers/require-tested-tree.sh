#!/usr/bin/env bash
set -euo pipefail

tree=$(git rev-parse 'HEAD^{tree}')
api="repos/${GITHUB_REPOSITORY:?}/actions"
workflow=$(gh api "$api/workflows/pr-check.yml" --jq .id)
run_ids=$(gh api --paginate "$api/artifacts?name=tested-tree-$tree&per_page=100" \
  --jq '.artifacts[] | select(.expired == false) | .workflow_run.id')
for id in $run_ids; do
  if gh api "$api/runs/$id" | jq -e --argjson workflow "$workflow" \
    '.workflow_id == $workflow and .conclusion == "success"' >/dev/null; then
    printf 'Release tree %s passed PR Check in run %s.\n' "$tree" "$id"
    exit 0
  fi
done

echo '::error::This tree has no successful PR Check record. Run PR Check on the release commit in main, then retry.'
exit 1
