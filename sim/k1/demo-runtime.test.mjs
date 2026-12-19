import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";
import test from "node:test";
import { demoRuntime, localDockerHost } from "./demo-runtime.mjs";

const session = "60a5edf6-1f91-4873-90c3-f5ef759ac5e8";
const target = {
  sessionId: session,
  matchEpoch: 0,
  playerId: "blue-1",
  generation: 1,
};
const sha = "a".repeat(40);
const robot = (values = {}) => ({
  id: "blue-1",
  team: "blue",
  mode: "active",
  generation: 1,
  x: -0.75,
  y: 0,
  yaw: 0,
  ...values,
});
const sample = { ns: 100, odom: [0, 0, 0] };

function fixture(claim) {
  const commands = [];
  const controls = [];
  const actor = new EventEmitter();
  actor.stdin = new PassThrough();
  actor.stdin.resume();
  actor.stdout = new PassThrough();
  actor.stdin.on("finish", () => actor.emit("close"));
  const runtime = demoRuntime({
    session,
    name: "test",
    requestWorld: (_, receive) => {
      commands.push(receive);
      return receive && claim ? claim : Promise.resolve();
    },
    sendControl: (message) => controls.push(message),
    dockerCall: async ([group]) =>
      group === "container"
        ? ""
        : "sha256:" + "b".repeat(64) + " desktop-robocup-v2 " + sha,
    spawnActor: () => actor,
    nonce: () => "1c7d27ae-e599-4475-b95a-6c0943603526",
  });
  runtime.snapshot({ matchEpoch: 0, robots: [robot()] });
  return { runtime, actor, commands, controls };
}

test("only pinned virtual slot, current incarnation and bounded commands; no auto-resume", async () => {
  const { runtime, actor, commands, controls } = fixture();
  const status = () => runtime.call({ type: "demoStatus", target });
  assert.equal(status().phase, "stopped");
  const started = runtime.call({
    type: "demoStart",
    target,
    sha,
    source: "/tmp/prepared",
  });
  assert.equal(started.phase, "starting");
  assert.throws(() =>
    runtime.call({ type: "demoStart", target, sha, source: "/tmp/prepared" }),
  );
  assert.throws(() =>
    runtime.call({ type: "demoStatus", target: { ...target, generation: 2 } }),
  );
  await setImmediate();
  actor.stdout.write(
    "DEMO " + JSON.stringify({ ready: true, odomFactor: 0.8 }) + "\n",
  );
  assert.equal(status().phase, "running");
  const data = once(actor.stdin, "data");
  runtime.samples({
    matchEpoch: 0,
    matchTime: 1,
    tick: 20,
    robots: [{ id: "blue-1", generation: 1, fallen: false, sample }],
  });
  assert.deepEqual(JSON.parse((await data)[0]).sample.odom, [-0.9375, 0, 0]);
  actor.stdout.write('DEMO {"ns":99,"move":[0.4,0,0]}\n');
  actor.stdout.write('DEMO {"ns":100,"move":[0.4,0,0],"head":[0.4,0.2]}\n');
  assert.deepEqual(
    controls.map((x) => x.kind),
    ["pacmahs-sim-demo-head-position"],
  );
  await setImmediate();
  runtime.samples({
    matchEpoch: 0,
    matchTime: 3.2,
    tick: 30,
    robots: [
      {
        id: "blue-1",
        generation: 1,
        fallen: false,
        sample: { ...sample, ns: 110 },
      },
    ],
  });
  actor.stdout.write('DEMO {"ns":110,"move":[0.4,0,0]}\n');
  assert.deepEqual(controls.at(-1), {
    kind: "pacmahs-sim-demo-control",
    id: "blue-1",
    generation: 1,
    tick: 30,
    codeStatus: "running",
    vx: 0.4,
    vy: 0,
    vyaw: 0,
  });
  assert.throws(() =>
    runtime.call({ type: "demoStop", target, runId: "different" }),
  );
  assert.equal(
    runtime.call({ type: "demoStop", target, runId: started.runId }).phase,
    "stopping",
  );
  await setImmediate();
  assert.equal(status().phase, "stopped");
  assert.deepEqual(commands, [true, false]);
  assert(runtime.owns("blue-1"));
  runtime.roster([robot({ generation: 2 })]);
  assert.throws(status);
  assert(!runtime.owns("blue-1"));
  await runtime.stop();
});

test("cancel pending claim before reassigning the same virtual slot", async () => {
  let release;
  const { runtime, commands } = fixture(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const args = { type: "demoStart", target, sha, source: "/tmp/prepared" };
  const { runId } = runtime.call(args);
  runtime.call({ type: "demoStop", target, runId });
  assert.throws(() => runtime.call(args));
  assert.deepEqual(commands, [true]);
  release();
  await setImmediate();
  assert.deepEqual(commands, [true, false]);
  assert.equal(runtime.call({ type: "demoStatus", target }).phase, "stopped");
  await runtime.stop();
});

test("do not send a private prepared source to remote Docker", () => {
  assert(localDockerHost({ DOCKER_HOST: "unix:///var/run/docker.sock" }));
  assert(localDockerHost({ DOCKER_HOST: "npipe:////./pipe/docker_engine" }));
  for (const DOCKER_HOST of [
    undefined,
    "tcp://127.0.0.1:2376",
    "ssh://someone@host",
  ]) {
    assert(!localDockerHost({ DOCKER_HOST }));
  }
  assert(
    !localDockerHost({
      DOCKER_HOST: "unix:///var/run/docker.sock",
      DOCKER_CONTEXT: "other",
    }),
  );
});
