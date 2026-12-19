import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { bridge } from "./bridge.mjs";

const {
  PACMAHS_SIM_NAME: name,
  PACMAHS_SIM_IMAGE: physicsImage,
  PACMAHS_ROBOT_IMAGE_ID: snapshotImage,
} = process.env;
if (
  !/^pacmahs-sim-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name) ||
  !/^pacmahs-k1:desktop-control-v\d+$/.test(physicsImage) ||
  !/^sha256:[a-f0-9]{64}$/.test(snapshotImage)
)
  throw new Error("Invalid K1 snapshot session");

const server = await bridge({ camera: true });
const children = [];
let stopping = false,
  started = false,
  announced = false;
let startTimeout;
let latest,
  writing = false;

const docker = promisify(execFile);

async function removeOwned(id) {
  const { stdout } = await docker(
    "docker",
    [
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      "label=io.pacmahs.sim-session=" + id,
    ],
    { timeout: 1800, windowsHide: true },
  );
  const cid = stdout.trim();
  if (!cid) return;
  if (!/^[a-f0-9]{64}$/.test(cid))
    throw new Error("Unconfirmed snapshot container ownership");
  await docker("docker", ["rm", "-f", cid], {
    timeout: 1800,
    windowsHide: true,
  }).catch(() => undefined); // --rm can win the race with a graceful exit.
}

async function stopChild({ child, id, closed }) {
  child.stdin.end();
  await Promise.race([closed, delay(250)]);
  try {
    await removeOwned(id);
    await Promise.race([closed, delay(300)]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    // A daemon request in flight during cancellation may have landed late.
    await Promise.race([closed, delay(300)]);
    await removeOwned(id);
  }
}

function finish(error) {
  if (stopping) return;
  stopping = true;
  clearTimeout(startTimeout);
  if (error) {
    console.error("K1 snapshot:", error);
    process.exitCode = 1;
  }
  server.close();
  process.stdin.pause();
  void Promise.allSettled(children.map(stopChild)).then((results) => {
    for (const result of results) {
      if (result.status === "rejected") {
        console.error("K1 snapshot cleanup:", result.reason.message);
        process.exitCode = 1;
      }
    }
  });
}

function container(suffix, image, args) {
  const id = name + suffix;
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--init",
      "-i",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:rw,size=64m",
      "--name",
      id,
      "--label",
      "io.pacmahs.sim-session=" + id,
      image,
      ...args,
    ],
    {
      stdio: ["pipe", "pipe", suffix ? "inherit" : "ignore"],
      windowsHide: true,
    },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  children.push({ child, id, closed });
  child.on("error", finish);
  child.stdin.on("error", finish);
  child.on("close", (code) => finish(`${id} exited (${code})`));
  return child;
}

process.stdin.on("end", () => finish());
process.stdin.on("error", finish);
process.stdout.on("error", finish);
process.stdin.resume();
process.on("SIGTERM", () => finish());
process.on("SIGINT", () => finish());
startTimeout = setTimeout(
  () => finish("No camera data before startup deadline"),
  38_000,
);

const soccer = container("-soccer", snapshotImage, ["--loop"]);
let physics;
function flush() {
  if (stopping || writing || !latest) return;
  const sample = latest;
  latest = null;
  writing = true;
  soccer.stdin.write(
    JSON.stringify({ phase: "play", sample }) + "\n",
    (error) => {
      writing = false;
      if (error) finish(error);
      else flush();
    },
  );
}

function startPhysics() {
  physics = container("", physicsImage, ["--camera", "--loop"]);
  const lines = createInterface({ input: physics.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (stopping) return;
    try {
      const sample = JSON.parse(line);
      latest = sample;
      flush();
      server.publish(sample);
      if (!announced && sample.jpeg) {
        announced = true;
        clearTimeout(startTimeout);
        process.stdout.write("K1-SIM " + name + "\n");
      }
    } catch (error) {
      finish(error);
    }
  });
}

createInterface({ input: soccer.stdout, crlfDelay: Infinity }).on(
  "line",
  (line) => {
    if (stopping || !line.startsWith("K1-LOOP ")) return;
    try {
      const message = JSON.parse(line.slice(8));
      if (message.ready === true && !started) {
        started = true;
        startPhysics();
      }
      const move = message.move;
      if (
        physics &&
        Array.isArray(move) &&
        move.length === 3 &&
        move.every(Number.isFinite) &&
        !physics.stdin.writableNeedDrain
      )
        physics.stdin.write(JSON.stringify(move) + "\n");
    } catch (error) {
      finish(error);
    }
  },
);
