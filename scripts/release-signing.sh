# Sourced by the installer step so the temporary key stays available through notarization.
# Keep one flag even when signing: Bash 3.2 considers an empty array unset under -u.
signing=(--ci --no-sign)
if [[ "$PACMAHS_UPDATE_MODE" == signed ]]; then
  test -n "$TAURI_SIGNING_PRIVATE_KEY" || { echo "::error::Missing updater signing key"; exit 1; }
  signing=(--ci)
else
  unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD
fi
if [[ "$RUNNER_OS" == macOS && "$PACMAHS_REQUIRE_APPLE_TRUST" == 1 ]]; then
  [[ "$APPLE_SIGNING_IDENTITY" == 'Developer ID Application:'* ]] || { echo "::error::Set APPLE_SIGNING_IDENTITY to a Developer ID Application"; exit 1; }
  for setting in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_API_KEY APPLE_API_ISSUER PACMAHS_APPLE_API_KEY_P8; do
    [[ -n "${!setting}" ]] || { echo "::error::Missing Apple signing setting: $setting"; exit 1; }
  done
  key_dir="$(mktemp -d)"
  trap 'rm -rf -- "$key_dir"' EXIT
  export APPLE_API_KEY_PATH="$key_dir/notary.p8"
  (umask 077; printf '%s\n' "$PACMAHS_APPLE_API_KEY_P8" > "$APPLE_API_KEY_PATH")
  unset PACMAHS_APPLE_API_KEY_P8
  signing=(--ci)
else
  # Tauri treats empty strings as credentials. Do not start a keychain import.
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY
  unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH PACMAHS_APPLE_API_KEY_P8
fi
