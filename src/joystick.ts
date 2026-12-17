import "./joystick.css";
import {
  dualSenseInput,
  dualSenseMoving,
  onDualSenseInput,
} from "./dualsense-input";

type Controller = "motion" | "head";
type Channel = "xy" | "rotation";
type Position = { x: number; y: number };
type State = { mode: "spring" | "fixed" } & Record<Channel, Position>;
const zero = (): Position => ({ x: 0, y: 0 });
const initial = (): State => ({ mode: "spring", xy: zero(), rotation: zero() });
const controllers = { motion: initial(), head: initial() };

const repaint = new WeakMap<HTMLElement, () => void>();
onDualSenseInput(() => {
  document
    .querySelectorAll<HTMLElement>("[data-controller]")
    .forEach((root) => repaint.get(root)?.());
});

export function formatHeadFeedback(feedback: {
  pitchRad: number;
  yawRad: number;
}): string {
  return `Факт: PITCH ${feedback.pitchRad.toFixed(2)} · YAW ${feedback.yawRad.toFixed(2)} rad`;
}

export function joystickMarkup(
  kind: Controller,
  feedback?: { pitchRad: number; yawRad: number },
): string {
  const planar = (channel: Channel, label: string) =>
    `<div class="joystick-pad" data-joystick-pad="${channel}" tabindex="0"
      role="group" aria-label="${label}. Стрелки перемещают, Escape сбрасывает."><i aria-hidden="true"></i></div>`;
  const axes = kind === "motion" ? ["X", "Y", "THETA"] : ["PITCH", "YAW"];
  return `<div class="joystick" data-controller="${kind}">
    <label class="joystick-mode">Режим
      <select aria-label="${kind === "motion" ? "Режим движения" : "Режим головы"}">
        <option value="spring">Возврат в центр</option>
        <option value="fixed">Фиксация</option>
      </select>
    </label>
    <div class="joystick-pads">
      ${planar("xy", kind === "motion" ? "Перемещение" : "Наклон и поворот головы")}
      ${kind === "motion" ? planar("rotation", "Поворот") : ""}
    </div>
    <dl class="joystick-values">${axes
      .map(
        (axis) =>
          `<div><dt>${axis}</dt><dd data-axis="${axis}">0.00</dd></div>`,
      )
      .join("")}</dl>
    <div class="joystick-note">Ввод −1…1
      ${kind === "head" ? `<div data-head-feedback${feedback ? "" : " hidden"}>${feedback ? formatHeadFeedback(feedback) : ""}</div>` : ""}
    </div>
  </div>`;
}

const interruptInput = new WeakMap<HTMLElement, () => void>();
const heldInput = new WeakMap<
  HTMLElement,
  () => { xy?: Position; turn?: number }
>();

export function heldJoystick(panel?: HTMLElement) {
  if (!panel?.isConnected || panel.closest("[hidden]")) return undefined;
  return heldInput.get(panel)?.();
}

// A layout edit can detach a captured element before the browser delivers
// pointerup/lostpointercapture to it.
export function finishJoystickGestures(container: HTMLElement): void {
  for (const pad of container.querySelectorAll<HTMLElement>(
    "[data-joystick-pad]",
  ))
    interruptInput.get(pad)?.();
}

const clamp = (n: number) => Math.min(1, Math.max(-1, n));

export function bindJoystick(panel: HTMLElement, onInput?: () => void): void {
  const root = panel.querySelector<HTMLElement>("[data-controller]");
  if (!root) return;
  const kind = root.dataset.controller as Controller;
  const state = controllers[kind];
  // Redrawing the panel also ends any drag on its detached input surface.
  if (state.mode === "spring") state.xy = state.rotation = zero();
  const mode = root.querySelector("select")!;
  const pads = [...root.querySelectorAll<HTMLElement>("[data-joystick-pad]")];
  mode.value = state.mode;
  const held: Partial<Record<Channel, () => boolean>> = {};
  heldInput.set(panel, () => {
    if (state.mode !== "spring") return {};
    return {
      xy: held.xy?.() ? state.xy : undefined,
      turn: held.rotation?.() ? state.rotation.x : undefined,
    };
  });

  let mirroring = false;
  let wasGamepadMoving = false;
  const useManual = () => {
    if (!dualSenseMoving(dualSenseInput())) mirroring = false;
  };
  const paint = () => {
    const sample = dualSenseInput();
    if (!sample) mirroring = false;
    else if (dualSenseMoving(sample)) mirroring = true;
    const hardware = mirroring ? sample : null;
    const xy = hardware
      ? kind === "motion"
        ? { x: hardware.walkX, y: hardware.walkY }
        : { x: hardware.headX, y: hardware.headY }
      : state.xy;
    const rotation = hardware ? { x: hardware.turn, y: 0 } : state.rotation;
    const gamepadMoving =
      !!hardware && Boolean(xy.x || xy.y || (kind === "motion" && rotation.x));
    if (gamepadMoving && !wasGamepadMoving) onInput?.();
    wasGamepadMoving = gamepadMoving;
    for (const pad of pads) {
      const point = pad.dataset.joystickPad === "rotation" ? rotation : xy;
      pad.toggleAttribute(
        "data-gamepad-active",
        !!hardware && !!(point.x || point.y),
      );
      pad.style.setProperty("--joystick-x", String(point.x));
      pad.style.setProperty("--joystick-y", String(point.y));
    }
    const values =
      kind === "motion"
        ? { X: xy.x, Y: xy.y, THETA: rotation.x }
        : { PITCH: xy.y, YAW: xy.x };
    for (const [axis, number] of Object.entries(values))
      root.querySelector<HTMLElement>(`[data-axis="${axis}"]`)!.textContent = (
        Math.abs(number) < 0.005 ? 0 : number
      ).toFixed(2);
  };

  const returnAnimations = new WeakMap<HTMLElement, Animation>();
  const stopReturn = (pad: HTMLElement) => {
    returnAnimations.get(pad)?.cancel();
    returnAnimations.delete(pad);
  };
  const center = (pad: HTMLElement) => {
    const channel = pad.dataset.joystickPad as Channel;
    const wasMoved = state[channel].x !== 0 || state[channel].y !== 0;
    const knob = pad.querySelector("i")!;
    // Get the start from the current layout. A CSS transition may not start
    // when the drag and release are coalesced into a single WebView frame.
    const position = () => {
      const { left, top } = getComputedStyle(knob);
      return { left, top };
    };
    const from =
      wasMoved &&
      !mirroring &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      knob.getClientRects().length
        ? position()
        : null;
    if (wasMoved) stopReturn(pad);
    state[channel] = zero();
    paint();
    if (!from) return;
    const target = position();
    if (target.left === from.left && target.top === from.top) return;
    returnAnimations.set(
      pad,
      knob.animate([from, target], {
        duration: 160,
        easing: "ease-out",
      }),
    );
  };
  mode.addEventListener("change", () => {
    useManual();
    state.mode = mode.value === "fixed" ? "fixed" : "spring";
    if (state.mode === "spring") pads.forEach(center);
  });

  for (const pad of pads) {
    const channel = pad.dataset.joystickPad as Channel;
    let activePointer: number | null = null;
    const heldKeys = new Set<string>();
    held[channel] = () => activePointer !== null || heldKeys.size > 0;
    const updatePointer = (event: PointerEvent) => {
      useManual();
      const box = pad.getBoundingClientRect();
      // Leave space for the handle at the edges and keep axes normalized.
      const unit = (offset: number, extent: number) =>
        clamp((offset - extent / 2) / Math.max(1, extent / 2 - 7));
      state[channel] = {
        x: unit(event.clientX - box.left, box.width),
        y: channel === "xy" ? -unit(event.clientY - box.top, box.height) : 0,
      };
      paint();
    };
    pad.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || activePointer !== null) return;
      activePointer = event.pointerId;
      onInput?.();
      stopReturn(pad);
      pad.focus({ preventScroll: true });
      pad.setPointerCapture(event.pointerId);
      updatePointer(event);
      event.preventDefault();
    });
    pad.addEventListener("pointermove", (event) => {
      if (event.pointerId === activePointer) updatePointer(event);
    });
    const finish = (event: PointerEvent) => {
      if (event.pointerId !== activePointer) return;
      activePointer = null;
      if (state.mode === "spring") center(pad);
    };
    pad.addEventListener("pointerup", (event) => {
      if (event.pointerId === activePointer && state.mode === "fixed")
        updatePointer(event);
      finish(event);
    });
    interruptInput.set(pad, () => {
      if (activePointer === null && !heldKeys.size) return;
      const pointer = activePointer;
      activePointer = null;
      heldKeys.clear();
      if (pointer !== null && pad.hasPointerCapture(pointer))
        pad.releasePointerCapture(pointer);
      if (state.mode === "spring") center(pad);
    });
    pad.addEventListener("pointercancel", finish);
    pad.addEventListener("lostpointercapture", finish);

    const moves: Record<string, Position> = {
      ArrowLeft: { x: -0.1, y: 0 },
      ArrowRight: { x: 0.1, y: 0 },
      ...(channel === "xy"
        ? { ArrowDown: { x: 0, y: -0.1 }, ArrowUp: { x: 0, y: 0.1 } }
        : {}),
    };
    pad.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || moves[event.key]) useManual();
      if (event.key === "Escape") {
        heldKeys.clear();
        const pointer = activePointer;
        activePointer = null;
        if (pointer !== null && pad.hasPointerCapture(pointer))
          pad.releasePointerCapture(pointer);
        center(pad);
      } else {
        const move = moves[event.key];
        if (!move) return;
        if (event.repeat && !heldKeys.has(event.key)) return;
        if (!event.repeat) onInput?.();
        stopReturn(pad);
        heldKeys.add(event.key);
        const point = state[channel];
        state[channel] = {
          x: clamp(point.x + move.x),
          y: clamp(point.y + move.y),
        };
        paint();
      }
      event.preventDefault();
    });
    pad.addEventListener("keyup", (event) => {
      if (
        heldKeys.delete(event.key) &&
        !heldKeys.size &&
        state.mode === "spring"
      )
        center(pad);
    });
    pad.addEventListener("blur", () => {
      heldKeys.clear();
      if (state.mode === "spring" && activePointer === null) center(pad);
    });
  }
  repaint.set(root, paint);
  paint();
}
