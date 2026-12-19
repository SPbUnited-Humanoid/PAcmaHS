// Real Docker acceptance test. Run separately from the no-Docker unit suite:
// PACMAHS_SIM_IMAGE=pacmahs-k1:sim node --test sim/k1/world.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { channels } from "./cdr.mjs";
import { launchController, supervise } from "./controllers.mjs";

function launch(t, match = { format: "solo", working: "one" }) {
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
        PACMAHS_SIM_MATCH: JSON.stringify(match),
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
  "Only the owned MuJoCo robot accepts guarded body-mode transitions",
  { timeout: 60000 },
  async (t) => {
    const { child, name, lines, closed } = launch(t);
    assert.equal((await lines.next()).value, "K1-SIM " + name);
    let id = 0;
    async function send(request, expectedError) {
      child.stdin.write(JSON.stringify({ id: ++id, request }) + "\n");
      const { value } = await lines.next();
      assert.ok(value, "K1 simulator closed before replying");
      const result = JSON.parse(value);
      assert.equal(result.kind, "pacmahs-sim-response");
      assert.equal(result.id, id);
      if (expectedError) {
        assert.match(result.error ?? "", expectedError);
        assert.equal(result.snapshot, undefined);
        return;
      }
      assert.ok(result.snapshot, result.error);
      return result.snapshot;
    }
    const coords = (robot) => [robot.x, robot.y];
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const initial = await send({ type: "setPaused", paused: true });
    const read = async () => (await send({ type: "snapshot" })).robots[0];
    const actor = initial.robots[0];
    assert.equal(actor.bodyMode, "WALK");
    assert.equal(actor.bodyModeRevision, 0);
    let revision = actor.bodyModeRevision;
    const request = (mode, extra = {}) => ({
      type: "setBodyMode",
      id: actor.id,
      mode,
      matchEpoch: initial.matchEpoch,
      expectedGeneration: actor.generation,
      expectedBodyModeRevision: revision,
      ...extra,
    });
    let currentMode = actor.bodyMode;
    async function set(mode) {
      await send(request(mode));
      // Never use the response to the edit as the source of truth.
      const current = await read();
      assert.equal(current.bodyMode, mode);
      assert.equal(
        current.bodyModeRevision,
        revision + Number(mode !== currentMode),
      );
      revision = current.bodyModeRevision;
      currentMode = mode;
    }
    await send(
      {
        type: "setBodyMode",
        id: actor.id,
        mode: "PREP",
        expectedBodyModeRevision: 0,
      },
      /require/,
    );
    await send(
      request("PREP", { matchEpoch: initial.matchEpoch + 1 }),
      /match changed/,
    );
    await send(
      request("PREP", { expectedGeneration: actor.generation + 1 }),
      /robot changed/,
    );
    await send(request("CUSTOM"), /Unsupported/);
    await set("WALK");
    await set("PREP");
    await send(
      request("WALK", { expectedBodyModeRevision: 0 }),
      /mode changed/,
    );
    await set("PREP");
    await set("WALK");
    await set("DAMP");
    await set("DAMP");
    await send(request("WALK"), /not allowed/);
    assert.equal((await read()).bodyMode, "DAMP");
    await set("PREP");
    await set("DAMP");
    assert.equal((await read()).generation, actor.generation);
    const added = await send({ type: "addRobot", team: "red", mode: "static" });
    const staticRobot = added.robots.find((robot) => robot.mode === "static");
    assert.equal(staticRobot.bodyMode, undefined);
    await send(
      request("PREP", {
        id: staticRobot.id,
        expectedGeneration: staticRobot.generation,
      }),
      /working/,
    );

    await send({ type: "setPaused", paused: false });
    async function waitModel(seconds) {
      const first = await send({ type: "snapshot" });
      let current = first;
      for (
        let tries = 0;
        current.simTime - first.simTime < seconds && tries < 150;
        tries++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        current = await send({ type: "snapshot" });
      }
      assert.ok(
        current.simTime - first.simTime >= seconds,
        "simulation clock stalled",
      );
      return current.robots[0];
    }
    const dampFrom = coords(await read());
    assert.ok(
      distance(dampFrom, coords(await waitModel(0.7))) < 0.2,
      "DAMP blocks chase velocity",
    );
    await set("PREP");
    const prepFrom = coords(await read());
    assert.ok(
      distance(prepFrom, coords(await waitModel(0.7))) < 0.2,
      "PREP blocks chase velocity",
    );
    await set("WALK");
    assert.ok(
      distance(prepFrom, coords(await waitModel(1.7))) > 0.25,
      "WALK accepts fresh chase velocity",
    );
    await send({ type: "resetMatch" });
    await send(request("DAMP"), /match changed/);
    child.stdin.end();
    assert.equal((await closed)[0], 0);
  },
);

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
      const { robots } = result.snapshot;
      assert.equal(
        robots.filter((r) => r.active).length,
        1,
        "exactly one telemetry source",
      );
      for (const robot of robots) {
        assert.match(robot.id, /^(blue|red)-[1-3]$/);
        assert.equal(robot.id.split("-")[0], robot.team);
        assert.equal(typeof robot.fallen, "boolean");
        if (robot.mode === "static") assert.equal(robot.codeStatus, "inactive");
        else
          assert.ok(
            ["starting", "running", "delayed"].includes(robot.codeStatus),
            JSON.stringify(robot),
          );
      }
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
    let announced;
    async function nextFrame() {
      const seen = new Set();
      while (true) {
        const {
          value: [packet, binary],
        } = await packets.next();
        if (!binary) {
          const message = JSON.parse(packet);
          const source = message.source;
          assert.match(source?.id, /^(blue|red)-[1-3]$/);
          assert.ok(
            Number.isSafeInteger(source.epoch) &&
              source.epoch > (announced?.epoch ?? 0),
          );
          assert.deepEqual(
            message,
            {
              op: "pacmahsSource",
              source: { id: source.id, epoch: source.epoch },
            },
            "additional world data leaked onto telemetry channel",
          );
          seen.clear();
          announced = source;
          continue;
        }
        assert.ok(announced, "the player marker must precede telemetry");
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
    assert.deepEqual(announced, initial.telemetrySource);
    assert.deepEqual(initial.field, { length: 14, width: 9 });
    assert.deepEqual(initial.robotCount, { min: 1, max: 6 });
    assert.deepEqual(
      initial.presets.map((p) => p.id),
      ["kickoff", "defense", "attack", "blue-attack"],
    );
    assert.equal(initial.robots.length, 1);
    near(initial.ball, 0, 0);
    const solo = initial.robots[0];
    assert.equal(solo.id, "blue-1");
    assert.equal(solo.mode, "active");
    const startClock = clock;
    while (clock - startClock < 2200000000n) await nextFrame();
    const moving = (await send({ type: "snapshot" })).robots[0];
    assert.equal(moving.codeStatus, "running");
    assert.ok(
      moving.x - solo.x > 0.15,
      "active player did not approach the ball",
    );
    t.diagnostic("Active K1 advanced " + (moving.x - solo.x).toFixed(2) + " m");
    await send({ type: "setRobotMode", id: solo.id, mode: "static" });
    await send({ type: "resetRobot", id: solo.id });
    // Occupy blue-2's normal spawn. Adding another K1 needs a clear alternative.
    await send({ type: "moveRobot", id: solo.id, x: -3, y: 2 });
    await send({ type: "moveBall", x: 1, y: -1 });
    async function add(team) {
      const start = performance.now();
      const result = await send({ type: "addRobot", team, mode: "static" });
      assert.ok(
        performance.now() - start < 3000,
        "Roster edit exceeded the command deadline",
      );
      return result;
    }
    const ids = ["blue-1", "blue-2", "blue-3", "red-1", "red-2", "red-3"];
    const first = await add("blue");
    assert.ok(Math.hypot(first.robots[1].x + 3, first.robots[1].y - 2) > 0.59);
    await add("blue");
    await add("red");
    await add("red");
    const team = await add("red");
    assert.deepEqual(
      team.robots.map((r) => r.id),
      ids,
    );
    assert.ok(team.robots.every((r) => r.codeStatus === "inactive"));
    near(team.ball, 1, -1);
    await send({ type: "removeRobot", id: "red-2" });
    await send({ type: "resetRobot", id: "red-2" }, true);
    const readded = await add("red");
    assert.notEqual(team.robots[4].generation, readded.robots[4].generation);
    await nextFrame();
    t.diagnostic("Maximum inter-frame gap: " + Math.round(maxGap) + " ms");
    assert.ok(
      maxGap > 0 && maxGap < 3000,
      "Camera stalled during roster changes",
    );
    await send({ type: "moveRobot", id: "red-3", x: 2, y: 2 });
    await send({ type: "resetRobot", id: "red-3" });
    const settledAt = clock;
    while (clock - settledAt < 1200000000n) await nextFrame();
    const latest = await send({ type: "snapshot" });
    assert.ok(
      Math.hypot(latest.robots[5].x - 2, latest.robots[5].y - 2) < 0.08,
      "static player drift exceeded settling tolerance",
    );
    near(latest.ball, 1, -1);
    for (const invalid of [
      { type: "addRobot", team: "blue", mode: "active" },
      { type: "addRobot", team: "red", mode: "active" },
      { type: "setRobotMode", id: "blue-1", mode: "execute" },
      { type: "configureMatch", format: "teams", working: "unknown" },
      { type: "moveRobot", id: "blue-1", x: 6.8, y: 0 },
      { type: "moveRobot", id: "blue-1", x: 2, y: 2 },
      { type: "moveRobot", id: "blue-1", x: 1, y: -1 },
      { type: "moveBall", x: 0, y: 4.5 },
      { type: "setTiming", cameraFps: 100, speedPercent: 100 },
      { type: "setTiming", cameraFps: 15, speedPercent: 0 },
      { type: "moveBall", x: 2, y: 2 },
      { type: "moveBall", x: "3", y: 0 },
      { type: "resetRobot", id: "red-4" },
      { type: "applyPreset", id: "missing" },
      { type: "toppleRobot", id: "blue-1" },
      { type: "pacmahs-sim-control", id: "blue-1" },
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
    const all = await send({
      type: "configureMatch",
      format: "teams",
      working: "all",
    });
    assert.equal(all.robots.length, 6);
    await send({ type: "setPaused", paused: true });
    const blueAttack = await send({ type: "applyPreset", id: "blue-attack" });
    assert.deepEqual(blueAttack.presets.at(-1), {
      id: "blue-attack",
      label: "Атака синих",
    });
    near(blueAttack.ball, 0.06, 0);
    for (const [id, x, y, facing] of [
      ["blue-1", -0.75, 0, 1],
      ["blue-2", -1.75, 1.6, 1],
      ["blue-3", -6.45, 0, 1],
      ["red-1", 3, -0.6, -1],
      ["red-2", 3.6, 1.6, -1],
      ["red-3", 6.45, 0, -1],
    ]) {
      const player = blueAttack.robots.find((robot) => robot.id === id);
      near(player, x, y);
      assert.ok(Math.abs(Math.cos(player.yaw) - facing) < 0.001);
    }
    await send({ type: "applyPreset", id: "kickoff" });
    await send({ type: "setPaused", paused: false });
    const rosterClock = clock;
    let active;
    do {
      await nextFrame();
      active = await send({ type: "snapshot" });
    } while (
      active.robots.some((r) => r.codeStatus !== "running") &&
      clock - rosterClock < 3000000000n
    );
    assert.ok(active.robots.every((r) => r.codeStatus === "running"));
    await send({ type: "removeRobot", id: "blue-1" });
    for (const id of ids.slice(1, -1)) await send({ type: "removeRobot", id });
    await send({ type: "removeRobot", id: "red-3" }, true);
    const remaining = await send({
      type: "setRobotMode",
      id: "red-3",
      mode: "static",
    });
    assert.deepEqual(
      remaining.robots.map((r) => r.id),
      ["red-3"],
    );
    await send({ type: "moveBall", x: 0, y: 0 });
    do {
      await nextFrame();
    } while (announced.id !== "red-3");
    assert.deepEqual(announced, remaining.telemetrySource);
    const tuned = await send({
      type: "setTiming",
      cameraFps: 30,
      speedPercent: 50,
    });
    assert.equal(tuned.timing.cameraFps, 30);
    assert.equal(tuned.timing.speedPercent, 50);
    // Drain in-flight packets and let the measured wall-clock window settle.
    const appliedAt = clock;
    while (clock - appliedAt < 400000000n) await nextFrame();
    const frameOrigin = clock;
    for (let count = 0; count < 30; count++) {
      const previousFrame = clock;
      await nextFrame();
      assert.ok(
        clock - previousFrame <= 40000000n,
        "a scheduled camera frame was skipped",
      );
    }
    assert.equal(clock - frameOrigin, 1000000000n);
    const metrics = (await send({ type: "snapshot" })).timing;
    assert.ok(metrics.actualFps > 0 && metrics.actualFactor > 0);
    assert.ok(metrics.actualFactor < 0.6, "configured half speed");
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

test(
  "Startup EOF accepts only the launcher's own fallback SIGTERM",
  { skip: process.platform === "win32", timeout: 15000 },
  (t) => {
    // A private stand-in for the Docker CLI makes slow startup deterministic.
    // No ready line, no container identity, and EOF arrives immediately.
    const dir = mkdtempSync(join(tmpdir(), "pacmahs-sim-eof-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    function run(program) {
      writeFileSync(
        join(dir, "docker"),
        "#!/usr/bin/env node\n" + program + "\n",
        {
          mode: 0o700,
        },
      );
      return spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./run.mjs", import.meta.url)), "--control"],
        {
          env: { ...process.env, PATH: dir + ":" + process.env.PATH },
          input: "",
          encoding: "utf8",
          timeout: 8000,
        },
      );
    }

    const stopped = run("setTimeout(() => process.exit(42), 5000);");
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(stopped.stdout, "");
    const unexpected = run('process.kill(process.pid, "SIGTERM");');
    assert.equal(unexpected.status, 1, unexpected.stderr);
    assert.match(unexpected.stderr, /NUSim exited: SIGTERM/);
    const failed = run("process.exit(42);");
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /NUSim exited: 42/);
  },
);

test(
  "a controller slower than 25 Hz still moves its own K1 in MuJoCo",
  { timeout: 30000 },
  async (t) => {
    const child = spawn(
      "docker",
      [
        "run",
        "--pull=never",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--rm",
        "--init",
        "-i",
        process.env.PACMAHS_SIM_IMAGE ?? "pacmahs-k1:sim",
        "--control",
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const done = once(child, "close");
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    const workers = supervise(send, {
      launch(id) {
        const proc = launchController();
        const deliver = proc.send.bind(proc);
        if (id === "blue-1")
          proc.send = (msg, cb) => {
            if (msg.tick < 50) return deliver(msg, cb);
            setTimeout(() => {
              if (proc.connected) deliver(msg, cb);
            }, 60);
          };
        return proc;
      },
    });
    t.after(async () => {
      await workers.stop();
      child.stdin.end();
      await done;
    });
    let active = false,
      before;
    for await (const line of createInterface({ input: child.stdout })) {
      const data = JSON.parse(line);
      if (data.kind === "pacmahs-sim-ready")
        send({
          id: 1,
          request: { type: "configureMatch", format: "duel", working: "all" },
        });
      if (data.kind === "pacmahs-sim-response") {
        assert.ok(data.snapshot);
        active = true;
      }
      if (data.kind !== "pacmahs-sim-tick" || !active) continue;
      workers.tick(data);
      if (data.tick === 110) before = data.robots;
      if (data.tick === 180) {
        for (const robot of data.robots) {
          const dx = robot.x - before.find((r) => r.id === robot.id).x;
          t.diagnostic(robot.id + " displacement " + dx + " m");
          assert.ok(
            (robot.id === "blue-1" ? dx : -dx) > 0.12,
            robot.id + " displacement " + dx + " m",
          );
        }
        return;
      }
    }
    assert.fail("match ended early");
  },
);
