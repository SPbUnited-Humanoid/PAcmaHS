#!/bin/bash
# Build the arm64 sidecar without depending on an installed Cyclone DDS dylib.
set -euo pipefail

if [[ $# != 2 ]] || [[ "$(uname -s):$(uname -m)" != Darwin:arm64 ]]; then
    echo "Usage on Apple Silicon: $0 <Cyclone DDS 0.10.5 checkout> <build directory>" >&2
    exit 2
fi
project="$(cd "$(dirname "$0")" && pwd)"
cyclone="$(cd "$1" && pwd)"
mkdir -p "$2"
build="$(cd "$2" && pwd)"
expected=2cdd114cbd18340c606573b4cc8dc20cc161ec5a
if [[ "$(git -C "$cyclone" rev-parse HEAD)" != "$expected" ]] ||
   [[ -n "$(git -C "$cyclone" status --porcelain --untracked-files=no)" ]]; then
    echo "Use a clean Cyclone DDS 0.10.5 checkout at $expected" >&2
    exit 2
fi

cmake -S "$cyclone" -B "$build/cyclone" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 \
    -DCMAKE_INSTALL_PREFIX="$build/prefix" \
    -DBUILD_SHARED_LIBS=OFF -DBUILD_DDSPERF=OFF \
    -DENABLE_SSL=OFF -DENABLE_SECURITY=OFF -DENABLE_SHM=OFF
cmake --build "$build/cyclone" --target install --parallel "${K1_BUILD_JOBS:-4}"

cmake -S "$project" -B "$build/reader" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 \
    -DCMAKE_PREFIX_PATH="$build/prefix" -DBUILD_TESTING=OFF
cmake --build "$build/reader" --parallel "${K1_BUILD_JOBS:-4}"
echo "macOS arm64 sidecar: $build/reader/pacmahs-k1-sdk-reader"
