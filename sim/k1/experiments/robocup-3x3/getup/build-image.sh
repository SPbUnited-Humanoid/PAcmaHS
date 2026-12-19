#!/bin/bash
set -euo pipefail

# Build only the isolated test image. Nothing is installed into the normal app.
experiment="$(cd -- "$(dirname -- "$0")/.." && pwd)"
root="$(git -C "$experiment" rev-parse --show-toplevel)"
tag="${1:-pacmahs-k1:head-getup-v2-dec18}"
case "$tag" in
  pacmahs-k1:*getup*) ;;
  *) echo "Use a separate pacmahs-k1:*getup* image tag." >&2; exit 2 ;;
esac
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT

git -C "$root" archive 723d46d sim/k1 | tar -xf - -C "$stage"
cd "$stage"
git apply "$experiment/patches/walk.hpp.patch" \
          "$experiment/patches/world.hpp.patch" \
          "$experiment/patches/main.cpp.patch"
git apply "$experiment/getup/articulated-world.patch"
cp -- "$experiment/getup/articulated_getup.hpp" "$experiment/getup/getup_walker.hpp" sim/k1/
python3 - <<'PY'
from pathlib import Path
p = Path("sim/k1/Dockerfile")
s = p.read_text()
needle = "world.hpp timing.hpp ./"
assert s.count(needle) == 1
p.write_text(s.replace(needle, "world.hpp timing.hpp articulated_getup.hpp getup_walker.hpp ./"))
PY
printf '\n!articulated_getup.hpp\n!getup_walker.hpp\n' >> sim/k1/.dockerignore
docker build -t "$tag" sim/k1
