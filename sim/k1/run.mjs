import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { bridge } from "./bridge.mjs";
import { measure } from "./measure.mjs";
import { supervise } from "./controllers.mjs";
import { demoRuntime } from "./demo-runtime.mjs";

const measuring = process.argv[2] === "--measure" && process.argv.length === 3;
const args = measuring ? ["--camera", "--scenario"] : process.argv.slice(2);
if (args.some((arg) => !["--camera", "--scenario", "--control"].includes(arg)))
  throw new Error(
    "Usage: node sim/k1/run.mjs [--camera] [--scenario] [--control] | --measure",
  );
const camera = args.includes("--camera");
const managed = args.includes("--control");
const image =
  process.env.PACMAHS_SIM_IMAGE ||
  (managed ? "pacmahs-k1:desktop-control-v11" : "pacmahs-k1:sim");
if (!/^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(image))
  throw new Error("PACMAHS_SIM_IMAGE must name a tagged local image");
const name =
  (managed && process.env.PACMAHS_SIM_NAME) || "pacmahs-sim-" + randomUUID();
if (!/^pacmahs-sim-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name))
  throw new Error("Invalid managed K1 simulator name");
const cidFile = managed && process.env.PACMAHS_SIM_CID_FILE;
if (cidFile && !isAbsolute(cidFile))
  throw new Error("The K1 container ID path must be absolute");

function ownedContainer() {
  if (!cidFile) return name;
  try {
    const file = lstatSync(cidFile);
    if (!file.isFile() || file.size < 64 || file.size > 66) return;
    const id = readFileSync(cidFile, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(id)) return id;
  } catch {
    // The Rust owner can recover a missing CID via its private session label.
  }
}

const match = managed ? process.env.PACMAHS_SIM_MATCH : undefined;
const startup = match === undefined ? null : JSON.parse(match);
if (
  match !== undefined &&
  (!["solo", "duel", "teams"].includes(startup?.format) ||
    !["one", "team", "all"].includes(startup.working) ||
    (startup.format === "solo" && startup.working !== "one") ||
    (startup.format === "duel" && startup.working === "team") ||
    Object.keys(startup).length !== 2)
)
  throw new Error("Invalid initial K1 match");
const server = await bridge({ camera, managed });
const sim = spawn(
  "docker",
  [
    "run",
    "--rm",
    "--init",
    ...(managed
      ? ["--pull=never", "-i", "--label", "io.pacmahs.sim-session=" + name]
      : []),
    ...(cidFile ? ["--cidfile", cidFile] : []),
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--name",
    name,
    image,
    ...args,
  ],
  {
    windowsHide: true,
    stdio: [managed ? "pipe" : "ignore", "pipe", "inherit"],
  },
);
let launchError;
sim.on("error", (error) => {
  launchError = error;
});
const done = new Promise((resolve) => sim.once("close", resolve));
let stopping = false;
let ready = false;
let initialized = !managed;
let fallback;
let configuring = false;
const startupId = 2147483647;
const requests = [];
const controls = new Map();
const worldCalls = new Map();
let worldRequestId = startupId - 1;
const demoReply = (id, value, error) =>
  console.log(
    JSON.stringify({
      kind: "pacmahs-sim-response",
      id,
      snapshot: value,
      error,
    }),
  );
const queueControl = (message) => {
  controls.set(message.id + ":" + message.kind, message);
  flush();
};
const demo = managed
  ? demoRuntime({
      session: name.slice("pacmahs-sim-".length),
      name,
      requestWorld(target, receive) {
        return new Promise((resolve, reject) => {
          if (stopping) return reject(new Error("Симулятор отключён."));
          const id = worldRequestId--;
          const timer = setTimeout(() => {
            worldCalls.delete(id);
            reject(
              new Error("Симулятор не подтвердил подключение RoboCup Demo."),
            );
          }, 2400);
          worldCalls.set(id, { resolve, reject, timer });
          enqueue({
            id,
            request: {
              type: "setDemoSlot",
              id: target.playerId,
              expectedGeneration: target.generation,
              matchEpoch: target.matchEpoch,
              receive,
            },
          });
        });
      },
      sendControl: queueControl,
    })
  : null;
let writing = false;
const agents = managed
  ? supervise(
      (control) => {
        if (!demo.owns(control.id)) queueControl(control);
      },
      { excluded: (id) => demo.owns(id) },
    )
  : null;

// One writer owns this pipe. Never splice an IPC response into an unfinished
// JSONL edit. Under backpressure keep just the latest control per player.
function flush() {
  if (stopping || writing || sim.stdin.destroyed) return;
  let next = requests.shift();
  if (!next) {
    const first = controls.keys().next();
    if (first.done) return;
    next = controls.get(first.value);
    controls.delete(first.value);
  }
  writing = true;
  sim.stdin.write(JSON.stringify(next) + "\n", (error) => {
    writing = false;
    if (error) stop();
    else flush();
  });
}

function enqueue(message) {
  if (requests.length >= 8) {
    console.error("K1-SIM: excessive edit backlog");
    stop();
    return;
  }
  requests.push(message);
  flush();
}

let input;
let sentTermination = false;
function terminateChild() {
  sentTermination = sim.kill("SIGTERM");
}
function stopContainer() {
  if (sim.exitCode !== null || sim.signalCode !== null) return;
  const target =
    ready || (managed && initialized) ? ownedContainer() : undefined;
  if (target) {
    // Terminating docker.exe alone can leave a running container on Windows.
    spawn("docker", ["stop", "-t", "2", target], {
      stdio: "ignore",
      windowsHide: true,
    }).on("error", terminateChild);
  } else {
    terminateChild();
  }
}
function stop() {
  if (stopping || sim.exitCode !== null || sim.signalCode !== null) return;
  stopping = true;
  if (!managed) return stopContainer();
  // Even if the parent exits during startup, EOF travels all the way to
  // NUSim. Only stop a named container after this run has identified itself.
  input?.close();
  process.stdin.pause();
  requests.length = 0;
  controls.clear();
  for (const { reject, timer } of worldCalls.values()) {
    clearTimeout(timer);
    reject(new Error("Симулятор отключён."));
  }
  worldCalls.clear();
  void demo.stop();
  void agents.stop();
  sim.stdin.end();
  fallback = setTimeout(stopContainer, 2000);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
if (managed) {
  sim.stdin.on("error", stop);
  process.stdin.on("error", stop);
  process.stdin.on("end", stop);
  input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (stopping) return;
    // The Rust caller may send world requests, never private velocity packets.
    try {
      if (!ready || line.length > 4096) throw new Error();
      const { id, request } = JSON.parse(line);
      if (
        !Number.isInteger(id) ||
        id < 1 ||
        id > 2147483647 ||
        !request ||
        typeof request !== "object"
      )
        throw new Error();
      if (["demoStatus", "demoStart", "demoStop"].includes(request.type)) {
        try {
          demoReply(id, demo.call(request));
        } catch (error) {
          demoReply(id, undefined, error.message);
        }
        return;
      }
      enqueue({ id, request });
    } catch {
      console.error("K1-SIM: invalid private edit envelope");
      stop();
    }
  });
}
const timeout = setTimeout(() => {
  console.error("K1-SIM: timed out waiting for the first simulation frame");
  process.exitCode = 1;
  stop();
}, 30_000);
try {
  const lines = createInterface({ input: sim.stdout });
  for await (const line of lines) {
    const sample = JSON.parse(line);
    if (managed && sample.kind === "pacmahs-sim-ready" && sample.snapshot) {
      demo.snapshot(sample.snapshot);
      agents.snapshot(sample.snapshot);
      initialized = true;
      if (startup && !stopping) {
        configuring = true;
        enqueue({
          id: startupId,
          request: { type: "configureMatch", ...startup },
        });
      }
      continue;
    }
    if (!initialized)
      throw new Error("Incompatible K1 image: rebuild with --control support");
    if (managed && sample.kind === "pacmahs-sim-response") {
      if (sample.id !== startupId && sample.id > 1_000_000_000) {
        const call = worldCalls.get(sample.id);
        if (call) {
          worldCalls.delete(sample.id);
          clearTimeout(call.timer);
          if (sample.snapshot) {
            demo.snapshot(sample.snapshot);
            call.resolve(sample.snapshot);
          } else
            call.reject(
              new Error(sample.error || "Не удалось подключить датчики."),
            );
        }
        continue;
      }
      if (configuring) {
        if (sample.id !== startupId || !sample.snapshot)
          throw new Error("K1 simulator rejected the initial roster");
        configuring = false;
        demo.snapshot(sample.snapshot);
        agents.snapshot(sample.snapshot);
        continue;
      }
      if (sample.snapshot)
        sample.snapshot = demo.snapshot(agents.snapshot(sample.snapshot));
      console.log(JSON.stringify(sample));
      continue;
    }
    if (configuring || stopping) continue;
    if (managed && sample.kind === "demo-sensors") {
      demo.samples(sample);
      continue;
    }
    if (managed && sample.kind === "pacmahs-sim-tick") {
      demo.roster(sample.robots);
      agents.tick(sample);
      continue;
    }
    server.publish(sample);
    if (!ready && !stopping && (!camera || sample.jpeg)) {
      clearTimeout(timeout);
      ready = true;
      console.log("K1-SIM " + name);
      console.error(
        "Симулятор · ws://127.0.0.1:8765/ · только чтение · " +
          (camera ? "камера включена" : "без рендера"),
      );
      if (measuring) {
        measure()
          .catch((error) => {
            console.error(error);
            process.exitCode = 1;
          })
          .finally(stop);
      }
    }
  }
  const code = await done;
  if (launchError) throw launchError;
  if (!initialized && !stopping)
    throw new Error(
      "K1-SIM: could not initialize --control. Check Docker and rebuild the managed image.",
    );
  // Node reports a null code when our startup EOF fallback killed the CLI.
  // Do not mask an independent signal, a failed launch, or an earlier timeout.
  const expectedTermination =
    managed &&
    stopping &&
    sentTermination &&
    code === null &&
    sim.signalCode === "SIGTERM";
  if (
    (!ready && !stopping) ||
    (!expectedTermination && ![0, 130, 143].includes(code))
  )
    throw new Error("NUSim exited: " + (sim.signalCode ?? code));
} finally {
  clearTimeout(timeout);
  server.close();
  stop();
  if (managed) {
    input?.close();
    process.stdin.pause();
    await Promise.all([agents.stop(), demo.stop()]);
  }
  await done;
  clearTimeout(fallback);
}
