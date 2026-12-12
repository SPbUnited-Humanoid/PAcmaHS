import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";

const gitBash = `${process.env.ProgramFiles}\\Git\\bin\\bash.exe`;
const bash =
  process.platform === "darwin"
    ? "/bin/bash"
    : process.platform === "win32" && existsSync(gitBash)
      ? gitBash
      : "bash";

// Match Actions' empty-value environment when Apple trust is off. Never use real keys.
const probe = `
  set -euo pipefail
  export PATH=/usr/bin:$PATH
  RUNNER_OS=macOS
  PACMAHS_UPDATE_MODE=$1
  PACMAHS_REQUIRE_APPLE_TRUST=$2
  TAURI_SIGNING_PRIVATE_KEY=$3
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD=
  APPLE_CERTIFICATE=
  APPLE_CERTIFICATE_PASSWORD=
  APPLE_SIGNING_IDENTITY=
  APPLE_API_KEY=
  APPLE_API_ISSUER=
  PACMAHS_APPLE_API_KEY_P8=
  if [[ $2 == 1 ]]; then
    APPLE_CERTIFICATE=fixture
    APPLE_CERTIFICATE_PASSWORD=fixture
    APPLE_SIGNING_IDENTITY="Developer ID Application: Fixture"
    APPLE_API_KEY=fixture
    APPLE_API_ISSUER=fixture
    PACMAHS_APPLE_API_KEY_P8=fixture
  fi
  source scripts/release-signing.sh
  printf '%s\\n' "\${signing[@]}"
  if [[ $2 == 1 ]]; then
    test -s "$APPLE_API_KEY_PATH"
  elif compgen -v | grep -E '^APPLE_(CERTIFICATE(_PASSWORD)?|SIGNING_IDENTITY|API_(KEY|ISSUER|KEY_PATH))$' >/dev/null; then
    echo "Apple variables should be absent, not empty" >&2
    exit 1
  fi
`;
function run(mode, apple, key = "fixture") {
  return spawnSync(bash, ["-c", probe, "signing", mode, apple, key], {
    encoding: "utf8",
  });
}
for (const mode of ["signed", "manual"]) {
  for (const apple of ["0", "1"]) {
    test(`signing works under native Bash: updater=${mode} apple=${apple}`, () => {
      const result = run(mode, apple);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const flags = result.stdout.trim().split(/\s+/);
      assert.deepEqual(
        flags,
        mode === "manual" && apple === "0" ? ["--ci", "--no-sign"] : ["--ci"],
      );
    });
  }
}
test("a missing update key stops signed builds", () => {
  const result = run("signed", "0", "");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Missing updater signing key/);
});
