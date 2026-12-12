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
  assert.deepEqual(metricsFor(["velocity", "position"], "error"), [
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
  assert.deepEqual(decodeSettings({ ...defaults, version: 3 }), defaults);
  assert.deepEqual(decodeSettings({ ...defaults, pins: [] }).pins, []);
  assert.deepEqual(
    decodeSettings({
      ...defaults,
      version: 1,
      mode: "torque",
      pins: ["current", "position", "torque", "velocity"],
      warning: 41,
      error: 59,
    }),
    {
      ...defaults,
      pins: ["temperature", "position", "velocity"],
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

test("physical cranks use only confirmed live temperatures, never serial ankle feedback", () => {
  const cranks = [14, 15, 20, 21];
  const source = (demo) => {
    const status = demo ? "demo" : "available";
    return {
      connection: { status: demo ? "demo" : "connected" },
      joints: {
        status,
        sample: {
          value: cranks.map((index) => ({
            index,
            positionRad: 1,
            velocityRadS: 2,
            motorModeRaw: 3,
            motorTemperatureRaw: 180,
          })),
        },
      },
      temperatures: {
        status,
        sample: {
          value: cranks.map((index) => ({ index, celsius: index + 20 })),
        },
      },
    };
  };
  const live = source(false);
  for (const id of cranks) {
    assert.deepEqual(motorValues(id, false, live), { temperature: id + 20 });
    assert.deepEqual(motorValues(id, true, source(true)), {});
    assert.deepEqual(
      motorValues(id, false, {
        ...live,
        temperatures: { status: "unavailable" },
      }),
      {},
    );
  }
});

test("CAD atlas has 22 separately addressable actuator IDs in manual/SDK order, with physical cranks above the foot", async () => {
  const { readFile } = await import("node:fs/promises");
  const atlas = JSON.parse(
    await readFile(
      new URL("../src/motors/assets/zones.json", import.meta.url),
      "utf8",
    ),
  );
  const { motors: data, image, viewBox, svgTransform } = atlas;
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
  assert.deepEqual(
    data.map((z) => z.id),
    Array.from({ length: 22 }, (_, i) => i),
  );
  assert.equal(image.width / viewBox[2], image.height / viewBox[3]);
  assert.equal(new Set(data.map((z) => z.svg.join(","))).size, 22);
  for (const z of data) {
    assert.ok(z.x >= 0 && z.x < 480 && z.y >= 0 && z.y < 720);
    assert.equal(z.geometry, "axis-only");
    assert.equal(Object.hasOwn(z, "path"), false);
    assert.ok(
      Math.abs(z.x - (image.x + (z.svg[0] * image.height) / viewBox[3])) <
        0.000002,
    );
    assert.ok(
      Math.abs(z.y - (image.y + (z.svg[1] * image.height) / viewBox[3])) <
        0.000002,
    );
    assert.ok(
      Math.abs(
        z.svg[0] -
          ((z.center_m[1] - svgTransform.minY) * svgTransform.scale +
            svgTransform.padding),
      ) < 0.002,
    );
    assert.ok(
      Math.abs(
        z.svg[1] -
          ((svgTransform.maxZ - z.center_m[2]) * svgTransform.scale +
            svgTransform.padding),
      ) < 0.002,
    );
  }
  for (const [upper, lower, knee] of [
    [14, 15, 13],
    [20, 21, 19],
  ]) {
    assert.ok(data[knee].y < data[upper].y);
    assert.ok(
      Math.abs(data[upper].center_m[1] - data[lower].center_m[1]) > 0.04,
    );
  }
  assert.ok(data[14].y < data[15].y && data[20].y < data[21].y);
});

test("visible shoulder caps and interactive overlays use the same CAD paths", async () => {
  const { readFile } = await import("node:fs/promises");
  const asset = (name) =>
    readFile(new URL("../src/motors/assets/" + name, import.meta.url), "utf8");
  const [svg, data] = await Promise.all([
    asset("k1-front.svg"),
    asset("drive-parts.json"),
  ]);
  assert.doesNotMatch(svg, /<image\b/);
  const { parts } = JSON.parse(data);
  for (const [id, side] of [
    [3, "Left"],
    [7, "Right"],
  ]) {
    const cap = svg.match(
      new RegExp(`<path id="part-${side}_Arm_2_accent"[^>]+ d="([^"]+)"`),
    );
    assert.ok(cap, `missing ${side} shoulder cap`);
    assert.equal(cap[1], parts.find((part) => part.id === id).pathSvg);
  }
});

test("front SVG is vector-only and retains the outline frame and individual mesh contours", async () => {
  const { readFile } = await import("node:fs/promises");
  const svg = await readFile(
    new URL("../src/motors/assets/k1-front.svg", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(svg, /<(?:image|feImage|foreignObject)\b|data:image/i);
  assert.match(svg, /viewBox="0 0 1482 2236"/);
  const outline = svg.match(/<path id="robot-outline"[^>]+ d="([^"]+)"/);
  assert.ok(outline);
  const points = [
    ...outline[1].matchAll(/[ML](-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g),
  ];
  const xs = points.map((p) => Number(p[1]));
  const ys = points.map((p) => Number(p[2]));
  for (const [actual, expected] of [
    [Math.min(...xs), 38],
    [Math.min(...ys), 38],
    [Math.max(...xs), 1443.128],
    [Math.max(...ys), 2198],
  ]) {
    assert.ok(Math.abs(actual - expected) < 0.3);
  }
  const names = [...svg.matchAll(/<path id="part-([^"]+)"/g)].map((m) => m[1]);
  assert.equal(names.length, 35);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("K1logo_logo"));
  assert.ok(
    names.includes("Left_Foot_joint") && names.includes("Right_Foot_joint"),
  );
});
