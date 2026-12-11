import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaults,
  decodeSettings,
  metricsFor,
  measured,
  motorValues,
  severity,
} from "../src/motors/model.ts";

test("thermal alarms include each boundary and stay visible for other metrics", () => {
  assert.equal(severity(undefined, defaults), "unknown");
  assert.equal(severity(0, defaults), "normal");
  assert.equal(severity(defaults.warning, defaults), "warning");
  assert.equal(severity(defaults.error, defaults), "error");
  assert.deepEqual(metricsFor("velocity", ["position"], "error"), [
    "velocity",
    "position",
    "temperature",
  ]);
});

test("preferences reject invalid bounds and unsafe or unknown metric names", () => {
  assert.deepEqual(
    decodeSettings({ ...defaults, warning: 90, error: 70 }),
    defaults,
  );
  assert.deepEqual(decodeSettings({ ...defaults, version: 2 }), defaults);
  assert.deepEqual(decodeSettings({ ...defaults, mode: "evil" }), defaults);
  assert.deepEqual(
    decodeSettings({
      ...defaults,
      mode: "torque",
      pins: ["current", "position", "torque", "velocity"],
      warning: 41,
      error: 59,
    }),
    {
      ...defaults,
      mode: "temperature",
      pins: ["position", "velocity"],
      warning: 41,
      error: 59,
    },
  );
  assert.deepEqual(
    measured(["velocity", "position", "rawTemperature", "temperature"], {
      velocity: NaN,
      position: 0,
      temperature: Infinity,
    }),
    ["position"],
  );
  assert.deepEqual(
    decodeSettings({ ...defaults, pins: ["position", "position", "nope"] })
      .pins,
    ["position"],
  );
});

test("no measured current from battery, stale samples or virtual ankle angles", () => {
  const sample = {
    status: "available",
    sample: {
      receivedAtMs: 1,
      value: [
        {
          index: 1,
          positionRad: 0,
          estimatedTorqueNm: 0,
          motorTemperatureRaw: 230,
        },
        { index: 14, positionRad: 1.22, motorTemperatureRaw: 181 },
      ],
    },
  };
  const snapshot = {
    connection: { status: "connected" },
    joints: sample,
    temperatures: { status: "unavailable" },
    battery: { status: "available", sample: { value: { currentA: 6 } } },
  };
  assert.equal(motorValues(1, false, snapshot).position, 0);
  assert.equal(motorValues(1, false, snapshot).current, undefined);
  assert.equal(motorValues(1, false, snapshot).torque, undefined);
  assert.equal(motorValues(1, false, snapshot).temperature, undefined);
  assert.equal(motorValues(1, false, snapshot).rawTemperature, 230);
  assert.equal(motorValues(14, false, snapshot).position, undefined);
  assert.equal(motorValues(14, false, snapshot).rawTemperature, undefined);
  assert.deepEqual(motorValues(0, false, null), {});
  assert.deepEqual(
    motorValues(1, false, {
      ...snapshot,
      connection: { status: "disconnected" },
    }),
    {},
  );
});

test("CAD atlas has 22 separately addressable actuator IDs in manual/SDK order, with physical cranks above the foot", async () => {
  const { readFile } = await import("node:fs/promises");
  const data = JSON.parse(
    await readFile(
      new URL("../src/motors/assets/zones.json", import.meta.url),
      "utf8",
    ),
  );
  const names = [
    "aahead_yaw_joint",
    "aahead_pitch_joint",
    ...["left", "right"].flatMap((s) => [
      `aa${s}_shoulder_pitch_joint`,
      `${s}_shoulder_roll_joint`,
      `${s}_elbow_pitch_joint`,
      `${s}_elbow_yaw_joint`,
    ]),
    ...["left", "right"].flatMap((s) =>
      [
        "hip_pitch",
        "hip_roll",
        "hip_yaw",
        "knee_pitch",
        "ankle_drive_a",
        "ankle_drive_b",
      ].map((n) => `${s}_${n}_joint`),
    ),
  ];
  assert.deepEqual(
    data.map((z) => z.joint),
    names,
  );
  assert.equal(new Set(data.map((z) => z.path)).size, 22);
  for (const z of data) {
    assert.ok(z.x >= 0 && z.x < 480 && z.y >= 0 && z.y < 720);
    assert.match(z.path, /^M[\d.,-]+(?:a[\d., -]+){2}Z$/);
  }
  assert.ok(data[14].y < data[15].y && data[20].y < data[21].y);
});
