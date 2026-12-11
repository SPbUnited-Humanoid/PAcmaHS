import type { GamepadSample } from "./gamepad";
import "./joystick.css";

type Controller = "motion" | "head";
type Channel = "xy" | "rotation";
type Position = { x: number; y: number };
type State = { mode: "spring" | "fixed" } & Record<Channel, Position>;
const zero = (): Position => ({ x: 0, y: 0 });
const initial = (): State => ({ mode: "spring", xy: zero(), rotation: zero() });
const controllers = { motion: initial(), head: initial() };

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
        <option value="spring">Возврат в 0</option>
        <option value="fixed">Фиксированный</option>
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
    <div class="joystick-note">Ввод −1…1 · команды отключены
      ${kind === "head" && feedback ? `<br>Факт: PITCH ${feedback.pitchRad.toFixed(2)} · YAW ${feedback.yawRad.toFixed(2)} rad` : ""}
      <div data-gamepad-status hidden></div>
    </div>
  </div>`;
}

const interruptInput = new WeakMap<HTMLElement, () => void>();
const gamepadInputs = new WeakMap<
  HTMLElement,
  (position: Position | null) => void
>();

// A layout edit can detach a captured element before the browser delivers
// pointerup/lostpointercapture to it.
export function finishJoystickGestures(container: HTMLElement): void {
  for (const pad of container.querySelectorAll<HTMLElement>(
    "[data-joystick-pad]",
  ))
    interruptInput.get(pad)?.();
}

const clamp = (n: number) => Math.min(1, Math.max(-1, n));

function gamepadAxis(value: number): number {
  const deadZone = 0.08;
  if (!Number.isFinite(value) || Math.abs(value) <= deadZone) return 0;
  return (
    Math.sign(value) * ((Math.abs(clamp(value)) - deadZone) / (1 - deadZone))
  );
}

export function updateJoystickGamepads(
  container: HTMLElement,
  sample: GamepadSample | null,
): void {
  for (const root of container.querySelectorAll<HTMLElement>(
    "[data-controller]",
  )) {
    const motion = root.dataset.controller === "motion";
    const status = root.querySelector<HTMLElement>("[data-gamepad-status]")!;
    let message = "Ввод с геймпада приостановлен";
    if (sample?.status === "connected")
      message =
        sample.name + (motion ? " · левый стик, L2/R2" : " · правый стик");
    else if (sample?.status === "waiting") message = "Подключи DualSense";
    else if (sample?.status === "unavailable")
      message = "Ввод с геймпада недоступен";
    if (status.textContent !== message) status.textContent = message;
    status.hidden = false;

    for (const pad of root.querySelectorAll<HTMLElement>(
      "[data-joystick-pad]",
    )) {
      const receive = gamepadInputs.get(pad);
      if (sample?.status !== "connected") {
        receive?.(null);
      } else {
        const rotation = pad.dataset.joystickPad === "rotation";
        const x = rotation
          ? sample.rotation
          : motion
            ? sample.leftX
            : sample.rightX;
        const y = rotation ? 0 : motion ? sample.leftY : sample.rightY;
        receive?.({ x: gamepadAxis(x), y: gamepadAxis(y) });
      }
    }
  }
}

export function bindJoystick(panel: HTMLElement): void {
  const root = panel.querySelector<HTMLElement>("[data-controller]");
  if (!root) return;
  const kind = root.dataset.controller as Controller;
  const state = controllers[kind];
  // Redrawing the panel also ends any drag on its detached input surface.
  if (state.mode === "spring") state.xy = state.rotation = zero();
  const mode = root.querySelector("select")!;
  const pads = [...root.querySelectorAll<HTMLElement>("[data-joystick-pad]")];
  mode.value = state.mode;

  const paint = () => {
    for (const pad of pads) {
      const { x, y } = state[pad.dataset.joystickPad as Channel];
      pad.style.setProperty("--joystick-x", String(x));
      pad.style.setProperty("--joystick-y", String(y));
    }
    const values =
      kind === "motion"
        ? { X: state.xy.x, Y: state.xy.y, THETA: state.rotation.x }
        : { PITCH: state.xy.y, YAW: state.xy.x };
    for (const [axis, number] of Object.entries(values))
      root.querySelector<HTMLElement>(`[data-axis="${axis}"]`)!.textContent = (
        Math.abs(number) < 0.005 ? 0 : number
      ).toFixed(2);
  };

  const center = (pad: HTMLElement) => {
    pad.dataset.centering = "true";
    state[pad.dataset.joystickPad as Channel] = zero();
    paint();
  };
  mode.addEventListener("change", () => {
    state.mode = mode.value === "fixed" ? "fixed" : "spring";
    if (state.mode === "spring") pads.forEach(center);
  });

  for (const pad of pads) {
    const channel = pad.dataset.joystickPad as Channel;
    let activePointer: number | null = null;
    const heldKeys = new Set<string>();
    let gamepadActive = false;
    let waitForNeutral = false;
    const yieldToLocalInput = () => {
      waitForNeutral ||= gamepadActive;
      gamepadActive = false;
    };
    const releaseGamepad = () => {
      if (!gamepadActive) return;
      gamepadActive = false;
      if (state.mode === "spring") center(pad);
    };
    gamepadInputs.set(pad, (point) => {
      if (!point) {
        waitForNeutral ||= gamepadActive;
        releaseGamepad();
      } else if (point.x === 0 && point.y === 0) {
        waitForNeutral = false;
        releaseGamepad();
      } else if (activePointer !== null || heldKeys.size) {
        waitForNeutral = true;
      } else if (!waitForNeutral) {
        gamepadActive = true;
        if (state[channel].x === point.x && state[channel].y === point.y)
          return;
        delete pad.dataset.centering;
        state[channel] = point;
        paint();
      }
    });
    const updatePointer = (event: PointerEvent) => {
      const box = pad.getBoundingClientRect();
      // Leave space for the handle at the edges; coordinates are always
      // normalized and are deliberately never sent to the robot.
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
      yieldToLocalInput();
      activePointer = event.pointerId;
      delete pad.dataset.centering;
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
      if (event.pointerId === activePointer) updatePointer(event);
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
      if (event.key === "Escape") {
        yieldToLocalInput();
        heldKeys.clear();
        const pointer = activePointer;
        activePointer = null;
        if (pointer !== null && pad.hasPointerCapture(pointer))
          pad.releasePointerCapture(pointer);
        center(pad);
      } else {
        const move = moves[event.key];
        if (!move) return;
        yieldToLocalInput();
        delete pad.dataset.centering;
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
      if (state.mode === "spring" && activePointer === null && !gamepadActive)
        center(pad);
    });
  }
  paint();
}
