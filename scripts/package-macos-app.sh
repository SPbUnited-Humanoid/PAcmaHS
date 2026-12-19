#!/usr/bin/env bash
# Package a Finder-ready app without changing the DMG or signed updater.
set -euo pipefail
app=${1:?Usage: package-macos-app.sh PAcmaHS.app /absolute/path/to/PAcmaHS.app.zip}
archive=${2:?Missing output path}
test -f "$app/Contents/Info.plist"
case "$archive" in /*.zip) ;; *) echo "Use an absolute .zip output path" >&2; exit 2;; esac
test ! -e "$archive"
temp="$(mktemp -d "${TMPDIR:-/tmp}/pacmahs-app-zip.XXXXXXXX")"
trap 'rm -rf -- "$temp"' EXIT
staged="$temp/PAcmaHS.app"
ditto "$app" "$staged"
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
