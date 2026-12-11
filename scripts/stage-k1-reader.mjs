import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const revision = "2cdd114cbd18340c606573b4cc8dc20cc161ec5a";
const checksum =
  "f921acab2153548f07a7078a0a7057e227592f6e2f7de7d98ebffc114d574723";
const root = fileURLToPath(new URL("../", import.meta.url));
const stem = "pacmahs-k1-sdk-reader";

function run(executable, args, cwd = root) {
  const result = spawnSync(executable, args, {
    cwd,
    stdio: "inherit",
    timeout: 600_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${executable} exited: ${result.status ?? result.signal}`);
}

const profiles = {
  "darwin/arm64": {
    triple: "aarch64-apple-darwin",
    folder: "macos",
    archFlags: ["-DCMAKE_OSX_ARCHITECTURES=arm64"],
  },
  "linux/x64": {
    triple: "x86_64-unknown-linux-gnu",
    folder: "linux",
    archFlags: [],
  },
};

async function stage() {
  if (process.platform === "win32" && process.arch === "x64") {
    run(process.execPath, ["scripts/build-k1-windows-reader.mjs"]);
    return;
  }
  const profile = profiles[`${process.platform}/${process.arch}`];
  if (!profile) throw new Error("Unsupported host for the bundled K1 reader");
  const dest = join(root, "src-tauri/target", `k1-${profile.folder}-stage`);
  const executable = join(dest, `${stem}-${profile.triple}`);
  await rm(executable, { force: true });
  const dir = await mkdtemp(join(tmpdir(), "pacmahs-k1-stage-"));
  try {
    const archive = join(dir, "cyclonedds.tar.gz");
    const supplied = process.env.PACMAHS_CYCLONE_SOURCE;
    const source = supplied
      ? realpathSync(supplied)
      : join(dir, `cyclonedds-${revision}`);
    const prefix = join(dir, "prefix");
    const dds = join(dir, "dds");
    const reader = join(dir, "reader");
    if (supplied) {
      const git = (...args) =>
        execFileSync("git", ["-C", source, ...args], {
          encoding: "utf8",
        }).trim();
      if (git("rev-parse", "HEAD") !== revision || git("status", "--porcelain"))
        throw new Error(
          "PACMAHS_CYCLONE_SOURCE must be a clean checkout at the pinned revision",
        );
    } else {
      const response = await fetch(
        `https://codeload.github.com/eclipse-cyclonedds/cyclonedds/tar.gz/${revision}`,
        {
          signal: AbortSignal.timeout(90_000),
        },
      );
      if (!response.ok)
        throw new Error(`Cyclone DDS download failed: HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("hex") !== checksum)
        throw new Error("Unexpected Cyclone DDS archive SHA-256");
      await writeFile(archive, bytes);
      run("cmake", ["-E", "tar", "xzf", archive], dir);
    }
    run("cmake", [
      "-S",
      source,
      "-B",
      dds,
      ...profile.archFlags,
      "-DCMAKE_BUILD_TYPE=Release",
      `-DCMAKE_INSTALL_PREFIX=${prefix}`,
      "-DBUILD_SHARED_LIBS=OFF",
      "-DBUILD_DDSPERF=OFF",
      "-DBUILD_TESTING=OFF",
      "-DENABLE_SSL=OFF",
      "-DENABLE_SECURITY=OFF",
      "-DENABLE_SHM=OFF",
    ]);
    run("cmake", ["--build", dds, "--target", "install", "--parallel", "4"]);
    run("cmake", [
      "-S",
      join(root, "src-tauri/k1-native-reader"),
      "-B",
      reader,
      ...profile.archFlags,
      "-DCMAKE_BUILD_TYPE=Release",
      `-DCMAKE_PREFIX_PATH=${prefix}`,
      "-DBUILD_TESTING=ON",
    ]);
    run("cmake", ["--build", reader, "--parallel", "4"]);
    // Explicit invocation prevents a missing Python/no-tests run from going green.
    run("python3", [
      join(root, "src-tauri/k1-native-reader/test_loopback.py"),
      join(reader, stem),
      join(reader, "pacmahs-k1-test-publisher"),
    ]);
    await mkdir(dest, { recursive: true });
    for (const file of ["LICENSE", "NOTICE.md"]) {
      await copyFile(join(source, file), join(dest, `cyclonedds-${file}`));
    }
    await copyFile(join(reader, stem), executable);
    await chmod(executable, 0o755);
    console.log(`K1 read-only helper: ${executable}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await stage();
