import { fork } from "node:child_process";

// No runtime-supplied path, eval, inherited NODE_OPTIONS, npm credentials or
// Docker settings. Each active player runs the same trusted, fixed program
// in a separate process with its own memory and one private IPC channel.
export function launchController() {
  return fork(new URL("./controller.mjs", import.meta.url), [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
    env:
      process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot }
        : {},
    execArgv: [
      "--permission",
      "--disallow-code-generation-from-strings",
      "--max-old-space-size=32",
    ],
  });
}

function validRoster(robots) {
  return (
    Array.isArray(robots) &&
    robots.length <= 6 &&
    new Set(robots.map((r) => r.id)).size === robots.length &&
    robots.every(
      (r) =>
        /^(blue|red)-[1-3]$/.test(r.id) &&
        r.id.startsWith(r.team + "-") &&
        (r.mode === "active" || r.mode === "static") &&
        typeof r.fallen === "boolean" &&
        Number.isSafeInteger(r.generation) &&
        [r.x, r.y, r.yaw].every(Number.isFinite),
    )
  );
}

// world.hpp accepts at most 15 ticks of lag, including the next physics step.
const maxLag = 15;
const idle = { vx: 0, vy: 0, vyaw: 0 };
function validReply(reply, sent) {
  return (
    sent &&
    reply?.id === sent.robot.id &&
    reply.generation === sent.robot.generation &&
    reply.tick === sent.tick &&
    reply.simTime === sent.simTime &&
    [reply.vx, reply.vy, reply.vyaw].every(Number.isFinite) &&
    reply.vx >= -0.3 &&
    reply.vx <= 1.6 &&
    Math.abs(reply.vy) <= 0.3 &&
    Math.abs(reply.vyaw) <= 1.8
  );
}

export function supervise(
  publish,
  { launch = launchController, timeout = 1500, excluded = () => false } = {},
) {
  const slots = new Map();
  const closing = new Map();
  let stopped = false,
    lastTick = 0,
    lastTime = -1;
  let matchEpoch;

  function write(slot, movement = idle, observation = slot.latest) {
    if (stopped || !slot.latest || slots.get(slot.id) !== slot) return;
    const {
      tick,
      robot: { generation },
    } = observation;
    const { vx, vy, vyaw } = movement;
    publish({
      kind: "pacmahs-sim-control",
      id: slot.id,
      tick,
      generation,
      codeStatus: slot.status,
      vx,
      vy,
      vyaw,
    });
  }

  function retire(slot) {
    clearTimeout(slot.timer);
    slot.sent = null;
    const proc = slot.proc;
    if (!proc) return;
    slot.proc = null;
    const done = slot.closed;
    closing.set(slot.id, done);
    const kill = setTimeout(() => proc.kill("SIGKILL"), 400);
    done.then(() => {
      clearTimeout(kill);
      if (closing.get(slot.id) === done) closing.delete(slot.id);
    });

    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
  }

  function crash(slot) {
    if (stopped || slots.get(slot.id) !== slot || slot.status === "crashed")
      return;
    slot.status = "crashed";
    write(slot);
    retire(slot);
  }

  function dispatch(slot) {
    // At most one outstanding IPC request plus one replaceable observation.
    if (!slot.proc || slot.sent || !slot.latest) return;
    const sent = (slot.sent = slot.latest);
    slot.timer = setTimeout(() => crash(slot), timeout);
    try {
      slot.proc.send(sent, (error) => {
        if (error && slot.sent === sent) crash(slot);
      });
    } catch {
      crash(slot);
    }
  }

  function start(slot) {
    if (closing.has(slot.id)) return;
    let proc;
    try {
      proc = launch(slot.id);
    } catch {
      crash(slot);
      return;
    }
    slot.proc = proc;
    slot.closed = new Promise((resolve) => {
      proc.once("exit", resolve);
      proc.once("close", resolve); // including spawn failures with no PID
    });
    for (const event of ["disconnect", "error", "exit"])
      proc.on(event, () => crash(slot));
    proc.on("message", (reply) => {
      if (stopped || slot.proc !== proc || slots.get(slot.id) !== slot) return;
      if (!validReply(reply, slot.sent)) return crash(slot);
      clearTimeout(slot.timer);
      const sent = slot.sent;
      slot.sent = null;
      // Preserve the clock that physics will validate. Keep only the newest
      // queued input, without starving slower but still timely controllers.
      if (
        slot.latest &&
        sent.robot.generation === slot.generation &&
        sent.tick >= slot.lastFall &&
        slot.latest.tick - sent.tick < maxLag
      ) {
        slot.status = "running";
        slot.progress = sent.tick;
        write(slot, sent.robot.fallen ? idle : reply, sent);
      }
      if (slot.latest && slot.latest !== sent) dispatch(slot);
    });
  }

  function reconcile(robots) {
    if (!validRoster(robots)) throw new Error("Invalid K1 simulator roster");
    for (const [id, slot] of slots) {
      const current = robots.find((r) => r.id === id && r.mode === "active");
      if (!current || excluded(id)) {
        slots.delete(id);
        retire(slot);
      } else if (current.generation !== slot.generation) {
        slot.generation = current.generation;
        slot.latest = null;
        if (slot.status !== "crashed") slot.status = "starting";
      }
    }
  }

  return {
    snapshot(world) {
      if (Number.isSafeInteger(world.matchEpoch)) {
        if (matchEpoch !== undefined && world.matchEpoch > matchEpoch) {
          // A whole-match reset starts fresh controller state. A reposition
          // only changes a player's generation and must not clear crashes.
          for (const [id, slot] of slots) {
            slots.delete(id);
            retire(slot);
          }
        }
        matchEpoch = Math.max(matchEpoch ?? 0, world.matchEpoch);
      }
      reconcile(world.robots);
      return {
        ...world,
        robots: world.robots.map((robot) => ({
          ...robot,
          codeStatus:
            robot.mode === "static"
              ? "inactive"
              : (slots.get(robot.id)?.status ?? "starting"),
        })),
      };
    },
    tick({ tick, simTime, robots, ball }) {
      if (stopped) return;
      if (
        !Number.isSafeInteger(tick) ||
        !Number.isFinite(simTime) ||
        !Number.isFinite(ball?.x) ||
        !Number.isFinite(ball.y)
      )
        throw new Error("Invalid K1 simulator clock or ball");
      if (tick <= lastTick || simTime <= lastTime) return;
      lastTick = tick;
      lastTime = simTime;
      reconcile(robots);
      for (const robot of robots) {
        if (robot.mode !== "active" || excluded(robot.id)) continue;
        const { id, generation, team, x, y, yaw, fallen } = robot;
        let slot = slots.get(id);
        if (!slot) {
          slot = { id, generation, status: "starting" };
          slots.set(id, slot);
        }
        if (!slot.latest) {
          slot.progress = tick;
          slot.lastFall = 0;
        }
        if (fallen) slot.lastFall = tick;
        slot.latest = {
          tick,
          simTime,
          robot: { id, generation, team, x, y, yaw, fallen },
          ball: { x: ball.x, y: ball.y },
        };
        if (slot.status === "crashed") {
          write(slot);
          continue;
        }
        if (tick - slot.progress >= maxLag) slot.status = "delayed";
        if (!slot.proc) start(slot);
        if (slot.status === "starting" || fallen) write(slot);
        dispatch(slot);
      }
    },
    async stop() {
      stopped = true;
      for (const slot of slots.values()) retire(slot);
      slots.clear();
      await Promise.all(closing.values());
    },
  };
}
