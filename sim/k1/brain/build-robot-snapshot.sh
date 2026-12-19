#!/usr/bin/env bash
# Stage only RoboCup build inputs, not the robot filesystem or deployment data.
set -euo pipefail
snapshot=${1:?Usage: build-robot-snapshot.sh /path/to/offline-snapshot [image:tag]}
image=${2:-pacmahs-k1:robot-snapshot}
here="$(cd "$(dirname "$0")" && pwd)"
demo="$snapshot/checkouts/robocup_demo"
sdk="$snapshot/checkouts/booster_robotics_sdk"
test -f "$demo/src/brain/src/brain.cpp"
test -f "$sdk/include/booster/robot/b1/b1_loco_api.hpp"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/src/vision/thirdparty" "$stage/sdk"
cp -R "$demo/src/brain" "$demo/src/game_controller" "$demo/src/interface" "$stage/src/"
for input in config src include launch CMakeLists.txt package.xml; do
    cp -R "$demo/src/vision/$input" "$stage/src/vision/"
done
cp -R "$demo/src/vision/thirdparty/include" "$stage/src/vision/thirdparty/"
cp -R "$sdk/include" "$stage/sdk/"
if find "$stage" -type l | grep -q .; then
    echo "Snapshot build inputs must not contain symbolic links" >&2
    exit 1
fi
docker build --target robot_snapshot --build-context "k1snapshot=$stage" -t "$image" "$here"
