import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const PROCESS_TIMEOUT_MS = 4000;
const FRAME_TIMEOUT_MS = 12_000;

function start(executable, args, handler) {
  const child = spawn(executable, args, {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const result = {
    child,
    stderr: "",
    error: null,
    status: null,
    closed: false,
  };
  child.on("error", (error) => {
    result.error ??= error;
  });
  child.stdin.on("error", (error) => {
    result.error ??= error;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (data) => {
    result.stderr = (result.stderr + data).slice(-4096);
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on(
    "line",
    (line) => {
      try {
        handler(line);
      } catch (error) {
        result.error ??= error;
      }
    },
  );
  child.once("close", (status) => {
    result.status = status;
    result.closed = true;
  });
  return result;
}

async function waitFor(
  condition,
  children,
  description,
  milliseconds = FRAME_TIMEOUT_MS,
) {
  const deadline = Date.now() + milliseconds;
  while (!condition()) {
    for (const child of children) {
      if (child.error) throw child.error;
      if (child.closed)
        throw new Error(`Process exited (${child.status}): ${child.stderr}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out: ${description}\n${children.map((x) => x.stderr).join("\n")}`,
      );
    }
    await sleep(20);
  }
  for (const child of children) {
    if (child.error) throw child.error;
  }
}

async function close(process) {
  process.child.stdin.end();
  try {
    await waitFor(
      () => process.closed,
      [],
      "process to stop on stdin EOF",
      PROCESS_TIMEOUT_MS,
    );
    assert.equal(process.status, 0, process.stderr);
  } finally {
    if (!process.closed) {
      process.child.kill();
      await waitFor(
        () => process.closed,
        [],
        "process to stop after kill",
        PROCESS_TIMEOUT_MS,
      );
    }
  }
}

export async function smoke(reader, publisher) {
  const protocol = execFileSync(reader, ["--protocol-version"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: PROCESS_TIMEOUT_MS,
  });
  assert.equal(protocol.trim(), "1", "incorrect K1 wire version");
  const processes = [];
  let testFailure;
  try {
    const endpoint = ["127.0.0.1", String(150 + (process.pid % 50))];
    const missingTarget = spawnSync(reader, endpoint, {
      windowsHide: true,
      encoding: "utf8",
      timeout: PROCESS_TIMEOUT_MS,
    });
    if (missingTarget.error) throw missingTarget.error;
    assert.equal(
      missingTarget.status,
      2,
      "reader accepted unspecified DDS source",
    );
    assert.equal(missingTarget.stdout, "");
    const guids = {};

    for (const id of ["73", "21"]) {
      processes.push(
        start(publisher, [...endpoint, id], (line) => {
          assert.match(line, /^[0-9a-f]{32}$/);
          assert.equal(
            guids[id],
            undefined,
            "fixture returned more than one GUID",
          );
          guids[id] = line;
        }),
      );
    }
    await waitFor(
      () => guids["73"] && guids["21"],
      processes,
      "two distinct fixture GUIDs",
    );
    assert.notEqual(guids["73"], guids["21"]);

    // Unknown identities must not fall back to whichever writer responds.
    const unknownGuid = "0".repeat(32);
    const unknown = start(reader, [...endpoint, unknownGuid, unknownGuid], () =>
      assert.fail("reader emitted a frame for an unknown source"),
    );
    processes.push(unknown);
    const until = Date.now() + 500;
    await waitFor(
      () => Date.now() >= until,
      processes,
      "unknown GUID stays silent",
    );
    await close(unknown);
    if (unknown.error) throw unknown.error;
    processes.pop();

    // First display both streams from the chosen participant, then choose a
    // different owner for the battery and verify per-topic source selection.
    for (const batteryId of ["73", "21"]) {
      const counts = { low_state: 0, battery: 0 };
      const stream = start(
        reader,
        [...endpoint, guids["73"], guids[batteryId]],
        (line) => {
          const { version, kind, data } = JSON.parse(line);
          assert.equal(version, 1);
          if (kind === "low_state") {
            assert.equal(data.serial.length, 22);
            assert.equal(
              data.serial[0].positionRad,
              0.25,
              "joint sample from unselected participant",
            );
            for (const field of ["rpy", "gyro", "acc"]) {
              assert.equal(data.imu[field].length, 3);
              assert.ok(data.imu[field].every(Number.isFinite));
            }
          } else if (kind === "battery") {
            assert.equal(
              data.percent,
              Number(batteryId),
              "battery sample from unselected participant",
            );
            assert.ok(
              Number.isFinite(data.voltageV) && Number.isFinite(data.currentA),
            );
          } else {
            assert.fail(`unexpected frame kind: ${kind}`);
          }
          counts[kind]++;
        },
      );
      processes.push(stream);
      await waitFor(
        () => counts.low_state >= 3 && counts.battery >= 3,
        processes,
        "selected K1 streams",
      );
      await close(stream);
      if (stream.error) throw stream.error;
      processes.pop();
    }
  } catch (error) {
    testFailure = error;
    throw error;
  } finally {
    const cleanup = await Promise.allSettled(processes.map(close));
    const failed = cleanup.find((result) => result.status === "rejected");
    if (!testFailure && failed) throw failed.reason;
  }
  console.log(
    "K1 DDS loopback passed: two sources, separate topic selection, JSON Lines and EOF.",
  );
}
