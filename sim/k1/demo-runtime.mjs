import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const assets = fileURLToPath(new URL(".", import.meta.url));
const base = "pacmahs-k1:vision";
const schema = "desktop-robocup-v2";
const players = /^(blue|red)-[1-3]$/;
const revision = /^[0-9a-f]{40}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const active = (slot) =>
  ["starting", "running", "stopping"].includes(slot?.phase);
const options = { windowsHide: true };

// The Rust launcher configures a local socket explicitly. Do not rely on a
// developer's arbitrary active context, nor send private sources to ssh/tcp.
export function localDockerHost(env) {
  const host = env.DOCKER_HOST;
  return (
    !env.DOCKER_CONTEXT &&
    (host === "npipe:////./pipe/docker_engine" ||
      (typeof host === "string" && /^unix:\/\/\/[^\r\n\0]+$/.test(host)))
  );
}

function docker(args, timeout = 8_000) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      ...options,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let text = "";
    child.stdout.on("data", (chunk) => {
      if (text.length + chunk.length < 4096) text += chunk;
    });
    let timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("Docker недоступен."));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(text.trim());
      else reject(new Error("Операция Docker не завершилась."));
    });
  });
}

function build(source, sha) {
  if (!localDockerHost(process.env))
    throw new Error("Сборка RoboCup Demo разрешена только в локальном Docker.");
  return spawn(
    "docker",
    [
      "build",
      "--builder",
      "default",
      "--network",
      "none",
      "--pull=false",
      "--build-context",
      "demo-src=" + join(source, "src"),
      "--build-arg",
      "DEMO_SHA=" + sha,
      "--label",
      "io.pacmahs.demo-schema=" + schema,
      "-t",
      "pacmahs-demo:" + sha,
      "-f",
      assets + "demo-build.Dockerfile",
      assets,
    ],
    { ...options, stdio: "ignore" },
  );
}

function run(image, name, id) {
  const team = id.startsWith("blue") ? "66" : "67";
  return spawn(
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
      "--pids-limit",
      "128",
      "--tmpfs",
      "/tmp:rw,size=192m",
      "--name",
      name,
      "--label",
      "io.pacmahs.sim-session=" + name,
      "--mount",
      "type=bind,src=" +
        assets +
        "demo-actor.py,dst=/adapter/actor.py,readonly",
      "-e",
      "HOME=/tmp",
      "-e",
      "ROS_LOCALHOST_ONLY=1",
      "-e",
      "ROS_DOMAIN_ID=73",
      "-e",
      "OMP_NUM_THREADS=2",
      "-e",
      "OPENBLAS_NUM_THREADS=1",
      "--entrypoint",
      "bash",
      image,
      "-ec",
      'source /opt/ros/humble/setup.bash && source /soccer/install/setup.bash && exec python3 /adapter/actor.py "$@"',
      "pacmahs-demo",
      team,
      id.at(-1),
    ],
    {
      ...options,
      stdio: [
        "pipe",
        "pipe",
        process.env.PACMAHS_SIM_DIAGNOSTIC === "1" ? "inherit" : "ignore",
      ],
    },
  );
}

function bounded(array, limits) {
  return (
    Array.isArray(array) &&
    array.length === limits.length &&
    array.every(
      (x, i) => Number.isFinite(x) && x >= limits[i][0] && x <= limits[i][1],
    )
  );
}

export function demoRuntime({
  session,
  name,
  requestWorld,
  sendControl,
  dockerCall = docker,
  spawnBuild = build,
  spawnActor = run,
  nonce = randomUUID,
}) {
  const slots = new Map(),
    builds = new Map();
  let world,
    gone = false,
    finish;
  function actorName(id) {
    return name + "-demo-" + id;
  }

  function publish(slot, payload, kind, sample = slot.latest) {
    if (!sample) return;
    sendControl({
      kind,
      id: slot.id,
      tick: sample.tick,
      generation: slot.target.generation,
      ...payload,
    });
  }

  function deactivate(slot, failed, message) {
    if (
      slot.phase === "stopping" ||
      slot.phase === "stopped" ||
      (slot.phase === "failed" && !slot.cleanupPending)
    )
      return slot.closed;
    slot.phase = "stopping";
    slot.message = message;
    clearTimeout(slot.timer);
    slot.proc?.stdin.end();
    slot.closed = (async () => {
      // The physics ownership flag stays with RoboCup Demo. Do not silently
      // start the lighter autonomous controller when this actor stops.
      if (slot.claim && !gone) {
        try {
          await slot.claim;
          await requestWorld(slot.target, false);
        } catch {
          /* a new world/incarnation already invalidated the mailbox */
        }
      }
      if (slot.proc) {
        await Promise.race([slot.procClosed, sleep(900)]);
        const label = "label=io.pacmahs.sim-session=" + actorName(slot.id);
        const lookup = () =>
          dockerCall([
            "container",
            "ls",
            "-aq",
            "--no-trunc",
            "--filter",
            label,
          ]);
        try {
          const id = await lookup();
          // Never remove a mutable container name or an ambiguous label.
          if (id) {
            if (!digest.test("sha256:" + id))
              throw new Error("Ambiguous actor");
            await dockerCall(["rm", "-f", id]).catch(() => {});
            if (await lookup()) throw new Error("Actor still present");
          }
          if (!slot.exited) {
            await Promise.race([slot.procClosed, sleep(500)]);
            if (!slot.exited) slot.proc.kill("SIGKILL");
            await Promise.race([slot.procClosed, sleep(500)]);
          }
          // Check once more after the launcher itself exits, in case the
          // first list raced a late container creation on the Docker server.
          if (!slot.exited || (await lookup()))
            throw new Error("Actor shutdown not confirmed");
          slot.cleanupPending = false;
        } catch {
          slot.cleanupPending = true;
        }
      }
      slot.phase = failed || slot.cleanupPending ? "failed" : "stopped";
      if (slot.cleanupPending) {
        slot.message =
          "Docker не подтвердил остановку RoboCup Demo. Повтори остановку.";
      } else if (!failed) slot.message = null;
    })();
    return slot.closed;
  }

  function sessionTarget(target, needActive = true) {
    if (
      !target ||
      target.sessionId !== session ||
      target.matchEpoch !== world?.matchEpoch ||
      !players.test(target.playerId) ||
      !Number.isSafeInteger(target.generation)
    ) {
      throw new Error("Состав или сеанс изменился. Выбери робота заново.");
    }
    const robot = world.robots.find((r) => r.id === target.playerId);
    if (!robot || robot.generation !== target.generation) {
      throw new Error("Робот изменился. Обнови выбор.");
    }
    if (needActive && robot.mode !== "active")
      throw new Error("Выбранный K1 в симуляторе не запущен.");
    return robot;
  }

  function reconcile(robots) {
    for (const [id, slot] of slots) {
      const current = robots.find((r) => r.id === id);
      if (
        world.matchEpoch !== slot.target.matchEpoch ||
        current?.generation !== slot.target.generation ||
        current?.mode !== "active"
      ) {
        if (active(slot)) {
          // No deactivation can affect the new incarnation.
          void deactivate(slot, false, null);
        }
        if (!active(slot) && !slot.cleanupPending) slots.delete(id);
      }
    }
  }

  async function imageFor(slot) {
    const tag = "pacmahs-demo:" + slot.sha;
    let image;
    try {
      const values = (
        await dockerCall([
          "image",
          "inspect",
          "--format",
          '{{.Id}} {{index .Config.Labels "io.pacmahs.demo-schema"}} {{index .Config.Labels "io.pacmahs.demo-sha"}}',
          tag,
        ])
      ).split(" ");
      if (
        digest.test(values[0]) &&
        values[1] === schema &&
        values[2] === slot.sha
      )
        image = values[0];
    } catch {
      /* first build */
    }
    if (image) return image;
    let task = builds.get(slot.sha);
    if (!task) {
      try {
        await dockerCall(["image", "inspect", "--format", "{{.Id}}", base]);
      } catch {
        throw new Error(
          "Нужен базовый образ pacmahs-k1:vision: собери его через make sim-vision-build.",
        );
      }
      if (slot.phase !== "starting") return null;
      task = builds.get(slot.sha);
      if (!task) {
        const proc = spawnBuild(slot.source, slot.sha);
        task = new Promise((resolve, reject) => {
          let timer = setTimeout(() => proc.kill("SIGKILL"), 20 * 60_000);
          proc.once("error", () => {
            clearTimeout(timer);
            reject(new Error("Не удалось запустить сборку RoboCup Demo."));
          });
          proc.once("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else
              reject(
                new Error("Сборка версии RoboCup Demo для ROS 2 не прошла."),
              );
          });
        });
        builds.set(slot.sha, task);
        task.finally(() => builds.delete(slot.sha)).catch(() => {});
        task.proc = proc;
      }
    }
    await task;
    const values = (
      await dockerCall([
        "image",
        "inspect",
        "--format",
        '{{.Id}} {{index .Config.Labels "io.pacmahs.demo-schema"}} {{index .Config.Labels "io.pacmahs.demo-sha"}}',
        tag,
      ])
    ).split(" ");
    if (
      !digest.test(values[0]) ||
      values[1] !== schema ||
      values[2] !== slot.sha
    )
      throw new Error("Docker не подтвердил точную версию RoboCup Demo.");
    return values[0];
  }

  async function start(slot) {
    try {
      slot.claim = requestWorld(slot.target, true);
      await slot.claim;
      // The stop path waits for the claim before releasing the slot.
      if (slot.phase !== "starting") return;
      const robot = sessionTarget(slot.target);
      const sign = robot.team === "red" ? -1 : 1;
      slot.origin = [
        sign * robot.x,
        sign * robot.y,
        robot.yaw - (sign === -1 ? Math.PI : 0),
      ];
      slot.message = "Сборка версии RoboCup Demo для ROS 2.";
      const image = await imageFor(slot);
      if (!image || slot.phase !== "starting") return;
      // Revalidate after an arbitrarily long build before launching anything.
      sessionTarget(slot.target);
      slot.message = "Запуск зрения, поведения и GameController.";
      const proc = (slot.proc = spawnActor(image, actorName(slot.id), slot.id));
      slot.procClosed = new Promise((resolve) =>
        proc.once("close", () => {
          slot.exited = true;
          resolve();
          void deactivate(slot, true, "Процесс RoboCup Demo завершился.");
        }),
      );
      proc.on(
        "error",
        () =>
          void deactivate(
            slot,
            true,
            "Не удалось запустить контейнер RoboCup Demo.",
          ),
      );
      proc.stdin.on(
        "error",
        () =>
          void deactivate(slot, true, "Канал датчиков RoboCup Demo закрылся."),
      );
      slot.timer = setTimeout(
        () =>
          void deactivate(
            slot,
            true,
            "Зрение и GameController не подтвердили готовность.",
          ),
        65_000,
      );
      const output = createInterface({
        input: proc.stdout,
        crlfDelay: Infinity,
      });
      output.on("line", (line) => {
        if (
          (slot.phase !== "starting" && slot.phase !== "running") ||
          !line.startsWith("DEMO ") ||
          line.length > 1024
        )
          return;
        try {
          const data = JSON.parse(line.slice(5));
          if (
            data?.ready === true &&
            slot.phase === "starting" &&
            Number.isFinite(data.odomFactor) &&
            data.odomFactor >= 0.1 &&
            data.odomFactor <= 10
          ) {
            slot.origin[0] /= data.odomFactor;
            slot.origin[1] /= data.odomFactor;
            clearTimeout(slot.timer);
            slot.phase = "running";
            slot.message = null;
            return;
          }
          if (data?.diagnostic && typeof data.diagnostic === "object") {
            const { game, samples, detections, decision } = data.diagnostic;
            slot.diagnostic = { game, samples, detections, decision };
            return;
          }
          if (
            slot.phase !== "running" ||
            !slot.latest ||
            slot.latest.fallen ||
            !Number.isSafeInteger(data?.ns)
          )
            return;
          const source = slot.sent.get(data.ns);
          if (!source || slot.latest.tick - source.tick > 10 || source.fallen)
            return;
          if (
            slot.latest.phase === 3 &&
            source.phase === 3 &&
            bounded(data.move, [
              [-0.5, 2],
              [-0.5, 0.5],
              [-2.5, 2.5],
            ]) &&
            source.tick > slot.lastMove
          ) {
            const [vx, vy, vyaw] = data.move;
            const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
            slot.lastMove = source.tick;
            publish(
              slot,
              {
                codeStatus: "running",
                vx: clamp(vx, -0.3, 1.6),
                vy: clamp(vy, -0.3, 0.3),
                vyaw: clamp(vyaw, -1.8, 1.8),
              },
              "pacmahs-sim-demo-control",
              source,
            );
          }
          if (
            bounded(data.head, [
              [-Math.PI, Math.PI],
              [-Math.PI, Math.PI],
            ]) &&
            source.tick > slot.lastHead
          ) {
            const [pitch, yaw] = data.head;
            slot.lastHead = source.tick;
            publish(
              slot,
              { pitch, yaw },
              "pacmahs-sim-demo-head-position",
              source,
            );
          }
        } catch {
          /* a malformed actor record cannot move any model */
        }
      });
    } catch (error) {
      void deactivate(slot, true, error.message);
    }
  }

  function describe(target) {
    const robot = sessionTarget(target, false);
    const slot = slots.get(target.playerId);
    if (
      !slot ||
      slot.target.generation !== target.generation ||
      slot.target.matchEpoch !== target.matchEpoch
    )
      return {
        phase: "stopped",
        canStart: !gone && robot.mode === "active",
        message:
          robot.mode === "active"
            ? null
            : "Выбранный K1 в симуляторе не запущен.",
      };
    return {
      phase: slot.phase,
      runId: slot.runId,
      sha: slot.sha,
      message: slot.message,
      diagnostics: {
        ...slot.diagnostic,
        sentSensors: slot.sentSensors,
        lastMove: slot.lastMove,
        lastHead: slot.lastHead,
      },
      canStart:
        !gone &&
        robot.mode === "active" &&
        !active(slot) &&
        !slot.cleanupPending,
    };
  }

  return {
    owns(id) {
      return slots.has(id);
    },
    snapshot(snapshot) {
      world = snapshot;
      reconcile(snapshot.robots);
      const status = {
        starting: "starting",
        running: "running",
        stopping: "starting",
        stopped: "inactive",
        failed: "crashed",
      };
      return {
        ...snapshot,
        robots: snapshot.robots.map((r) => {
          const slot = slots.get(r.id);
          return slot && slot.target.generation === r.generation
            ? { ...r, codeStatus: status[slot.phase] }
            : r;
        }),
      };
    },
    roster(robots) {
      if (world) {
        world = { ...world, robots };
        reconcile(robots);
      }
    },
    call({ type, target, sha, source, runId }) {
      if (type === "demoStatus") return describe(target);
      if (gone) throw new Error("Симулятор отключён.");
      sessionTarget(target);
      if (type === "demoStop") {
        const slot = slots.get(target.playerId);
        if (
          !slot ||
          runId !== slot.runId ||
          slot.target.generation !== target.generation ||
          slot.target.matchEpoch !== target.matchEpoch
        )
          throw new Error("Этот запуск уже не относится к выбранному роботу.");
        void deactivate(slot, false, null);
        return describe(target);
      }
      if (
        type !== "demoStart" ||
        !revision.test(sha) ||
        typeof source !== "string" ||
        !isAbsolute(source) ||
        source.includes("\0")
      )
        throw new Error("Не удалось подтвердить подготовленную версию.");
      if (
        active(slots.get(target.playerId)) ||
        slots.get(target.playerId)?.cleanupPending
      )
        throw new Error("У этого K1 уже есть активный запуск.");
      const slot = {
        id: target.playerId,
        target,
        sha,
        source,
        phase: "starting",
        runId: nonce(),
        message: "Подключение датчиков симулятора.",
        lastMove: 0,
        lastHead: 0,
        sentSensors: 0,
        sent: new Map(),
      };
      slots.set(slot.id, slot);
      void start(slot);
      return describe(target);
    },
    samples({ matchEpoch, matchTime, tick, robots }) {
      if (gone || matchEpoch !== world?.matchEpoch) return;
      for (const { id, generation, fallen, sample } of robots) {
        const slot = slots.get(id);
        if (!(
          slot?.phase === "running" &&
          slot.proc &&
          slot.target.generation === generation
        ))
          continue;
        const phase =
          matchTime < 0.8 ? 0 : matchTime < 2 ? 1 : matchTime < 2.8 ? 2 : 3;
        const point = { tick, phase, fallen };
        slot.latest = point;
        if (
          slot.writing ||
          !Number.isSafeInteger(sample?.ns) ||
          !bounded(sample.odom, [
            [-100, 100],
            [-100, 100],
            [-Math.PI, Math.PI],
          ])
        )
          continue;
        const [x, y, a] = slot.origin;
        const [dx, dy, da] = sample.odom;
        const transformed = [
          x + Math.cos(a) * dx - Math.sin(a) * dy,
          y + Math.sin(a) * dx + Math.cos(a) * dy,
          a + da,
        ];
        // Known starting alignment once; observations thereafter use only sensors.
        const frame = {
          phase,
          matchTime,
          sample: { ...sample, odom: transformed },
          recovery: fallen ? [1, 0, 1] : [0, 1, 8],
        };
        slot.sentSensors++;
        slot.sent.set(sample.ns, point);
        if (slot.sent.size > 12)
          slot.sent.delete(slot.sent.keys().next().value);
        slot.writing = true;
        slot.proc.stdin.write(JSON.stringify(frame) + "\n", (error) => {
          slot.writing = false;
          if (error)
            void deactivate(
              slot,
              true,
              "Датчики RoboCup Demo перестали приниматься.",
            );
        });
      }
    },
    stop() {
      if (finish) return finish;
      gone = true;
      finish = (async () => {
        await Promise.all(
          [...slots.values()].map((slot) => deactivate(slot, false, null)),
        );
        for (const task of builds.values()) task.proc.kill("SIGTERM");
        slots.clear();
      })();
      return finish;
    },
  };
}
