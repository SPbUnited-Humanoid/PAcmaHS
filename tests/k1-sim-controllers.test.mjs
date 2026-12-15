import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { launchController, supervise } from "../sim/k1/controllers.mjs";

const blue = {
  id: "blue-1",
  team: "blue",
  generation: 1,
  x: -2,
  y: 0,
  yaw: 0,
  fallen: false,
  mode: "active",
};
const red = {
  ...blue,
  id: "red-1",
  team: "red",
  generation: 2,
  x: 2,
  yaw: Math.PI,
};
const spare = { ...blue, id: "blue-2", generation: 3, mode: "static" };
const frame = (tick, robots = [blue, red, spare]) => ({
  tick,
  simTime: tick * 0.02,
  robots,
  ball: { x: 0, y: 0 },
});
const stopped = (packet) =>
  assert.deepEqual([packet.vx, packet.vy, packet.vyaw], [0, 0, 0]);

async function until(ready) {
  const deadline = performance.now() + 4000;
  while (!ready()) {
    assert.ok(
      performance.now() < deadline,
      "no controller event before deadline",
    );
    await sleep(5);
  }
}

test(
  "active players run separate processes on a common simulation clock; crash stops only its own player",
  { timeout: 15000 },
  async (t) => {
    const children = [],
      packets = [],
      replies = [];
    const workers = supervise((msg) => packets.push(msg), {
      launch(id) {
        const child = launchController();
        child.on("message", (reply) => replies.push(reply));
        children.push({ id, child });
        return child;
      },
      timeout: 4000,
    });
    t.after(() => workers.stop());
    const status = () =>
      workers.snapshot(frame(1)).robots.map((r) => r.codeStatus);
    workers.tick(frame(2));
    assert.deepEqual(
      children.map((c) => c.id),
      [blue.id, red.id],
    );
    assert.equal(new Set(children.map((c) => c.child.pid)).size, 2);
    assert.deepEqual(status(), ["starting", "starting", "inactive"]);
    await until(() => replies.length === 2);
    assert.deepEqual(status(), ["running", "running", "inactive"]);
    // Do not advance just because wall time passes.
    await sleep(50);
    assert.equal(replies.length, 2);
    workers.tick(frame(4));
    await until(() => replies.length === 4);
    for (const reply of replies.slice(2)) {
      assert.equal(reply.tick, 4);
      assert.equal(reply.simTime, 0.08);
      assert.equal(reply.vx, 0.032);
    }
    const dead = children[0].child;
    dead.kill("SIGKILL");
    await until(() => status()[0] === "crashed");
    assert.deepEqual(status(), ["crashed", "running", "inactive"]);
    assert.equal(packets.at(-1).codeStatus, "crashed");
    assert.equal(packets.at(-1).id, blue.id);
    stopped(packets.at(-1));
    workers.tick(frame(6));
    await until(() => replies.some((r) => r.tick === 6 && r.id === red.id));
    assert.ok(packets.find((p) => p.id === red.id && p.tick === 6).vx > 0);
    assert.equal(children.length, 2);
    const moved = { ...blue, generation: 4 };
    workers.tick(frame(8, [moved, red]));
    assert.equal(
      workers.snapshot(frame(8, [moved, red])).robots[0].codeStatus,
      "crashed",
    );
    assert.equal(
      children.length,
      2,
      "relocation must not restart crashed code",
    );
    workers.snapshot(frame(9, [{ ...moved, mode: "static" }, red]));
    const next = { ...blue, generation: 5 };
    workers.tick(frame(10, [next, red]));
    await until(() => replies.some((r) => r.tick === 10 && r.id === blue.id));
    assert.equal(children.length, 3);
    assert.notEqual(children.at(-1).child.pid, dead.pid);
    workers.snapshot(frame(11, [spare]));
    await until(() =>
      children.every(
        ({ child }) => child.exitCode !== null || child.signalCode !== null,
      ),
    );
    workers.tick(frame(12, [spare]));
    assert.equal(children.length, 3);
    await workers.stop();
  },
);

function stub(t, timeout = 500) {
  const messages = [],
    controls = [];
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    send(msg) {
      messages.push(msg);
    },
    kill() {
      this.exitCode = 0;
      this.emit("exit", 0);
    },
  });
  const workers = supervise((packet) => controls.push(packet), {
    launch: () => child,
    timeout,
  });
  t.after(() => workers.stop());
  function answer(msg, patch = {}) {
    child.emit("message", {
      id: msg.robot.id,
      generation: msg.robot.generation,
      tick: msg.tick,
      simTime: msg.simTime,
      vx: 0.4,
      vy: 0,
      vyaw: 0,
      ...patch,
    });
  }
  return { child, messages, controls, workers, answer };
}

test("slow IPC retains only the latest observation, discards pre-reset replies, and suppresses movement on a fall", (t) => {
  const { messages, controls, workers, answer } = stub(t);
  workers.tick(frame(2, [blue]));
  const reset = { ...blue, generation: 4 };
  for (let tick = 4; tick <= 40; tick += 2) workers.tick(frame(tick, [reset]));
  workers.tick(frame(2, [blue]));
  assert.equal(messages.length, 1);
  assert.deepEqual(Object.keys(messages[0]).sort(), [
    "ball",
    "robot",
    "simTime",
    "tick",
  ]);
  answer(messages[0]);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].tick, 40);
  assert.equal(messages[1].robot.generation, 4);
  assert.ok(controls.every((p) => p.vx === 0));
  answer(messages[1]);
  assert.equal(controls.at(-1).vx, 0.4);
  workers.tick(frame(42, [{ ...reset, fallen: true }]));
  stopped(controls.at(-1));
  answer(messages[2]);
  stopped(controls.at(-1));
});

test("wrong identity, wrong time, replay, and invalid speed fail closed", (t) => {
  for (const forged of [
    { id: red.id },
    { generation: 2 },
    { simTime: 0.5 },
    { tick: 1 },
    { vx: 42 },
    { vyaw: NaN },
  ]) {
    const { workers, controls, messages, answer } = stub(t);
    workers.tick(frame(2, [blue]));
    answer(messages[0], forged);
    assert.equal(controls.at(-1).codeStatus, "crashed");
    stopped(controls.at(-1));
  }
});

test("a hung child trips the watchdog without another tick and is not restarted", async (t) => {
  const { workers, controls, child, messages } = stub(t, 25);
  const exited = once(child, "exit");
  workers.tick(frame(2, [blue]));
  await exited;
  assert.equal(controls.at(-1).codeStatus, "crashed");
  stopped(controls.at(-1));
  workers.tick(frame(4, [blue]));
  assert.equal(messages.length, 1);
});

test("shutdown joins active processes and ignores subsequent ticks", async (t) => {
  let child;
  const workers = supervise(() => {}, {
    launch() {
      child = launchController();
      return child;
    },
  });
  t.after(() => workers.stop());
  workers.tick(frame(2, [blue]));
  await once(child, "message");
  await workers.stop();
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  const first = child;
  workers.tick(frame(4, [blue]));
  assert.equal(child, first);
});

test("bounded lag keeps the original observation clock and reports a stalled player", (t) => {
  const { workers, controls, messages, answer } = stub(t);
  const tick = (n) => workers.tick(frame(n, [blue]));
  const status = () => workers.snapshot(frame(1, [blue])).robots[0].codeStatus;
  tick(2);
  for (let n = 4; n <= 52; n += 2) {
    tick(n);
    const sent = messages.at(-1);
    answer(sent);
    assert.equal(controls.at(-1).tick, n - 2);
    assert.equal(controls.at(-1).vx, 0.4);
  }
  assert.equal(status(), "running");
  const before = controls.length;
  for (let n = 54; n <= 72; n += 2) tick(n);
  assert.equal(status(), "delayed");
  answer(messages.at(-1));
  assert.equal(controls.length, before);
  answer(messages.at(-1));
  assert.equal(controls.at(-1).tick, 72);
  assert.equal(status(), "running");
});

test("even a timely reply cannot move a robot across a fall or a new generation", (t) => {
  const { workers, controls, messages, answer } = stub(t);
  workers.tick(frame(2, [blue]));
  workers.tick(frame(4, [{ ...blue, fallen: true }]));
  workers.tick(frame(6, [blue]));
  answer(messages[0]);
  assert.ok(controls.every((p) => p.vx === 0));
  workers.tick(frame(8, [{ ...blue, generation: 7 }]));
  answer(messages[1]);
  assert.ok(controls.every((p) => p.vx === 0));
  answer(messages[2]);
  assert.equal(controls.at(-1).generation, 7);
  assert.equal(controls.at(-1).vx, 0.4);
});

test("a full match reset retires even crashed controller slots and relaunches the same roster", async (t) => {
  const children = [];
  const workers = supervise(() => {}, {
    launch() {
      const child = launchController();
      children.push(child);
      return child;
    },
  });
  t.after(() => workers.stop());
  const status = (epoch, generation = blue.generation) =>
    workers.snapshot({ matchEpoch: epoch, robots: [{ ...blue, generation }] })
      .robots[0].codeStatus;
  status(0);
  workers.tick(frame(2, [blue]));
  await until(() => status(0) === "running");
  const old = children[0];
  old.kill("SIGKILL");
  await until(() => status(0) === "crashed");
  assert.equal(status(1, 7), "starting");
  for (let tick = 4; tick <= 30; tick += 2) {
    workers.tick(frame(tick, [{ ...blue, generation: 7 }]));
    if (children.length === 2) break;
    await sleep(5);
  }
  await until(() => status(1, 7) === "running");
  assert.equal(children.length, 2);
  assert.notEqual(children[1].pid, old.pid);
});
