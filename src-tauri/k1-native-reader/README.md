# Native K1 telemetry reader

This read-only sidecar receives the K1 SDK's DDS telemetry without the Linux-only
Booster SDK binary. It does not publish robot commands or require a process or
installation on the robot. It is not yet a physical-robot connection feature.

Built with Cyclone DDS, it subscribes to `rt/low_state` (22 K1 serial joints and
IMU) and, when independently configured, `rt/battery_state`. The IDL preserves
XCDR1 field order and DDS type names visible in the
[official Booster SDK](https://github.com/BoosterRobotics/booster_robotics_sdk/tree/b002d9ecd261edc9ed6f98e3da4320694b8a474c).
It emits protocol v1 NDJSON for the Rust layer. The process exits on stdin EOF.

## Develop and test on Apple Silicon

To build a standalone macOS arm64 sidecar, point the build script at a clean
[Cyclone DDS 0.10.5 checkout](https://github.com/eclipse-cyclonedds/cyclonedds/tree/2cdd114cbd18340c606573b4cc8dc20cc161ec5a)
and use a build directory outside the repository:

```sh
src-tauri/k1-native-reader/build-macos.sh "$CYCLONEDDS_SOURCE" /tmp/pacmahs-k1-mac
/tmp/pacmahs-k1-mac/reader/pacmahs-k1-sdk-reader --protocol-version
```

The command prints `1`. The sidecar includes the DDS runtime and does not
require installing a DDS dylib. Distribute the Cyclone DDS license with the
binary. This script builds the helper, not a PAcmaHS installer.

To run the smoke test, set `CYCLONE_PREFIX=/tmp/pacmahs-k1-mac/prefix` from the
build above, or build [Cyclone DDS 0.10.5](https://github.com/eclipse-cyclonedds/cyclonedds/tree/0.10.5)
for arm64 and install it into a local developer prefix. With that prefix set as
`CYCLONE_PREFIX`, run from the project root:

```sh
cmake -S src-tauri/k1-native-reader -B /tmp/pacmahs-k1-native-reader \
  -DCMAKE_PREFIX_PATH="$CYCLONE_PREFIX"
cmake --build /tmp/pacmahs-k1-native-reader
ctest --test-dir /tmp/pacmahs-k1-native-reader --output-on-failure
```

The Python smoke test starts two synthetic publishers on loopback. Both send
different values on both topics. It checks that LowState and battery each come
from the chosen publisher, that battery is omitted without a target, and that
closing stdin stops all helpers. The fixture binary is for tests only. A
distributable sidecar build must set `BUILD_TESTING=OFF` and package or link the
matching arm64 DDS runtime rather than depending on a machine-local prefix.

## Check compatibility with Fast DDS

The optional test runs the same two-writer test against a separate implementation.
The writer uses [Fast DDS 2.14.6](https://github.com/eProsima/Fast-DDS/tree/v2.14.6)
and [Fast CDR 2.3.0](https://github.com/eProsima/Fast-CDR/tree/v2.3.0); it does not
use Cyclone's generated serializer. With both libraries built in
`FAST_DDS_PREFIX` (on macOS, they can be built with TLS and security disabled),
run:

```sh
cmake -S src-tauri/k1-native-reader -B /tmp/pacmahs-k1-interop \
  -DCMAKE_PREFIX_PATH="$CYCLONE_PREFIX;$FAST_DDS_PREFIX" -DK1_TEST_FAST_DDS=ON
cmake --build /tmp/pacmahs-k1-interop
ctest --test-dir /tmp/pacmahs-k1-interop --output-on-failure
```

This checks local CDR/RTPS interoperability with known test samples. It does
not prove compatibility with the actual K1 firmware, its peer discovery, or
macOS local-network access for a signed app.

## Target selection is not discovery

The interface address belongs to the **computer**. A DDS domain is shared and
does not identify the selected physical K1. The reader therefore requires a
32-hex-digit confirmed DDS participant GUID for LowState and optionally a
separate confirmed GUID for battery. It discards data whose matched writer
cannot be bound to that participant. DDS GUIDs are not authentication and may
change when a participant restarts.

The desktop app consumes externally verified pins from the [local profile file](../../docs/k1-workspace.md#выбор-робота). It does not infer a mapping from discovery. To stage the helper and run the two-writer check on the current release platform, use `node scripts/stage-k1-reader.mjs` from the repository root. Do not select the
first visible writer, reuse the LowState GUID as proof of the battery emitter,
or treat loopback as a stock-firmware or physical-network pass.

## Develop on Windows x64

See [Windows K1 reader](../../docs/k1-windows-reader.md) for native build and test commands.

Windows uses the C descriptors committed under `generated/` because Cyclone
DDS 0.10.5's native `idlc.exe` fast-fails on this schema on the CI runner.
The descriptors are generated from the same IDL with the unmodified compiler on
macOS or Linux, not maintained separately by hand. After changing `telemetry.idl`,
run `python3 generate-wire.py --idlc /path/to/cyclone-0.10.5/bin/idlc` on macOS
or Linux. Add `--check` to verify that the outputs exactly match regeneration.
CMake refuses to compile the Windows descriptors if the IDL fingerprint changes.

## Prepare a profile at the field

Start with only the intended K1 on a trusted network segment. From the
**computer** that will run PAcmaHS, run the newly built helper:

```sh
pacmahs-k1-sdk-reader --discover <computer-ipv4> 0 5000
```

This reports currently matched participant GUIDs separately for LowState and
battery. It sends DDS discovery/subscription traffic but no robot command,
writes no file, and does not connect the app. A match does not prove robot
identity or that samples are arriving. Compare with the robot offline and then
online on the isolated segment. Do not select a source on a shared network from
this output alone. If battery origin is unclear, omit the battery pin. If
LowState origin is unclear, stop before creating a profile.

Insert only independently confirmed GUIDs in
[`k1-bindings.json`](../../docs/k1-workspace.md#выбор-робота), then choose the
profile in PAcmaHS. Confirm that joints and head readings arrive, and that
disconnect clears them. If battery was pinned, compare its reading with Studio.
After a robot-side DDS restart, rerun discovery and reverify the profile rather
than reusing a stale GUID. No changes to the robot are required.
