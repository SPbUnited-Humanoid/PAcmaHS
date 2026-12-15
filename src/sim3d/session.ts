import { invoke } from "@tauri-apps/api/core";
import {
  isValidWorld,
  simulatorReason,
  type SimRequest,
  type WorldSnapshot,
} from "../sim-field";

export const speeds = [0.25, 0.5, 1, 1.5, 2] as const;
type Speed = (typeof speeds)[number];
type Pose = {
  position: [number, number, number];
  quaternion: [number, number, number, number];
};
export type Player = WorldSnapshot["robots"][number] &
  Pose & {
    generation: number;
    links: Record<string, Pose>;
  };
export type Frame = Omit<WorldSnapshot, "robots" | "ball"> & {
  robots: Player[];
  ball: WorldSnapshot["ball"] & Pose;
  simTime: number;
  matchTime: number;
  matchEpoch: number;
  paused: boolean;
  speed: Speed;
};
export type Edit =
  | Exclude<SimRequest, { type: "snapshot" | "configureMatch" }>
  | { type: "setPaused"; paused: boolean }
  | { type: "setSpeed"; speed: Speed }
  | { type: "step" | "resetMatch" }
  | { type: "rotateRobot"; id: string; yaw: number }
  | { type: "applyForce"; id: string; fx: number; fy: number; fz: number };
type GuardedEdit = Edit & { matchEpoch: number; expectedGeneration?: number };
export type Phase = "loading" | "live" | "stale" | "ended";
const sessionEnded = "Сессия 3D-окна завершена.";
const invalidFrame = "Симулятор прислал неполную 3D-сцену.";
const maxAge = 1500;

function validPose(p: Pose) {
  return (
    Array.isArray(p?.position) &&
    p.position.length === 3 &&
    p.position.every(Number.isFinite) &&
    Array.isArray(p.quaternion) &&
    p.quaternion.length === 4 &&
    p.quaternion.every(Number.isFinite)
  );
}
function validFrame(f: Frame) {
  return (
    isValidWorld(f) &&
    validPose(f.ball) &&
    Number.isSafeInteger(f.matchEpoch) &&
    f.matchEpoch >= 0 &&
    typeof f.paused === "boolean" &&
    Number.isFinite(f.simTime) &&
    Number.isFinite(f.matchTime) &&
    speeds.includes(f.speed) &&
    f.robots.every(
      (r) =>
        validPose(r) &&
        Number.isSafeInteger(r.generation) &&
        r.generation > 0 &&
        r.links &&
        Object.keys(r.links).length > 0 &&
        Object.values(r.links).every(validPose),
    )
  );
}

const reasons = new Map([
  [
    "Simulation match changed; refresh the scene",
    "Матч уже сброшен. Повтори действие.",
  ],
  [
    "Simulated robot changed; refresh the scene",
    "Робот изменился. Повтори действие.",
  ],
  [
    "Stand the robot upright before rotating",
    "Сначала поставь робота на ноги.",
  ],
  ["Pause the simulation before stepping", "Сначала поставь матч на паузу."],
  [
    "Resume the simulation before applying force",
    "Толчок недоступен на паузе.",
  ],
  ["Force exceeds simulation limit", "Слишком большая сила толчка."],
  ["Unsupported simulation speed", "Недоступная скорость симуляции."],
]);

// A session comes only from the native window's immutable label. Never ask for
// the current match again: an old window must not follow a replacement match.
export function connectScene(
  sessionId: string,
  events: {
    onFrame(frame: Frame): void;
    onState(phase: Phase, busy: boolean, message: string): void;
    onError(message: string): void;
    onApplied(request: Edit): void;
  },
) {
  let phase: Phase = "loading";
  let frame: Frame | undefined;
  let received = 0;
  let busy = false;
  let inFlight = false;
  let next: number | undefined;
  let watchdog: number | undefined;
  let disposed = false;
  let revision = 0;
  let pending: GuardedEdit | undefined;
  let applied: Edit | undefined;
  function active() {
    return !disposed && phase !== "ended" && !document.hidden;
  }
  function change(state: Phase, message = "") {
    phase = state;
    if (state !== "live") {
      pending = applied = undefined;
      busy = false;
      clearTimeout(watchdog);
    }
    events.onState(state, busy, message);
  }
  function stale() {
    if (!active()) return;
    revision++;
    change("stale", "Нет свежих данных матча.");
  }

  // A read already in flight may discover a reset or a different robot with
  // the same number. Do not send an action intended for the previous roster.
  function stillApplicable(previous: Frame, current: Frame, request: Edit) {
    if (previous.matchEpoch !== current.matchEpoch) return false;
    if (
      "id" in request &&
      request.type !== "applyPreset" &&
      request.id !== "ball"
    ) {
      const currentRobot = current.robots.find((r) => r.id === request.id);
      if (
        !currentRobot ||
        currentRobot.generation !==
          previous.robots.find((r) => r.id === request.id)?.generation
      )
        return false;
    }
    return (
      !(request.type === "applyForce" && current.paused) &&
      !(request.type === "step" && !current.paused)
    );
  }

  // Serialize all traffic on the existing match channel. One interaction may
  // wait behind a read; edits are never replayed, even after an IPC timeout.
  async function pump() {
    clearTimeout(next);
    if (!active() || inFlight) return;
    inFlight = true;
    const token = revision;
    const started = performance.now();
    const request = pending;
    pending = undefined;
    let delay = 0;
    try {
      if (request) {
        // Edits return the smaller 2D world, not a fully posed frame. Keep
        // controls locked until a subsequent 3D read confirms actual state.
        await invoke("k1_sim_request", { sessionId, request });
        if (active() && token === revision) applied = request;
      } else {
        const snapshot = await invoke<Frame>("k1_sim_request", {
          sessionId,
          request: { type: "scene3dSnapshot" },
        });
        if (!active() || token !== revision) return;
        if (!validFrame(snapshot)) throw new Error(invalidFrame);
        const staleEdit =
          pending && frame && !stillApplicable(frame, snapshot, pending);
        if (staleEdit) pending = undefined;
        frame = snapshot;
        received = performance.now();
        clearTimeout(watchdog);
        watchdog = window.setTimeout(stale, maxAge);
        events.onFrame(snapshot);
        busy = !!pending;
        change("live");
        if (staleEdit)
          events.onError(
            "Состав или состояние матча изменились. Повтори действие.",
          );
        if (applied) events.onApplied(applied);
        applied = undefined;
        delay = (snapshot.paused ? 150 : 40) - (received - started);
      }
    } catch (error) {
      if (disposed) return;
      const message = simulatorReason(error);
      if (message === sessionEnded) return change("ended", message);
      if (!active() || token !== revision) return;
      if (request) events.onError(reasons.get(message) ?? message);
      else if (
        phase === "live" &&
        message !== invalidFrame &&
        performance.now() - received < maxAge
      ) {
        // A busy bridge may reject a read even though the last pose is fresh.
        // Keep the 1.5 s watchdog armed. Never dispatch an edit queued behind
        // a failed read without verifying its target.
        if (pending) {
          pending = undefined;
          busy = false;
          events.onError(message);
          change("live");
        }
        delay = 150;
      } else {
        change("stale", message);
        delay = 450;
      }
    } finally {
      inFlight = false;
      if (active())
        next = window.setTimeout(pump, pending ? 0 : Math.max(0, delay));
    }
  }

  function onVisibilityChange() {
    if (disposed || phase === "ended") return;
    revision++;
    clearTimeout(next);
    change("loading");
    if (active()) void pump();
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
  void pump();
  return {
    edit(request: Edit) {
      if (!active() || phase !== "live" || busy || !frame) return;
      if (performance.now() - received >= maxAge) return stale();
      if (!stillApplicable(frame, frame, request)) return;
      pending = { ...request, matchEpoch: frame.matchEpoch };
      if (
        "id" in request &&
        request.type !== "applyPreset" &&
        request.id !== "ball"
      ) {
        pending.expectedGeneration = frame.robots.find(
          (r) => r.id === request.id,
        )!.generation;
      }
      busy = true;
      change("live");
      void pump();
    },
    dispose() {
      disposed = true;
      clearTimeout(next);
      clearTimeout(watchdog);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}
