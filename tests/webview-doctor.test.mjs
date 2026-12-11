import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";

// Exercise the Windows branch without using a real registry or compiling a probe.
const gitBash = `${process.env.ProgramFiles}\\Git\\bin\\bash.exe`;
const bash =
  process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const probe = String.raw`
  export PATH=/usr/bin:$PATH
  unset CARGO_TARGET_DIR
  uname() { if [[ $1 == -s ]]; then echo MSYS_NT-10.0; else echo x86_64; fi; }
  node() { echo v24.0.0; }
  npm() { echo 11; }
  cargo() { echo 'cargo 1.99.0'; }
  rustc() {
    case $1 in
      -vV) echo 'host: x86_64-pc-windows-msvc' ;;
      --version) echo 'rustc 1.99.0' ;;
      *) cat >/dev/null ;;
    esac
  }
  reg.exe() {
    [[ $1 == query && $2 == "$present" && $3 == /v && $4 == pv && $5 == /reg:32 ]] || return 1
    echo '    pv    REG_SZ    123.0.1.0'
  }
  present="$1"
  source scripts/desktop.sh doctor
`;

for (const hive of ["HKLM", "HKCU", "absent"]) {
  test(`make doctor detects the WebView2 runtime: ${hive}`, () => {
    const key = String.raw`${hive}\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`;
    const result = spawnSync(bash, ["-c", probe, "doctor", key], {
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, hive === "absent" ? 1 : 0, result.stderr);
    if (hive === "absent") assert.match(result.stderr, /WebView2 Runtime/);
  });
}
