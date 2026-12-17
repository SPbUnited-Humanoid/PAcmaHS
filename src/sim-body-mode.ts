import { invoke } from "@tauri-apps/api/core";
import type { WorldSnapshot } from "./sim-field";
import type { SimulatorPlayer } from "./sim-match";

export type SimBodyMode = "DAMP" | "PREP" | "WALK";
export type SimBodyScope = {
  sessionId: string;
  player: SimulatorPlayer;
  readerSession?: number;
};

type Observation = {
  mode: SimBodyMode;
  matchEpoch: number;
  generation: number;
  revision: number;
  fallen: boolean;
  readAt: number;
};

const readTimeout = 1_200;
const confirmTimeout = 3_000;
const maxAge = 1_500;
const pollInterval = 350;

export function isSimBodyMode(mode: unknown): mode is SimBodyMode {
  return mode === "DAMP" || mode === "PREP" || mode === "WALK";
}

function canTransition(from: SimBodyMode, to: SimBodyMode) {
  return from !== to && (from !== "DAMP" || to === "PREP");
}

function sameScope(a: SimBodyScope | null, b: SimBodyScope | null) {
  return (
    a?.sessionId === b?.sessionId &&
    a?.player.id === b?.player.id &&
    a?.player.epoch === b?.player.epoch &&
    a?.readerSession === b?.readerSession
  );
}

function counter(value: unknown, min = 0): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= min
  );
}

function readObservation(
  world: WorldSnapshot,
  player: SimulatorPlayer,
  readAt: number,
): Observation | undefined {
  if (
    world.telemetrySource?.id !== player.id ||
    world.telemetrySource.epoch !== player.epoch ||
    !counter(world.matchEpoch) ||
    !Array.isArray(world.robots)
  )
    return;
  const matches = world.robots.filter((entry) => entry?.id === player.id);
  if (matches.length !== 1) return;
  const robot = matches[0];
  if (
    robot?.mode !== "active" ||
    robot.active !== true ||
    !counter(robot.generation, 1) ||
    !isSimBodyMode(robot.bodyMode) ||
    !counter(robot.bodyModeRevision)
  )
    return;
  return {
    mode: robot.bodyMode,
    matchEpoch: world.matchEpoch,
    generation: robot.generation,
    revision: robot.bodyModeRevision,
    fallen: robot.fallen === true,
    readAt,
  };
}

const expired = Symbol("simulator body-mode request timeout");
const refusals = new Map([
  ["DAMP to WALK is not allowed; select PREP first", "Сначала выбери PREP."],
  [
    "Reset the fallen virtual robot on the field first",
    "Сначала сбрось позу на панели «Поле».",
  ],
  [
    "Virtual body mode changed; refresh the scene",
    "Режим виртуального K1 уже изменился.",
  ],
  ["Simulation match changed; refresh the scene", "Матч изменился."],
  ["Simulated robot changed; refresh the scene", "Виртуальный K1 изменился."],
  [
    "The virtual telemetry robot changed; refresh the scene",
    "Источник телеметрии изменился.",
  ],
]);

async function bounded<T>(promise: Promise<T>, delay: number): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(expired), delay);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only operates on an explicitly owned, selected simulated robot. */
export function bindSimBodyMode(
  binding: () => SimBodyScope | null,
  render: () => void,
  note: (message: string, blocked?: boolean) => void,
) {
  let scope: SimBodyScope | null = null;
  let observed: Observation | undefined;
  let readable = false;
  let ticket = 0;
  let readTicket = 0;
  let timer: number | undefined;
  let pending:
    | {
        baseline: Observation;
        target: SimBodyMode;
        deadline: number;
        acked: boolean;
      }
    | undefined;

  const fresh = () =>
    readable &&
    observed &&
    performance.now() - observed.readAt <= maxAge &&
    sameScope(scope, binding())
      ? observed
      : undefined;

  function schedule(delay = pollInterval) {
    clearTimeout(timer);
    if (scope) timer = window.setTimeout(() => void poll(), delay);
  }

  function update() {
    const next = binding();
    if (sameScope(scope, next)) return;
    if (pending) note("Сеанс или робот изменился. Команда не повторена.", true);
    ++ticket;
    scope = next;
    observed = undefined;
    readable = false;
    pending = undefined;
    schedule(0);
    render();
  }

  function timeout(target: SimBodyMode) {
    note(`Не удалось подтвердить режим ${target}. Команда не повторена.`, true);
    pending = undefined;
    readable = false;
  }

  function reconcile(next: Observation | undefined, afterAck: boolean) {
    // Older frames cannot displace a newer observation or refresh its age.
    if (
      next &&
      observed &&
      (next.matchEpoch < observed.matchEpoch ||
        (next.matchEpoch === observed.matchEpoch &&
          (next.generation < observed.generation ||
            (next.generation === observed.generation &&
              (next.revision < observed.revision ||
                (next.revision === observed.revision &&
                  next.mode !== observed.mode))))))
    )
      return;

    if (pending) {
      const { baseline, target } = pending;
      if (
        next &&
        (next.matchEpoch !== baseline.matchEpoch ||
          next.generation !== baseline.generation)
      ) {
        note("Матч или робот изменился. Команда не повторена.", true);
        pending = undefined;
      } else if (next && next.revision > baseline.revision) {
        // Reads begun before acknowledgement may invalidate the binding, but
        // never establish the effect of this command.
        if (!afterAck) return;
        if (next.revision === baseline.revision + 1 && next.mode === target)
          note(`Симулятор: режим ${target} подтверждён.`);
        else
          note(
            "Режим виртуального K1 уже изменился. Команда не повторена.",
            true,
          );
        pending = undefined;
      }
    }
    readable = next !== undefined;
    if (next) observed = next;
  }

  async function poll() {
    if (!sameScope(scope, binding())) return update();
    if (!scope) return;
    const { sessionId, player } = scope;
    const run = ticket;
    const read = ++readTicket;
    const afterAck = pending?.acked === true;
    const readAt = performance.now();
    const remaining = pending ? pending.deadline - readAt : readTimeout;
    if (remaining <= 0 && pending) {
      timeout(pending.target);
      render();
      schedule(0);
      return;
    }
    try {
      const world = await bounded(
        invoke<WorldSnapshot>("k1_sim_request", {
          sessionId,
          request: { type: "snapshot" },
        }),
        Math.min(readTimeout, remaining),
      );
      if (run !== ticket || read !== readTicket) return;
      if (!sameScope(scope, binding())) return update();
      if (pending && performance.now() >= pending.deadline)
        timeout(pending.target);
      else reconcile(readObservation(world, player, readAt), afterAck);
    } catch {
      if (run !== ticket || read !== readTicket) return;
      if (!sameScope(scope, binding())) return update();
      if (pending && performance.now() >= pending.deadline)
        timeout(pending.target);
      reconcile(undefined, afterAck);
    }
    render();
    schedule();
  }

  async function change(target: SimBodyMode) {
    update();
    if (pending) {
      note(`Симулятор: ждём подтверждения ${pending.target}…`);
      return;
    }
    const current = fresh();
    if (!scope || !current) {
      note(
        "Нет свежего режима выбранного виртуального K1. Команда не отправлена.",
        true,
      );
      return;
    }
    if (current.mode === target) {
      note(`Симулятор: режим ${target} уже выбран.`);
      return;
    }
    if (!canTransition(current.mode, target)) {
      note(
        `Переход ${current.mode} → ${target} недоступен. Сначала выбери PREP.`,
        true,
      );
      return;
    }

    if (current.fallen && target !== "DAMP") {
      note("Виртуальный K1 упал. Сначала сбрось позу на панели «Поле».", true);
      return;
    }

    clearTimeout(timer);
    const run = ++ticket; // A read started before this edit cannot confirm it.
    const { sessionId, player } = scope;
    const command = {
      baseline: current,
      target,
      deadline: performance.now() + confirmTimeout,
      acked: false,
    };
    pending = command;
    note(`Симулятор: ждём подтверждения ${target}…`);
    render();
    schedule(0);
    try {
      // The write response is only acknowledgement. Never display its snapshot.
      await bounded(
        invoke("k1_sim_request", {
          sessionId,
          request: {
            type: "setBodyMode",
            id: player.id,
            mode: target,
            matchEpoch: current.matchEpoch,
            expectedGeneration: current.generation,
            expectedBodyModeRevision: current.revision,
          },
        }),
        confirmTimeout,
      );
      if (run !== ticket || pending !== command) return;
      if (!sameScope(scope, binding())) return update();
      ++readTicket; // The next read must start after acknowledgement.
      command.acked = true;
    } catch (error) {
      if (run !== ticket || pending !== command) return;
      if (!sameScope(scope, binding())) return update();
      ++readTicket;
      const refusal = refusals.get(
        error instanceof Error ? error.message : String(error),
      );
      if (!refusal) timeout(target);
      else {
        note(`${refusal} Команда не повторена.`, true);
        pending = undefined;
        readable = false;
      }
    }
    render();
    schedule(0);
  }

  return {
    update,
    change,
    mode: () => fresh()?.mode,
    enabled(target: SimBodyMode) {
      const current = fresh();
      return (
        !!current &&
        !pending &&
        canTransition(current.mode, target) &&
        (!current.fallen || target === "DAMP")
      );
    },
  };
}
