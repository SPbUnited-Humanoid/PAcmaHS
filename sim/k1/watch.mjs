import { createInterface } from "node:readline";
import { bridge } from "./bridge.mjs";

// The diagnostic pose goes to the test process on stderr, never this pipe.
const server = await bridge({ camera: true });
try {
  let live = false;
  for await (const line of createInterface({ input: process.stdin })) {
    server.publish(JSON.parse(line));
    if (!live) {
      live = true;
      console.error("Симулятор · ws://127.0.0.1:8765/ · футбольный сценарий");
    }
  }
  if (!live) throw new Error("MuJoCo: no samples from the soccer scenario");
} finally {
  server.close();
}
