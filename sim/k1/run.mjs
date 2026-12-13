import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { bridge } from "./bridge.mjs";
import { measure } from "./measure.mjs";

const measuring = process.argv[2] === "--measure" && process.argv.length === 3;
const args = measuring ? ["--camera", "--scenario"] : process.argv.slice(2);
if (args.some((arg) => !["--camera", "--scenario"].includes(arg)))
  throw new Error(
    "Usage: node sim/k1/run.mjs [--camera] [--scenario] | --measure",
  );
const camera = args.includes("--camera");
const image = process.env.PACMAHS_SIM_IMAGE || "pacmahs-k1:sim";
if (!/^[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(image))
  throw new Error("PACMAHS_SIM_IMAGE must name a tagged local image");
const server = await bridge({ camera });
const name = "pacmahs-sim-" + randomUUID();
const sim = spawn(
  "docker",
  [
    "run",
    "--rm",
    "--init",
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
  { stdio: ["ignore", "pipe", "inherit"] },
);
const done = once(sim, "close");
let stopping = false;
function stop() {
  if (stopping || sim.exitCode !== null) return;
  stopping = true;
  if (ready) {
    // Terminating docker.exe alone can leave a running container on Windows.
    spawn("docker", ["stop", "-t", "2", name], { stdio: "ignore" });
  } else {
    sim.kill("SIGTERM");
  }
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
let ready = false;
const timeout = setTimeout(stop, 30_000);
try {
  const lines = createInterface({ input: sim.stdout });
  for await (const line of lines) {
    const sample = JSON.parse(line);
    server.publish(sample);
    if (!ready && (!camera || sample.jpeg)) {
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
  const [code] = await done;
  // Ctrl+C and docker stop propagate SIGINT / SIGTERM through docker --init.
  if (!ready || ![0, 130, 143].includes(code))
    throw new Error("NUSim exited: " + code);
} finally {
  clearTimeout(timeout);
  server.close();
  stop();
}
