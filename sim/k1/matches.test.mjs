// Exercises the real managed launcher with a fresh process for each format.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const formats = [
  ["solo", "one", 1, 0, 1],
  ["duel", "one", 1, 1, 1],
  ["duel", "all", 1, 1, 2],
  ["teams", "one", 3, 3, 1],
  ["teams", "team", 3, 3, 3],
  ["teams", "all", 3, 3, 6],
];

function runMatch(format, working, signal) {
  const name = "pacmahs-sim-" + randomUUID();
  const scratch = mkdtempSync(join(tmpdir(), "pacmahs-match-test-"));
  const app = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./run.mjs", import.meta.url)),
      "--camera",
      "--scenario",
      "--control",
    ],
    {
      env: {
        ...process.env,
        PACMAHS_SIM_NAME: name,
        PACMAHS_SIM_MATCH: JSON.stringify({ format, working }),
        PACMAHS_SIM_CID_FILE: join(scratch, "container.id"),
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  let requestID = 0;
  let closed = false;
  const done = once(app, "close").then((answer) => {
    closed = true;
    return answer;
  });
  const reader = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  app.stdin.on("error", () => {});
  const abort = () => app.stdin.end();
  signal.addEventListener("abort", abort, { once: true });
  return {
    async waitForReady() {
      assert.equal((await reader.next()).value, "K1-SIM " + name);
    },
    containerId() {
      const id = execFileSync(
        "docker",
        [
          "ps",
          "-q",
          "--no-trunc",
          "--filter",
          "label=io.pacmahs.sim-session=" + name,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();
      assert.match(id, /^[0-9a-f]{64}$/, "expected exactly one running match");
      return id;
    },
    async send(request, reject = false) {
      app.stdin.write(JSON.stringify({ id: ++requestID, request }) + "\n");
      const { value } = await reader.next();
      assert.ok(value, "Managed launcher did not reply");
      const reply = JSON.parse(value);
      assert.equal(reply.kind, "pacmahs-sim-response");
      assert.equal(reply.id, requestID);
      if (reject) {
        assert.ok(
          reply.error,
          "expected rejection: " + JSON.stringify(request),
        );
        assert.equal(reply.snapshot, undefined);
        return;
      }
      assert.ok(reply.snapshot, reply.error ?? "Missing scene");
      return reply.snapshot;
    },
    async stop() {
      signal.removeEventListener("abort", abort);
      app.stdin.end();
      try {
        await Promise.race([done, sleep(6000, undefined, { ref: false })]);
        if (!closed) app.kill("SIGTERM");
        await Promise.race([done, sleep(6000, undefined, { ref: false })]);
        assert.equal(closed, true, "simulator did not exit after stdin EOF");
        assert.deepEqual(await done, [0, null], "managed launcher exit");
        assert.equal(
          execFileSync(
            "docker",
            ["ps", "-aq", "--filter", "label=io.pacmahs.sim-session=" + name],
            {
              encoding: "utf8",
              timeout: 5000,
            },
          ).trim(),
          "",
          "owned simulator container survived shutdown",
        );
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  };
}

async function untilScene(sim, predicate, signal) {
  const deadline = performance.now() + 7000;
  while (performance.now() < deadline) {
    const scene = await sim.send({ type: "snapshot" });
    if (predicate(scene)) return scene;
    await sleep(100, undefined, { signal });
  }
  assert.fail("scene never reached the requested controller state");
}

test(
  "all six match configurations start the correct roster and independent controllers",
  { timeout: 140000 },
  async (t) => {
    for (const [format, working, blue, red, workers] of formats) {
      await t.test(format + "/" + working, async (caseTest) => {
        const sim = runMatch(format, working, caseTest.signal);
        try {
          await sim.waitForReady();
          const scene = await untilScene(
            sim,
            (s) =>
              s.robots.filter(
                (r) => r.mode === "active" && r.codeStatus === "running",
              ).length === workers,
            caseTest.signal,
          );
          assert.equal(
            scene.robots.filter((r) => r.team === "blue").length,
            blue,
          );
          assert.equal(
            scene.robots.filter((r) => r.team === "red").length,
            red,
          );
          assert.equal(
            scene.robots.filter((r) => r.mode === "active").length,
            workers,
          );
          assert.ok(
            scene.robots.every(
              (r) => r.mode !== "static" || r.codeStatus === "inactive",
            ),
          );
          assert.equal(new Set(scene.robots.map((r) => r.id)).size, blue + red);
          assert.equal(scene.robots.filter((r) => r.active).length, 1);
          if (working === "team")
            assert.ok(
              scene.robots.every(
                (r) => (r.team === "blue") === (r.mode === "active"),
              ),
            );
          if (format !== "duel" || working !== "all") return;
          const startingPrimary = scene.robots.find((r) => r.active).id;
          const parked = await sim.send({
            type: "addRobot",
            team: "red",
            mode: "static",
          });
          const newRobot = parked.robots.find(
            (r) => !scene.robots.some((old) => old.id === r.id),
          );
          assert.equal(newRobot.team, "red");
          assert.equal(newRobot.codeStatus, "inactive");
          await sim.send({
            type: "setRobotMode",
            id: newRobot.id,
            mode: "active",
          });
          await untilScene(
            sim,
            (s) =>
              s.robots.find((r) => r.id === newRobot.id)?.codeStatus ===
              "running",
            caseTest.signal,
          );
          const after = await sim.send({
            type: "removeRobot",
            id: startingPrimary,
          });
          assert.ok(after.robots.every((r) => r.id !== startingPrimary));
          assert.equal(after.robots.filter((r) => r.active).length, 1);
          const staticAgain = await sim.send({
            type: "setRobotMode",
            id: newRobot.id,
            mode: "static",
          });
          assert.equal(
            staticAgain.robots.find((r) => r.id === newRobot.id).codeStatus,
            "inactive",
          );
        } finally {
          await sim.stop();
        }
      });
    }
  },
);

function assertRigidPose({ position, quaternion }) {
  assert.equal(position.length, 3);
  assert.ok(position.every(Number.isFinite));
  assert.equal(quaternion.length, 4);
  assert.ok(Math.abs(Math.hypot(...quaternion) - 1) < 1e-6);
}

// Different transports: the main window reads /low_state over ROS-WebSocket;
// both views edit the match through the private managed pipe. Pausing physics
// must not look like a lost robot after the desktop's three-second timeout.
async function checkPausedTelemetry(scene, signal) {
  const client = new WebSocket("ws://127.0.0.1:8765/", "ros.websocket.v1");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  let first;
  let latest;
  let source;
  try {
    for await (const [data, binary] of on(client, "message", {
      signal: deadline,
    })) {
      if (!binary) {
        const message = JSON.parse(data);
        if (message.op === "advertise") {
          const low = message.channels.find((c) => c.topic === "/low_state");
          client.send(
            JSON.stringify({
              op: "subscribe",
              subscriptions: [{ id: 1, channelId: low.id }],
            }),
          );
        }
        if (message.op === "pacmahsSource") source = message.source;
        continue;
      }
      assert.deepEqual(source, scene.telemetrySource);
      assert.equal(data.readUInt32LE(1), 1);
      assert.equal(
        data.readBigUInt64LE(5),
        BigInt(Math.round(scene.simTime * 1e9)),
      );
      const now = performance.now();
      first ??= now;
      if (latest !== undefined)
        assert.ok(now - latest < 3000, "paused telemetry expired");
      latest = now;
      if (now - first >= 3200) return;
    }
  } finally {
    client.terminate();
  }
}

test(
  "3D and 2D views share one managed match, sensor stream and simulation clock",
  { timeout: 60000 },
  async (t) => {
    const sim = runMatch("teams", "one", t.signal);
    const scene3D = () => sim.send({ type: "scene3dSnapshot" });
    const sourceRunning = (s) =>
      s.robots.find((r) => r.active)?.codeStatus === "running";
    try {
      await sim.waitForReady();
      const container = sim.containerId();
      await untilScene(sim, sourceRunning, t.signal);
      await sim.send({ type: "step" }, true);
      const paused = await sim.send({ type: "setPaused", paused: true });
      assert.equal(paused.paused, true);
      assert.equal(paused.robots.length, 6);
      assert.ok(
        paused.robots.every((r) => !("links" in r)),
        "compact 2D response",
      );
      const scene = await scene3D();
      assert.equal(scene.simTime, paused.simTime);
      assert.deepEqual(scene.telemetrySource, paused.telemetrySource);
      assert.equal(scene.robots.length, 6);
      const bodies = Object.keys(scene.robots[0].links).sort();
      assert.equal(bodies.length, 23);
      for (const robot of scene.robots) {
        assert.deepEqual(Object.keys(robot.links).sort(), bodies);
        for (const link of Object.values(robot.links)) assertRigidPose(link);
        const { position, quaternion, links, ...state } = robot;
        assert.deepEqual(
          state,
          paused.robots.find((r) => r.id === robot.id),
        );
      }
      for (const body of [scene.ball, ...scene.robots]) {
        assertRigidPose(body);
        assert.ok(
          Math.hypot(body.position[0] - body.x, body.position[1] - body.y) <
            1e-5,
          "the 3D pose and the field marker must refer to the same physics tick",
        );
      }
      await checkPausedTelemetry(scene, t.signal);
      assert.deepEqual(
        await scene3D(),
        scene,
        "viewing must not advance physics",
      );

      const force = { type: "applyForce", id: "ball", fx: 6, fy: 0, fz: 0 };
      await sim.send(force, true);
      await sim.send({ type: "moveBall", x: 2, y: 1 });
      const moved = await sim.send({
        type: "moveRobot",
        id: "red-3",
        x: 4,
        y: 3,
      });
      // Another view's move invalidates a gesture begun on an older frame.
      const rotate = (frame) => ({
        type: "rotateRobot",
        id: "red-3",
        yaw: Math.PI / 2,
        matchEpoch: frame.matchEpoch,
        expectedGeneration: frame.robots.find((r) => r.id === "red-3")
          .generation,
      });
      await sim.send(rotate(scene), true);
      await sim.send(rotate(moved));
      const edited = await scene3D();
      const red = edited.robots.find((r) => r.id === "red-3");
      assert.deepEqual(edited.ball.position.slice(0, 2), [2, 1]);
      assert.deepEqual(red.position.slice(0, 2), [4, 3]);
      assert.ok(Math.abs(red.yaw - Math.PI / 2) < 1e-6);
      assert.equal(edited.simTime, scene.simTime);
      await sim.send({ type: "setSpeed", speed: 2 });
      const stepped = await sim.send({ type: "step" });
      assert.ok(Math.abs(stepped.simTime - scene.simTime - 0.02) < 1e-8);
      assert.equal(stepped.paused, true);
      assert.equal((await scene3D()).simTime, stepped.simTime);

      const reset = await sim.send({
        type: "resetMatch",
        matchEpoch: stepped.matchEpoch,
      });
      assert.equal(reset.simTime, stepped.simTime);
      assert.equal(reset.matchEpoch, scene.matchEpoch + 1);
      assert.equal(reset.matchTime, 0);
      assert.equal(reset.paused, true);
      assert.equal(reset.speed, 2);
      assert.deepEqual(reset.ball, { x: 0, y: 0 });
      assert.deepEqual(
        (await scene3D()).robots
          .find((r) => r.id === "red-3")
          .position.slice(0, 2),
        [3, 2],
      );
      const roster = (s) => s.robots.map((r) => [r.id, r.mode, r.active]);
      assert.deepEqual(roster(reset), roster(scene));
      const resume = { type: "setPaused", paused: false };
      await sim.send({ ...resume, matchEpoch: stepped.matchEpoch }, true);
      assert.equal((await scene3D()).paused, true);
      await sim.send({ ...resume, matchEpoch: reset.matchEpoch });
      await sim.send({ ...force, fx: 11 }, true);
      await sim.send(force);
      const running = await untilScene(
        sim,
        (s) => s.matchTime > 0 && s.ball.x > 0 && sourceRunning(s),
        t.signal,
      );
      assert.ok(running.simTime > reset.simTime);
      assert.equal(
        sim.containerId(),
        container,
        "world edits must not replace the simulator",
      );
    } finally {
      await sim.stop();
    }
  },
);
