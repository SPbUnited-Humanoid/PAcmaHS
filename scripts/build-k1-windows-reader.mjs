import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { smoke } from "./smoke-k1-windows-reader.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const readerSource = join(root, "src-tauri", "k1-native-reader");
const target = "x86_64-pc-windows-msvc";
const stem = "pacmahs-k1-sdk-reader";
const generator = ["-G", "Visual Studio 17 2022", "-A", "x64"];
const staticRuntime =
  "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded$<$<CONFIG:Debug>:Debug>";
// Eclipse Cyclone DDS 0.10.5, pinned by full commit and tarball SHA-256.
const revision = "2cdd114cbd18340c606573b4cc8dc20cc161ec5a";
const checksum =
  "f921acab2153548f07a7078a0a7057e227592f6e2f7de7d98ebffc114d574723";

function cmake(...args) {
  const result = spawnSync("cmake", args, {
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`cmake failed: ${result.status ?? result.signal}`);
}

async function assertX64Pe(path) {
  const pe = await readFile(path);
  if (pe.length < 64 || pe.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`Not a Windows executable: ${path}`);
  }
  const header = pe.readUInt32LE(0x3c);
  if (
    header > pe.length - 6 ||
    pe.readUInt32LE(header) !== 0x4550 ||
    pe.readUInt16LE(header + 4) !== 0x8664
  ) {
    throw new Error(`Not a Windows x64 executable: ${path}`);
  }
}

async function main(args) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error(
      "Run using native Node.js x64 on Windows with CMake and Visual Studio 2022.",
    );
  }
  if (args.length !== 0) {
    throw new Error("Usage: node scripts/build-k1-windows-reader.mjs");
  }
  const stage = join(root, "src-tauri", "target", "k1-windows-stage");
  const sidecar = join(stage, `${stem}-${target}.exe`);
  // A failed rebuild must not leave the previous sidecar eligible for bundling.
  await rm(sidecar, { force: true });
  const work = await mkdtemp(join(tmpdir(), "pacmahs-k1-windows-"));
  try {
    const packagePath = join(work, "cyclonedds.tar.gz");
    const ddsSource = join(work, `cyclonedds-${revision}`);
    const ddsBuild = join(work, "dds-build");
    const ddsInstall = join(work, "dds-install");
    const readerBuild = join(work, "reader-build");
    // Hosted Windows checkouts can be on D: with TEMP on C:. Keep the
    // IDL input and idlc working/output directories on the same volume.
    const localReaderSource = join(work, "reader-source");
    await cp(readerSource, localReaderSource, { recursive: true });
    const response = await fetch(
      `https://codeload.github.com/eclipse-cyclonedds/cyclonedds/tar.gz/${revision}`,
      {
        signal: AbortSignal.timeout(90_000),
      },
    );
    if (!response.ok)
      throw new Error(`Cyclone DDS download failed: HTTP ${response.status}`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(archive).digest("hex") !== checksum) {
      throw new Error(
        "Cyclone DDS archive SHA-256 does not match the reviewed pin.",
      );
    }
    await writeFile(packagePath, archive);
    const extract = spawnSync("cmake", ["-E", "tar", "xzf", packagePath], {
      cwd: work,
      stdio: "inherit",
      windowsHide: true,
    });
    if (extract.error) throw extract.error;
    if (extract.status !== 0) throw new Error("Cyclone DDS unpack failed.");

    cmake(
      "-S",
      ddsSource,
      "-B",
      ddsBuild,
      ...generator,
      staticRuntime,
      `-DCMAKE_INSTALL_PREFIX=${ddsInstall}`,
      "-DBUILD_SHARED_LIBS=OFF",
      "-DBUILD_IDLC=ON",
      "-DBUILD_DDSPERF=OFF",
      "-DBUILD_TESTING=OFF",
      "-DENABLE_SHM=OFF",
      "-DENABLE_SSL=OFF",
      "-DENABLE_SECURITY=OFF",
      "-DENABLE_LTO=OFF",
    );
    cmake(
      "--build",
      ddsBuild,
      "--config",
      "Release",
      "--target",
      "install",
      "--parallel",
    );

    cmake(
      "-S",
      localReaderSource,
      "-B",
      readerBuild,
      ...generator,
      staticRuntime,
      `-DCMAKE_PREFIX_PATH=${ddsInstall}`,
      "-DBUILD_TESTING=ON",
    );
    cmake("--build", readerBuild, "--config", "Release", "--parallel");
    const reader = join(readerBuild, "Release", `${stem}.exe`);
    const fixture = join(
      readerBuild,
      "Release",
      "pacmahs-k1-test-publisher.exe",
    );
    await Promise.all([assertX64Pe(reader), assertX64Pe(fixture)]);
    await smoke(reader, fixture);

    // Stage only after the native protocol and source-selection checks passed.
    await mkdir(stage, { recursive: true });
    for (const name of ["LICENSE", "NOTICE.md"]) {
      await copyFile(join(ddsSource, name), join(stage, `cyclonedds-${name}`));
    }
    await copyFile(reader, sidecar);
    console.log(`K1 Windows x64 sidecar: ${sidecar}`);
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
