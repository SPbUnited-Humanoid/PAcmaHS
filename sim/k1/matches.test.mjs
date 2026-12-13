// Exercises the real managed launcher with a fresh process for each format.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
    async send(request) {
      app.stdin.write(JSON.stringify({ id: ++requestID, request }) + "\n");
      const { value } = await reader.next();
      assert.ok(value, "Managed launcher did not reply");
      const reply = JSON.parse(value);
      assert.equal(reply.kind, "pacmahs-sim-response");
      assert.equal(reply.id, requestID);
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
