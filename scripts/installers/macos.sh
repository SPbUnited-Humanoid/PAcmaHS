#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

target=aarch64-apple-darwin
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
target_dir=$(cd src-tauri && cargo metadata --no-deps --format-version 1 |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).target_directory')
release="$target_dir/$target/release"
stage=src-tauri/target/k1-macos-stage
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
revision=2cdd114cbd18340c606573b4cc8dc20cc161ec5a
cyclone=${PACMAHS_CYCLONE_SOURCE:-$work/cyclone}
if [[ -z ${PACMAHS_CYCLONE_SOURCE:-} ]]; then
  git init -q "$cyclone"
  git -C "$cyclone" fetch -q --depth=1 https://github.com/eclipse-cyclonedds/cyclonedds.git "$revision"
  git -C "$cyclone" checkout -q --detach FETCH_HEAD
fi

bash src-tauri/k1-native-reader/build-macos.sh "$cyclone" "$work/k1"
mkdir -p "$stage" "$release/bundle/dmg"
cp "$work/k1/reader/pacmahs-k1-sdk-reader" "$stage/pacmahs-k1-sdk-reader-$target"
cp "$cyclone/LICENSE" "$stage/cyclonedds-LICENSE"
cp "$cyclone/NOTICE.md" "$stage/cyclonedds-NOTICE.md"

npm exec --no -- tauri build --config src-tauri/tauri.bundle.conf.json \
  --config src-tauri/tauri.k1-macos.conf.json --target "$target" --bundles app --no-sign --ci -- --locked
app="$release/bundle/macos/PAcmaHS.app"
reader="$app/Contents/MacOS/pacmahs-k1-sdk-reader"
identity=${APPLE_SIGNING_IDENTITY:--}
sign_options=(--force --sign "$identity")
if [[ $identity != - ]]; then sign_options+=(--options runtime --timestamp); fi
codesign "${sign_options[@]}" "$reader"
codesign "${sign_options[@]}" "$app"
codesign --verify --deep --strict "$app"

python3 -m venv "$work/python"
"$work/python/bin/python" -m pip --disable-pip-version-check install 'dmgbuild==1.6.5' 'ds-store==1.3.1' 'mac-alias==2.2.2'
name="PAcmaHS_${version}_aarch64.dmg"
image="$work/$name"
"$work/python/bin/dmgbuild" -s scripts/installers/dmg.py -D "app=$app" PAcmaHS "$image"

if [[ $identity != - ]]; then
  : "${APPLE_API_KEY_P8:?Missing Apple notarization key}"
  : "${APPLE_API_KEY_ID:?Missing Apple notarization key ID}"
  : "${APPLE_API_ISSUER:?Missing Apple notarization issuer}"
  (umask 077; printf '%s' "$APPLE_API_KEY_P8" > "$work/notary.p8")
  codesign --sign "$identity" --timestamp "$image"
  xcrun notarytool submit "$image" --key "$work/notary.p8" \
    --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
  xcrun stapler staple "$image"
  xcrun stapler validate "$image"
  spctl --assess --type open --context context:primary-signature "$image"
fi

mv "$image" "$release/bundle/dmg/$name"
