#!/usr/bin/env bash
# Automate the existing standalone-launch check against the packaged app.
set -euo pipefail

launch() {
    local binary=$1 log=$2 pid
    [[ -x "$binary" ]]
    "$binary" >"$log" 2>&1 &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' RETURN
    sleep 5
    if ! kill -0 "$pid" 2>/dev/null; then
        cat "$log"
        return 1
    fi
    echo "Packaged PAcmaHS started without Vite."
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    trap - RETURN
}

if [[ ${1-} == --launch ]]; then
    launch "$2" "$3"
    exit
fi

package_dir=${1:?pass artifact directory}
scratch=$(mktemp -d)
mounted=false
cleanup() {
    if $mounted; then hdiutil detach "$scratch/dmg" -quiet || true; fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT
shopt -s nullglob
case $(uname -s) in
    Linux)
        packages=("$package_dir"/*.deb)
        [[ ${#packages[@]} -eq 1 ]] || { echo "Expected exactly one DEB" >&2; exit 1; }
        dpkg-deb -x "${packages[0]}" "$scratch/app"
        xvfb-run -a bash "$0" --launch "$scratch/app/usr/bin/pacmahs" "$scratch/app.log"
        ;;
    Darwin)
        packages=("$package_dir"/*.dmg)
        [[ ${#packages[@]} -eq 1 ]] || { echo "Expected exactly one DMG" >&2; exit 1; }
        mkdir "$scratch/dmg"
        hdiutil attach "${packages[0]}" -readonly -nobrowse -mountpoint "$scratch/dmg" -quiet
        mounted=true
        [[ -s "$scratch/dmg/.DS_Store" && $(readlink "$scratch/dmg/Applications") == /Applications ]] || {
            echo 'The DMG is missing its Finder layout or Applications link.' >&2
            exit 1
        }
        ditto "$scratch/dmg/PAcmaHS.app" "$scratch/PAcmaHS.app"
        app="$scratch/PAcmaHS.app"
        reader="$app/Contents/MacOS/pacmahs-k1-sdk-reader"
        codesign --verify --deep --strict "$app"
        [[ $(lipo -archs "$reader") == arm64 && $("$reader" --protocol-version) == 1 ]]
        [[ -s "$app/Contents/Resources/licenses/cyclonedds-LICENSE" ]]
        [[ -s "$app/Contents/Resources/licenses/cyclonedds-NOTICE.md" ]]
        launch "$scratch/PAcmaHS.app/Contents/MacOS/pacmahs" "$scratch/app.log"
        ;;
    *) echo "Use ci-smoke-package.ps1 on Windows" >&2; exit 1 ;;
esac
