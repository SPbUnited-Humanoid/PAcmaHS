/** Local smoke using the same managed Node launcher as PAcmaHS. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const [source, sha] = process.argv.slice(2);
assert(
  source && /^[a-f0-9]{40}$/.test(sha ?? ""),
  "Supply source path and exact commit",
);
const sessionId = randomUUID();
const name = "pacmahs-sim-" + sessionId;
const sockets = [
  resolve(homedir(), ".docker/run/docker.sock"),
  "/var/run/docker.sock",
];
const dockerHost =
  process.platform === "win32"
    ? "npipe:////./pipe/docker_engine"
    : "unix://" + (sockets.find(existsSync) ?? sockets[1]);
const dockerEnv = {
  ...process.env,
  DOCKER_HOST: dockerHost,
  DOCKER_CONTEXT: "",
};

const app = spawn(process.execPath, ["run.mjs", "--control", "--camera"], {
  cwd: dir,
  env: {
    ...dockerEnv,
    PACMAHS_SIM_NAME: name,
    PACMAHS_SIM_DIAGNOSTIC: "1",
    PACMAHS_SIM_IMAGE: "pacmahs-k1:desktop-control-v11",
    PACMAHS_SIM_MATCH: '{"format":"solo","working":"one"}',
  },
  stdio: ["pipe", "pipe", "inherit"],
});
const closed = new Promise((resolve) => app.once("close", resolve));
const pending = new Map();
let ready;
const started = new Promise((resolve) => {
  ready = resolve;
});
createInterface({ input: app.stdout }).on("line", (line) => {
  if (line === "K1-SIM " + name) return ready();
  if (!line.startsWith("{")) return;
  const event = JSON.parse(line);
  pending.get(event.id)?.(event);
});
async function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    closed.then((code) => {
      throw new Error("Simulator ended: " + code);
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
let counter = 0;
async function request(request, expectedError) {
  const id = ++counter;
  const reply = new Promise((resolve) => {
    pending.set(id, resolve);
    app.stdin.write(JSON.stringify({ id, request }) + "\n");
  });
  const result = await withTimeout(
    reply,
    5e3,
    "Timeout " + request.type,
  ).finally(() => pending.delete(id));
  if (expectedError) return assert.match(result.error, expectedError);
  assert(!result.error, result.error);
  return result.snapshot;
}
async function waitFor(fn, timeout, message) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const next = await fn();
    if (next) return next;
    await sleep(220);
  }
  throw new Error(message);
}
const getStatus = (target) => request({ type: "demoStatus", target });
const actor = name + "-demo-blue-1";
function headRelative(robot) {
  const [a, b, c, d] = robot.quaternion;
  const [e, f, g, h] = robot.links.Head_2.quaternion;
  // Conjugate of root world orientation times head world orientation.
  return [
    a * e + b * f + c * g + d * h,
    a * f - b * e - c * h + d * g,
    a * g + b * h - c * e - d * f,
    a * h - b * g + c * f - d * e,
  ];
}

try {
  await withTimeout(started, 45e3, "Simulator not ready");
  await request({ type: "setPaused", paused: true });
  const field = await request({ type: "applyPreset", id: "blue-attack" });
  const [robot] = field.robots;
  const [initial] = (await request({ type: "scene3dSnapshot" })).robots;
  const neutral = headRelative(initial);
  let peakHead = 0;

  const target = {
    sessionId,
    matchEpoch: field.matchEpoch,
    generation: robot.generation,
    playerId: robot.id,
  };
  assert.equal((await getStatus(target)).phase, "stopped");
  const args = { type: "demoStart", target, sha, source: resolve(source) };
  const launch = await request(args);
  assert.equal(launch.phase, "starting");
  await request(args, /уже есть активный запуск/);
  await request(
    {
      type: "demoStatus",
      target: { ...target, generation: target.generation + 1 },
    },
    /изменился/,
  );
  const completed = await waitFor(
    async () => {
      const status = await getStatus(target);
      if (status.phase === "failed") throw new Error(status.message);
      return status.phase === "running" ? status : null;
    },
    24 * 60e3,
    "Actor not ready",
  );
  assert.equal(completed.sha, sha);
  const container = execFileSync(
    "docker",
    [
      "inspect",
      "--format",
      "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}}",
      actor,
    ],
    { encoding: "utf8" },
  ).trim();
  assert.equal(container, "none true");
  await request({ type: "setSpeed", speed: 0.5 });
  await request({ type: "setPaused", paused: false });
  let lastPrint = -5;
  const moved = await waitFor(
    async () => {
      const world = await request({ type: "scene3dSnapshot" });
      const [frame] = world.robots;
      assert.equal(frame.generation, target.generation);
      const meters = Math.hypot(frame.x - robot.x, frame.y - robot.y);
      const head = headRelative(frame);
      const cosine = Math.abs(
        head.reduce((dot, v, i) => dot + v * neutral[i], 0),
      );
      peakHead = Math.max(peakHead, 2 * Math.acos(Math.min(1, cosine)));
      const { phase, message, diagnostics } = await getStatus(target);
      if (frame.codeStatus === "crashed" || phase === "failed")
        throw new Error(JSON.stringify({ phase, message, diagnostics }));
      if (world.matchTime - lastPrint >= 5) {
        lastPrint = world.matchTime;
        console.log("sample", {
          sec: world.matchTime,
          meters,
          peakHead,
          diagnostics,
        });
      }

      return world.matchTime > 3 &&
        meters > 0.06 &&
        peakHead > 0.2 &&
        diagnostics?.game === 3 &&
        diagnostics.detections > 0 &&
        diagnostics.lastMove > 0 &&
        diagnostics.lastHead > 0
        ? { meters, headRadians: peakHead, sec: world.matchTime, diagnostics }
        : null;
    },
    45e3,
    "Actor did not move the virtual model and its head",
  );
  console.log("RoboCup actor moved same world", moved);
  const stopped = await request({
    type: "demoStop",
    target,
    runId: launch.runId,
  });
  assert.equal(stopped.phase, "stopping");
  await waitFor(
    async () => (await getStatus(target)).phase === "stopped",
    15e3,
    "Actor did not stop",
  );
  assert.equal(
    (await request({ type: "snapshot" })).robots[0].codeStatus,
    "inactive",
  );
  assert.equal(
    execFileSync("docker", ["ps", "-aq", "--filter", "name=^/" + actor + "$"], {
      encoding: "utf8",
    }).trim(),
    "",
  );
  await request(
    { type: "demoStatus", target: { ...target, matchEpoch: 1 } },
    /изменился/,
  );
  console.log(
    "Confirmed actual app launcher, exact source revision, no fallback after stop and no leftover actor.",
  );
} finally {
  app.stdin.end();
  await Promise.race([closed, sleep(10e3).then(() => app.kill("SIGTERM"))]);
}
