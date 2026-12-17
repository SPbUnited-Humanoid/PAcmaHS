import { liveDualSense } from "./dualsense";
import { heldJoystick } from "./joystick";
import {
  closeLiveK1,
  exchangeLiveK1,
  openLiveK1,
  type K1Profile,
  type K1SshRequest,
  type LiveK1Action,
  type LiveK1Axes,
  type LiveK1Command,
  type LiveK1Mode,
  type LiveK1Session,
} from "./k1-client";

type Discrete = Extract<LiveK1Command, { type: "mode" | "action" }>;
const observeEvery = 120;
const streamEvery = 50;
const confirmationTimeout = 2_500;
function errorMessage(error: unknown) {
  if (typeof error === "string" && error) return error;
  if (
    error &&
    typeof error === "object" &&
    "kind" in error &&
    "message" in error &&
    typeof error.message === "string"
  )
    return error.message;
  return "Связь со штатным SDK K1 потеряна.";
}

export function createLiveK1Control(options: {
  target: () => K1Profile | undefined;
  panel: () => HTMLElement | undefined;
  joystick: (kind: "motion" | "head") => HTMLElement | undefined;
  cancelGestures: () => void;
  render: () => void;
  confirm: (message: string) => Promise<boolean>;
  credentials: (
    robotId: string,
    username: string,
    message: string,
  ) => Promise<K1SshRequest | undefined>;
}) {
  let opening: string | undefined;
  let active:
    (LiveK1Session & { robotId: string; observedAt: number }) | undefined;
  let revision = 0;
  let timer: number | undefined;
  let pending:
    { command: Discrete; deadline: number; sent: boolean } | undefined;
  let gamepadSession: number | undefined;
  let gamepadState: "release" | "neutral" | "held" = "release";
  let streaming: "screen" | "gamepad" | undefined;
  let headStreaming = false;
  let message: { text: string; blocked: boolean } | undefined;

  function report(text: string, blocked = false) {
    message = { text, blocked };
    options.render();
  }
  function resetInput() {
    options.cancelGestures();
    gamepadSession = undefined;
    gamepadState = "release";
    streaming = undefined;
    headStreaming = false;
  }
  function close(reason?: string) {
    if (!active && !opening) return;
    const sessionId = active?.sessionId;
    ++revision;
    clearTimeout(timer);
    active = undefined;
    pending = undefined;
    opening = undefined;
    resetInput();
    if (sessionId) void closeLiveK1(sessionId).catch(() => undefined);
    report(reason ?? "Управление K1 отключено.", !!reason);
  }
  function context() {
    const panel = options.panel();
    if (document.hidden || !panel?.isConnected || panel.closest("[hidden]"))
      return undefined;
    return options.target();
  }
  function update() {
    if (active && context()?.id !== active.robotId)
      close("Источник K1 изменился.");
    else if (opening && context()?.id !== opening)
      close("Источник K1 изменился.");
  }
  const blurred = () => close("Управление отключено при потере фокуса.");
  window.addEventListener("blur", blurred);
  window.addEventListener("pagehide", blurred);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) blurred();
  });

  function fresh() {
    return active &&
      context()?.id === active.robotId &&
      performance.now() - active.observedAt < 400
      ? active.status
      : undefined;
  }
  function chooseAxes(): { source: "screen" | "gamepad"; axes: LiveK1Axes } {
    const gamepad = liveDualSense();
    if (gamepad?.session !== gamepadSession) gamepadState = "release";
    gamepadSession = gamepad?.session;
    if (gamepad) {
      const neutral = Object.values(gamepad.axes).every((axis) => axis === 0);
      if (!gamepad.held) gamepadState = neutral ? "neutral" : "release";
      else if (gamepadState === "neutral")
        gamepadState = neutral ? "held" : "release";
      if (gamepadState === "held") {
        const { walkX, walkY, turn, headX, headY } = gamepad.axes;
        return {
          source: "gamepad",
          axes: {
            walk: { x: walkX, y: walkY, turn },
            head: headX || headY ? { x: headX, y: headY } : undefined,
          },
        };
      }
    }
    const walking = heldJoystick(options.joystick("motion"));
    const head = heldJoystick(options.joystick("head"))?.xy;
    return {
      source: "screen",
      axes: {
        walk:
          walking?.xy || walking?.turn !== undefined
            ? {
                x: walking?.xy?.x ?? 0,
                y: walking?.xy?.y ?? 0,
                turn: walking?.turn ?? 0,
              }
            : undefined,
        head,
      },
    };
  }

  function nextCommand(): LiveK1Command {
    if (pending) return pending.sent ? { type: "status" } : pending.command;
    const status = fresh();
    const { source, axes } = chooseAxes();
    const walk = status?.walk ? axes.walk : undefined;
    const head = status?.head ? axes.head : undefined;
    const moving = !!(walk?.x || walk?.y || walk?.turn || head?.x || head?.y);
    if (streaming && streaming !== source) {
      const centerHead = headStreaming && !!status?.head;
      resetInput();
      return { type: "stop", centerHead };
    }
    if (status?.mode && moving) {
      streaming = source;
      headStreaming = !!(head?.x || head?.y);
      return { type: "axes", expectedMode: status.mode, walk, head };
    }
    if (streaming) {
      const centerHead = headStreaming && !!status?.head;
      streaming = undefined;
      headStreaming = false;
      return { type: "stop", centerHead };
    }
    return { type: "status" };
  }

  async function poll() {
    update();
    const session = active;
    if (!session) return;
    const command = nextCommand();
    const started = performance.now();
    const deadline = window.setTimeout(
      () => {
        if (session === active) close("Штатный SDK K1 не ответил вовремя.");
      },
      command.type === "mode" || command.type === "action" ? 1600 : 400,
    );
    try {
      const reply = await exchangeLiveK1(session.sessionId, command);
      if (session !== active) return;
      update();
      if (session !== active) return;
      if (!reply.status || typeof reply.accepted !== "boolean")
        throw new Error("K1 response");
      // A discrete write ACK can never change the selected mode in the UI.
      if (command.type !== "mode" && command.type !== "action") {
        session.status = reply.status;
        session.observedAt = started;
      }
      if (!reply.accepted) {
        pending = undefined;
        resetInput();
        report(reply.refusal ?? "K1 отклонил команду.", true);
      } else if (command.type === "action") {
        pending = undefined;
        report("K1 принял действие.");
      } else if (command.type === "mode" && pending) {
        pending.sent = true;
        pending.deadline = performance.now() + confirmationTimeout;
        report(`K1 принял запрос. Жду режим ${command.mode}…`);
      } else if (pending?.sent && pending.command.type === "mode") {
        const { mode, expectedMode } = pending.command;
        if (fresh()?.mode === mode) {
          pending = undefined;
          resetInput();
          report(`K1 подтвердил режим ${mode}.`);
        } else if (
          (fresh()?.mode && fresh()!.mode !== expectedMode) ||
          performance.now() >= pending.deadline
        ) {
          pending = undefined;
          resetInput();
          report(`K1 не подтвердил режим ${mode}.`, true);
        }
      }
      options.render();
      const joystick = options.joystick("motion") || options.joystick("head");
      const delay = pending
        ? pending.sent
          ? observeEvery
          : 0
        : joystick
          ? streamEvery
          : observeEvery;
      timer = window.setTimeout(
        () => void poll(),
        Math.max(0, delay - (performance.now() - started)),
      );
    } catch (error) {
      if (session === active) close(errorMessage(error));
    } finally {
      clearTimeout(deadline);
    }
  }

  async function toggle() {
    if (active || opening) return close();
    const target = context();
    if (!target) return;
    const run = ++revision;
    opening = target.id;
    const stillSelected = () => run === revision && context()?.id === target.id;
    let ssh: K1SshRequest | undefined;
    while (stillSelected()) {
      report("Подключаюсь к штатному SDK K1…");
      const deadline = window.setTimeout(() => {
        if (run === revision)
          close("Подключение управления K1 не подтвердилось вовремя.");
      }, 11_000);
      try {
        const next = await openLiveK1(target.id, ssh);
        if (!stillSelected()) {
          void closeLiveK1(next.sessionId).catch(() => undefined);
          if (run === revision) close("Источник K1 изменился.");
          return;
        }
        resetInput();
        active = { ...next, robotId: target.id, observedAt: performance.now() };
        opening = undefined;
        report("");
        void poll();
        return;
      } catch (error) {
        clearTimeout(deadline);
        if (!stillSelected()) return;
        if (
          error &&
          typeof error === "object" &&
          "kind" in error &&
          error.kind === "credentials"
        ) {
          const user =
            "username" in error && typeof error.username === "string"
              ? error.username
              : "booster";
          ssh = await options.credentials(target.id, user, errorMessage(error));
          if (ssh) continue;
          if (stillSelected()) close();
          return;
        }
        opening = undefined;
        report(errorMessage(error), true);
        return;
      } finally {
        clearTimeout(deadline);
      }
    }
  }

  function allowed(type: "mode" | "action", value: string) {
    const status = fresh();
    const choices: readonly string[] | undefined =
      type === "mode" ? status?.modes : status?.actions;
    return !pending && !streaming && (choices?.includes(value) ?? false);
  }

  async function request(
    type: "mode" | "action",
    value: LiveK1Mode | LiveK1Action,
  ) {
    const session = active;
    const mode = fresh()?.mode;
    if (!session || !mode || !allowed(type, value)) {
      report("Команда недоступна в текущем состоянии K1.", true);
      return;
    }
    const text =
      value === "DAMP"
        ? "Перевести K1 в DAMP? Робот перестанет удерживать стойку. Подтверди, что он на опоре."
        : type === "mode" && mode === "DAMP"
          ? "Перевести K1 в PREP? Подтверди, что робот стоит на ровной поверхности и поддержан."
          : value === "stand"
            ? "Запустить подъём K1? Убедись, что рядом нет людей и препятствий."
            : null;
    if (text && !(await options.confirm(text))) return;
    if (session !== active || fresh()?.mode !== mode || !allowed(type, value))
      return;
    const command: Discrete =
      type === "mode"
        ? { type, mode: value as LiveK1Mode, expectedMode: mode }
        : { type, action: value as LiveK1Action, expectedMode: mode };
    resetInput();
    pending = { command, sent: false, deadline: 0 };
    report("Отправляю команду K1…");
  }

  return {
    toggle,
    update,
    close,
    request,
    allowed,
    status: fresh,
    active: () => active,
    opening: () => opening,
    message: () => message,
  };
}

export type LiveK1Control = ReturnType<typeof createLiveK1Control>;
