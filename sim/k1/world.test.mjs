// Real Docker acceptance test. Run separately from the no-Docker unit suite:
// PACMAHS_SIM_IMAGE=pacmahs-k1:sim node --test sim/k1/world.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { channels } from "./cdr.mjs";

function launch(t) {
  const name = "pacmahs-sim-" + randomUUID();
  const directory = mkdtempSync(join(tmpdir(), "pacmahs-sim-test-"));
  const cidFile = join(directory, "container.id");
  const child = spawn(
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
        PACMAHS_SIM_CID_FILE: cidFile,
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const closed = once(child, "close");
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
    rmSync(directory, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  return { child, name, lines, closed, cidFile };
}

function near(point, x, y) {
  assert.ok(Math.hypot(point.x - x, point.y - y) < 0.01, JSON.stringify(point));
}

test(
  "Managed K1 field edits survive real physics steps without a second telemetry source",
  { timeout: 60000 },
  async (t) => {
    const { child, name, lines, closed, cidFile } = launch(t);
    assert.equal((await lines.next()).value, "K1-SIM " + name);
    const idFromDocker = readFileSync(cidFile, "utf8").trim();
    assert.match(idFromDocker, /^[0-9a-f]{64}$/);
    const label = execFileSync(
      "docker",
      [
        "inspect",
        "--format",
        '{{index .Config.Labels "io.pacmahs.sim-session"}}',
        idFromDocker,
      ],
      { encoding: "utf8", timeout: 5000 },
    ).trim();
    assert.equal(label, name);
    let id = 0;
    async function send(request, reject = false) {
      child.stdin.write(JSON.stringify({ id: ++id, request }) + "\n");
      const { value } = await lines.next();
      assert.ok(value, "K1 simulator closed before replying");
      const result = JSON.parse(value);
      assert.equal(result.kind, "pacmahs-sim-response");
      assert.equal(result.id, id);
      if (reject) {
        assert.ok(result.error);
        assert.equal(result.snapshot, undefined);
        return;
      }
      assert.ok(result.snapshot, result.error);
      assert.deepEqual(
        result.snapshot.robots.filter((r) => r.active).map((r) => r.id),
        ["1"],
      );
      return result.snapshot;
    }

    const client = new WebSocket("ws://127.0.0.1:8765/", "ros.websocket.v1");
    t.after(() => client.terminate());
    const packets = on(client, "message", {
      close: ["close"],
      signal: t.signal,
    });
    const {
      value: [advertisement],
    } = await packets.next();
    assert.deepEqual(JSON.parse(advertisement), { op: "advertise", channels });
    client.send(
      JSON.stringify({
        op: "subscribe",
        subscriptions: channels.map(({ id }) => ({ id, channelId: id })),
      }),
    );
    let lastImage,
      maxGap = 0;
    client.on("message", (packet, binary) => {
      if (!binary || packet.readUInt32LE(1) !== 14) return;
      const now = performance.now();
      if (lastImage !== undefined) maxGap = Math.max(maxGap, now - lastImage);
      lastImage = now;
    });
    let clock = 0n;
    async function nextFrame() {
      const seen = new Set();
      while (true) {
        const {
          value: [packet, binary],
        } = await packets.next();
        assert.equal(
          binary,
          true,
          "World coordinates leaked onto telemetry channel",
        );
        const channel = packet.readUInt32LE(1);
        const time = packet.readBigUInt64LE(5);
        assert.ok(time >= clock, "Simulation time went backwards");
        clock = time;
        seen.add(channel);
        if (channel === 14) {
          assert.deepEqual([...seen], [11, 12, 13, 14]);
          assert.equal(packet.subarray(-2).toString("hex"), "ffd9");
          return;
        }
      }
    }
    await nextFrame();
    const initial = await send({ type: "snapshot" });
    assert.deepEqual(initial.field, { length: 14, width: 9 });
    assert.deepEqual(initial.robotCount, { min: 1, max: 5 });
    assert.deepEqual(
      initial.presets.map((p) => p.id),
      ["kickoff", "defense", "attack"],
    );
    assert.equal(initial.robots.length, 1);
    near(initial.ball, 0, 0);
    // Occupy #2's normal spawn; adding another K1 must find a clear alternative.
    await send({ type: "moveRobot", id: "1", x: -3, y: 2 });
    await send({ type: "moveBall", x: 1, y: -1 });
    async function resize(from, count) {
      await nextFrame();
      const start = performance.now();
      const result = await send({ type: "setRobotCount", count });
      const ms = performance.now() - start;
      t.diagnostic(
        "Roster " + from + "→" + count + ": " + Math.round(ms) + " ms",
      );
      assert.ok(ms < 3000, "Roster edit exceeded the command deadline");
      assert.equal(result.robots.length, count);
      await nextFrame();
      return result;
    }
    const team = await resize(1, 5);
    assert.deepEqual(
      team.robots.map((r) => r.id),
      ["1", "2", "3", "4", "5"],
    );
    near(team.robots[0], -3, 2);
    near(team.ball, 1, -1);
    assert.ok(Math.hypot(team.robots[1].x + 3, team.robots[1].y - 2) > 0.59);
    await resize(5, 4);
    await send({ type: "resetRobot", id: "5" }, true);
    await resize(4, 5);
    t.diagnostic("Maximum inter-frame gap: " + Math.round(maxGap) + " ms");
    assert.ok(
      maxGap > 0 && maxGap < 3000,
      "Camera stalled during roster changes",
    );
    await send({ type: "moveRobot", id: "5", x: 2, y: 2 });
    await send({ type: "resetRobot", id: "5" });
    // Pass the old 2s scripted ball relocation while the user is in control.
    while (clock < 2400000000n) await nextFrame();
    const latest = await send({ type: "snapshot" });
    near(latest.robots[4], 2, 2);
    near(latest.ball, 1, -1);
    for (const invalid of [
      { type: "setRobotCount", count: 0 },
      { type: "setRobotCount", count: 6 },
      { type: "setRobotCount", count: 1.5 },
      { type: "moveRobot", id: "1", x: 6.8, y: 0 },
      { type: "moveRobot", id: "1", x: 2, y: 2 },
      { type: "moveRobot", id: "1", x: 1, y: -1 },
      { type: "moveBall", x: 0, y: 4.5 },
      { type: "moveBall", x: 2, y: 2 },
      { type: "moveBall", x: "3", y: 0 },
      { type: "resetRobot", id: "6" },
      { type: "applyPreset", id: "missing" },
      { type: "toppleRobot", id: "1" },
      { type: "publish" },
    ])
      await send(invalid, true);
    near((await send({ type: "snapshot" })).ball, 1, -1);
    for (const [id, ballX, robotX] of [
      ["defense", -2.7, -4],
      ["attack", 4, 2.6],
      ["kickoff", 0, -1.38],
    ]) {
      const placed = await send({ type: "applyPreset", id });
      near(placed.ball, ballX, 0);
      near(placed.robots[0], robotX, 0);
    }
    assert.equal(
      (await send({ type: "setRobotCount", count: 1 })).robots.length,
      1,
    );
    await send({ type: "resetRobot", id: "5" }, true);
    await nextFrame();
    const disconnected = once(client, "close");
    client.send(JSON.stringify({ type: "moveBall", x: 1, y: 1 }));
    assert.equal((await disconnected)[0], 1008);
    near((await send({ type: "snapshot" })).ball, 0, 0);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  },
);

test(
  "Parent EOF during startup does not leave a simulator running",
  { timeout: 20000 },
  async (t) => {
    const { child, closed, lines } = launch(t);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal((await lines.next()).done, true);
  },
);
