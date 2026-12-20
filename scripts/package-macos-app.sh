#!/usr/bin/env bash
# Package a Finder-ready app without changing the DMG or signed updater.
set -euo pipefail
package_dir=${1:?Usage: package-macos-app.sh /path/to/dmg-directory /absolute/path/to/PAcmaHS.app.zip}
archive=${2:?Missing output path}
case "$archive" in /*.zip) ;; *) echo "Use an absolute .zip output path" >&2; exit 2;; esac
[[ ! -e "$archive" ]] || { echo "Output already exists: $archive" >&2; exit 1; }

# Tauri may remove its intermediate .app after creating a DMG.
shopt -s nullglob
images=("$package_dir"/*.dmg)
[[ ${#images[@]} -eq 1 ]] || { echo "Expected exactly one DMG in $package_dir" >&2; exit 1; }
temp="$(mktemp -d "${TMPDIR:-/tmp}/pacmahs-app-zip.XXXXXXXX")"
mounted=false
cleanup() {
  if $mounted; then hdiutil detach "$temp/dmg" -quiet || return 1; fi
  rm -rf -- "$temp"
}
trap cleanup EXIT
mkdir "$temp/dmg"
hdiutil attach "${images[0]}" -readonly -nobrowse -mountpoint "$temp/dmg" -quiet
mounted=true
app="$temp/dmg/PAcmaHS.app"
[[ -f "$app/Contents/Info.plist" ]] || { echo "Missing PAcmaHS.app in ${images[0]}" >&2; exit 1; }
staged="$temp/PAcmaHS.app"
ditto "$app" "$staged"
hdiutil detach "$temp/dmg" -quiet
mounted=false
if [[ "${PACMAHS_REQUIRE_APPLE_TRUST:-0}" != 1 ]]; then
  codesign --force --sign - "$staged"
fi
mkdir "$temp/check"
ditto -c -k --keepParent "$staged" "$temp/PAcmaHS.app.zip"
ditto -x -k "$temp/PAcmaHS.app.zip" "$temp/check"
checked="$temp/check/PAcmaHS.app"
codesign --verify --deep --strict "$checked"
if [[ "${PACMAHS_REQUIRE_APPLE_TRUST:-0}" == 1 ]]; then
  spctl --assess --type execute "$checked"
fi
mv "$temp/PAcmaHS.app.zip" "$archive"
