#!/usr/bin/env bash
# Exercise the packaged app, not an already running developer build.
set -euo pipefail
package_dir=${1:?pass artifact directory}
scripts=$(cd "$(dirname "$0")" && pwd)
shopt -s nullglob
case $(uname -s) in
    Linux)
        packages=("$package_dir"/*.deb)
        [[ ${#packages[@]} -eq 1 ]] || { echo "Expected exactly one DEB" >&2; exit 1; }
        # The build runner already has all the development libraries. Use a clean
        # image so missing package dependencies are not hidden by that environment.
        docker run --rm --platform linux/amd64 \
            --mount "type=bind,source=$(realpath "${packages[0]}"),target=/tmp/pacmahs.deb,readonly" \
            --mount "type=bind,source=$scripts/installers/ubuntu-smoke.sh,target=/tmp/verify.sh,readonly" \
            ubuntu:24.04 bash /tmp/verify.sh
        ;;
    Darwin)
        packages=("$package_dir"/*.dmg)
        [[ ${#packages[@]} -eq 1 ]] || { echo "Expected exactly one DMG" >&2; exit 1; }
        scratch=$(mktemp -d)
        mounted=false
        cleanup() {
            if $mounted; then hdiutil detach "$scratch/dmg" -quiet || return 1; fi
            rm -rf -- "$scratch"
        }
        trap cleanup EXIT
        mkdir "$scratch/dmg"
        hdiutil attach "${packages[0]}" -readonly -nobrowse -mountpoint "$scratch/dmg" -quiet
        mounted=true
        if [[ ${2-} == --preview ]]; then
            [[ -s "$scratch/dmg/.DS_Store" && $(readlink "$scratch/dmg/Applications") == /Applications ]] || {
                echo 'The DMG is missing its Finder layout or Applications link.' >&2; exit 1;
            }
        fi
        app="$scratch/PAcmaHS.app"
        ditto "$scratch/dmg/PAcmaHS.app" "$app"
        hdiutil detach "$scratch/dmg" -quiet
        mounted=false
        case ${PACMAHS_REQUIRE_APPLE_TRUST:-0} in
            1)
                codesign --verify --deep --strict "$app"
                codesign --display --verbose=2 "$app" 2>&1 | grep '^Authority=Developer ID Application:'
                xcrun stapler validate "${packages[0]}"
                spctl --assess --type open --context context:primary-signature "${packages[0]}"
                spctl --assess --type execute "$app"
                ;;
            0) echo '::warning::Launch only. Developer ID and Apple notarization not verified.' ;;
            *) echo 'PACMAHS_REQUIRE_APPLE_TRUST must be 0 or 1.' >&2; exit 1 ;;
        esac
        reader="$app/Contents/MacOS/pacmahs-k1-sdk-reader"
        if [[ ${2-} == --preview ]]; then
            codesign --verify --deep --strict "$app"
            [[ $(lipo -archs "$reader") == arm64 ]]
            [[ -s "$app/Contents/Resources/licenses/cyclonedds-LICENSE" ]]
            [[ -s "$app/Contents/Resources/licenses/cyclonedds-NOTICE.md" ]]
        fi
        if ! protocol=$("$reader" --protocol-version) || [[ $protocol != 1 ]]; then
            echo 'Missing or incompatible macOS K1 reader.' >&2; exit 1
        fi
        xcrun swift "$scripts/installers/mac-window-smoke.swift" "$app"
        ;;
    *) echo "Use ci-smoke-package.ps1 on Windows" >&2; exit 1 ;;
esac
