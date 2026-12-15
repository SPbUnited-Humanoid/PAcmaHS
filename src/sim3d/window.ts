import { invoke } from "@tauri-apps/api/core";
import { applyAppearance } from "../themes/apply";
import { readAppearance } from "../themes/preferences";
import { simulatorPlayerLabel } from "../sim-match";
import { setOptions } from "../sim-field";
import { createSim3dViewport, type Sim3dCameraMode } from "../sim-3d-renderer";
import { markup } from "./controls";
import {
  connectScene,
  type Frame,
  type Phase,
  type Player,
  type Edit,
} from "./session";
import "./window.css";

const codeLabels = {
  inactive: "Код отключён",
  starting: "Запуск кода",
  running: "Код запущен",
  delayed: "Задержка кода",
  crashed: "Сбой кода",
};
const playerName = (id: string) =>
  id === "ball" ? "Мяч" : simulatorPlayerLabel(id);
const show = (element: HTMLElement, value: string) => {
  if (element.textContent !== value) element.textContent = value;
};

function clock(time: number) {
  const centiseconds = Math.round(time * 100);
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    two(Math.floor(centiseconds / 6000)) +
    ":" +
    two(Math.floor(centiseconds / 100) % 60) +
    "." +
    two(centiseconds % 100)
  );
}
function formatCoordinate(n: number) {
  return (Math.abs(n) < 0.005 ? 0 : n).toFixed(2).replace(".", ",");
}

export async function mountSimulator3D(host: HTMLElement) {
  const root = document.createElement("section");
  root.className = "sim3d";
  root.innerHTML = markup;
  const appearance = () =>
    applyAppearance(document.documentElement, readAppearance(), true);
  appearance();
  host.replaceChildren(root);
  const events = new AbortController();
  const { signal } = events;
  window.addEventListener("storage", appearance, { signal });

  const field = (key: string) =>
    root.querySelector<HTMLElement>('[data-field="' + key + '"]')!;
  const button = (key: string) =>
    root.querySelector<HTMLButtonElement>('button[data-action="' + key + '"]')!;
  const select = (key: string) =>
    root.querySelector<HTMLSelectElement>('select[data-action="' + key + '"]')!;
  const dialog = (key: string) =>
    root.querySelector<HTMLDialogElement>('[data-dialog="' + key + '"]')!;
  const stage = root.querySelector<HTMLElement>(".sim3d-viewport")!;
  const roster = root.querySelector<HTMLElement>(".sim3d-roster")!;
  const strength = root.querySelector<HTMLInputElement>("input")!;
  const confirm = dialog("confirm");
  const add = dialog("add");
  const rows = new Map<string, HTMLButtonElement>();
  const cameraModes: Sim3dCameraMode[] = ["free", "top", "follow"];
  let viewport: ReturnType<typeof createSim3dViewport> | undefined;
  let session: ReturnType<typeof connectScene> | undefined;
  let frame: Frame | undefined;
  let selected = "";
  let phase: Phase = "loading";
  let editable = false;
  let renderError = "";
  let liveMessage = "Подключение к матчу…";
  let pushMode = false;
  let preview = "";
  let confirmEdit: Edit | undefined;
  let lastAction = "";
  let timer: number | undefined;
  const current = () => frame?.robots.find((r) => r.id === selected);

  function dispose() {
    events.abort();
    clearTimeout(timer);
    session?.dispose();
    viewport?.dispose();
    root.remove();
  }
  function message() {
    const status = field("message");
    show(status, liveMessage || renderError);
    status.hidden = !status.textContent;
    for (const mode of [...cameraModes, "center"])
      button(mode).disabled = !viewport || !!renderError || !frame;
  }
  function feedback() {
    const error = field("error").textContent;
    show(field("feedback"), preview || lastAction);
    field("feedback").hidden = !!error;
    field("hint").hidden = !!error || !!preview || !!lastAction;
  }
  function report(error = "") {
    clearTimeout(timer);
    lastAction = "";
    show(field("error"), error);
    feedback();
  }
  function onApplied(request: Edit) {
    if (request.type === "applyForce") {
      const force = Math.hypot(request.fx, request.fy, request.fz);
      lastAction =
        playerName(request.id) +
        " · Толчок " +
        force.toFixed(1).replace(".", ",") +
        " Н";
    } else if (request.type === "resetRobot") {
      lastAction = playerName(request.id) + " · Поза сброшена";
    } else if (request.type === "applyPreset") {
      lastAction = "Расстановка применена";
    } else return;
    feedback();
    timer = window.setTimeout(() => {
      lastAction = "";
      feedback();
    }, 1600);
  }
  function edit(request: Edit) {
    if (!editable || !frame) return;
    if (request.type === "applyForce" && frame.paused) return;
    if (
      renderError &&
      ["moveRobot", "moveBall", "rotateRobot", "applyForce"].includes(
        request.type,
      )
    )
      return;
    report();
    session?.edit(request);
  }

  function setCamera(mode: Sim3dCameraMode) {
    for (const key of cameraModes)
      button(key).setAttribute("aria-pressed", String(key === mode));
  }
  function tool(force: boolean) {
    pushMode = force && !frame?.paused && phase === "live";
    viewport?.setForceMode(pushMode);
    button("move").setAttribute("aria-pressed", String(!pushMode));
    button("force").setAttribute("aria-pressed", String(pushMode));
  }
  function choose(id: string) {
    if (!frame || (id !== "ball" && !frame.robots.some((r) => r.id === id)))
      return;
    if (id !== selected) {
      selected = id;
      strength.max = id === "ball" ? "10" : "100";
      strength.value = id === "ball" ? "3" : "15";
      viewport?.setSelection(id);
      report();
    }
    renderInspector(frame);
    enable();
  }

  // One stable, keyboard-focusable row per entity, even at 25 updates/sec.
  function row(id: string, robot?: Player) {
    let item = rows.get(id);
    if (!item) {
      item = document.createElement("button");
      item.dataset.player = id;
      item.innerHTML = "<span></span><small></small>";
      item.addEventListener("click", () => choose(id));
      rows.set(id, item);
      const next = robot
        ? [...roster.querySelectorAll<HTMLButtonElement>("[data-player]")].find(
            (row) => row.dataset.player === "ball" || row.dataset.player! > id,
          )
        : undefined;
      roster.insertBefore(item, next ?? null);
    }
    const name = playerName(id);
    const failed = robot?.codeStatus === "crashed";
    const warning = robot?.codeStatus === "delayed" || robot?.fallen;
    const status = robot
      ? [
          robot.fallen ? "Упал" : "",
          failed
            ? "Сбой"
            : robot.codeStatus === "delayed"
              ? "Задержка"
              : robot.codeStatus === "starting"
                ? "Запуск"
                : robot.mode === "active"
                  ? "Рабочий"
                  : "Статичный",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    const description = robot
      ? [
          name,
          robot.mode === "active" ? "Рабочий" : "Статичный",
          codeLabels[robot.codeStatus],
          robot.fallen ? "Упал" : "На ногах",
          robot.active ? "Источник телеметрии" : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : name;
    if (item.title !== description) {
      item.title = description;
      item.setAttribute("aria-label", description);
    }
    if (item.dataset.team !== (robot?.team ?? "ball"))
      item.dataset.team = robot?.team ?? "ball";
    const severity = failed ? "error" : warning ? "warning" : "";
    if (item.dataset.severity !== severity) item.dataset.severity = severity;
    const pressed = String(id === selected);
    if (item.getAttribute("aria-pressed") !== pressed)
      item.setAttribute("aria-pressed", pressed);
    show(item.querySelector("span")!, name);
    show(item.querySelector("small")!, status);
  }
  function renderInspector(world: Frame) {
    for (const [id, item] of rows) {
      if (id !== "ball" && !world.robots.some((r) => r.id === id)) {
        item.remove();
        rows.delete(id);
      }
    }
    for (const robot of world.robots) row(robot.id, robot);
    row("ball");
    const robot = current();
    field("inspector").hidden = false;
    field("player").hidden = !robot;
    button("remove").hidden = !robot;
    show(field("selected"), playerName(selected));
    const { position } = robot ?? world.ball;
    for (const [index, name] of ["x", "y", "z"].entries())
      show(field(name), formatCoordinate(position[index]));
    if (robot) {
      if (select("mode").value !== robot.mode)
        select("mode").value = robot.mode;
      show(field("yaw"), Math.round((robot.yaw * 180) / Math.PI) + "°");
      const code = field("code");
      code.dataset.severity =
        robot.codeStatus === "crashed"
          ? "error"
          : robot.fallen || robot.codeStatus === "delayed"
            ? "warning"
            : "";
      show(
        code,
        [
          codeLabels[robot.codeStatus],
          robot.fallen ? "Упал" : "На ногах",
          robot.active ? "Источник данных" : "",
        ]
          .filter(Boolean)
          .join(" · "),
      );
    }
    setOptions(select("preset"), world.presets);
  }
  function enable() {
    const robot = current();
    const forceDisabled = !editable || !!frame?.paused || !!renderError;
    button("pause").disabled =
      button("restart").disabled =
      select("speed").disabled =
        !editable;
    button("step").disabled = !editable || !frame?.paused;
    button("move").disabled = !editable || !!renderError;
    button("force").disabled = button("push").disabled = forceDisabled;
    select("mode").disabled = button("upright").disabled = !editable || !robot;
    button("left").disabled = button("right").disabled =
      !editable || !robot || robot.fallen || !!renderError;
    button("remove").disabled =
      !editable ||
      !robot ||
      !frame ||
      frame.robots.length <= frame.robotCount.min;
    button("apply").disabled = select("preset").disabled =
      !editable || !frame?.presets.length;
    button("add").disabled =
      !editable || !frame || frame.robots.length >= frame.robotCount.max;
    const team = select("team");
    for (const option of team.options) {
      option.disabled =
        !frame ||
        frame.robots.filter((r) => r.team === option.value).length >= 3;
    }
    if (!team.value || team.selectedOptions[0]?.disabled)
      team.value = [...team.options].find((o) => !o.disabled)?.value ?? "";
    button("create").disabled = button("add").disabled || !team.value;
    button("confirm").disabled = !editable;
  }
  function onState(next: Phase, busy: boolean, detail: string) {
    const enabled = next === "live" && !busy;
    const changed = phase !== next || enabled !== editable;
    if (
      next === "live" &&
      !changed &&
      root.dataset.state === (frame?.paused ? "paused" : "live")
    )
      return;
    phase = next;
    editable = enabled;
    if (next !== "live") {
      preview = "";
      tool(false);
      for (const d of [confirm, add]) if (d.open) d.close();
      report();
    }
    if (changed) {
      viewport?.setEditable(enabled && !renderError);
      feedback();
    }
    const label =
      phase === "ended"
        ? "Матч завершён"
        : phase === "stale"
          ? "Нет связи"
          : phase === "loading"
            ? "Подключение"
            : frame?.paused
              ? "Пауза"
              : "Идёт матч";
    show(field("state"), label);
    const state = phase === "live" && frame?.paused ? "paused" : phase;
    if (root.dataset.state !== state) root.dataset.state = state;
    liveMessage =
      next === "ended"
        ? "Сеанс завершён. Открой новую сцену из панели «Поле»."
        : next === "loading"
          ? "Подключение к матчу…"
          : next === "stale"
            ? (frame ? "Показана последняя сцена. " : "") + detail
            : "";
    message();
    enable();
  }
  function onFrame(world: Frame) {
    const differentRoster =
      frame &&
      (world.matchEpoch !== frame.matchEpoch ||
        world.robots.length !== frame.robots.length ||
        world.robots.some(
          (r, i) =>
            r.id !== frame!.robots[i].id ||
            r.generation !== frame!.robots[i].generation,
        ));
    if (differentRoster) {
      if (confirm.open) confirm.close();
      if (add.open) add.close();
      tool(false);
      preview = "";
      viewport?.setEditable(false);
    }
    const previous = frame;
    frame = world;
    show(field("time"), clock(world.matchTime));
    if (previous?.paused !== world.paused) {
      show(
        button("pause").querySelector("span")!,
        world.paused ? "Продолжить" : "Пауза",
      );
      button("pause")
        .querySelector("path")!
        .setAttribute(
          "d",
          world.paused ? "M3 2l11 6-11 6z" : "M3 2h3v12H3zm7 0h3v12h-3z",
        );
      if (world.paused) tool(false);
    }
    if (select("speed").value !== String(world.speed))
      select("speed").value = String(world.speed);
    viewport?.update(world);
    if (!selected || (selected !== "ball" && !current()))
      choose(world.robots.find((r) => r.active)!.id);
    else renderInspector(world);
    if (differentRoster) {
      viewport?.setEditable(editable && !renderError);
      feedback();
    }
    if (
      differentRoster ||
      current()?.fallen !==
        previous?.robots.find((r) => r.id === selected)?.fallen
    )
      enable();
  }

  const click = (key: string, fn: () => void) =>
    button(key).addEventListener("click", fn);
  for (const key of cameraModes)
    click(key, () => {
      viewport?.setCameraMode(key);
      setCamera(key);
    });
  click("center", () => viewport?.recenter());
  click("move", () => tool(false));
  click("force", () => tool(true));
  click("help", () => dialog("help").showModal());
  click("pause", () => edit({ type: "setPaused", paused: !frame?.paused }));
  click("step", () => edit({ type: "step" }));
  select("speed").onchange = () => {
    const speed = Number(select("speed").value) as Frame["speed"];
    if (frame) select("speed").value = String(frame.speed);
    edit({ type: "setSpeed", speed });
  };
  select("mode").onchange = () => {
    const robot = current();
    if (!robot) return;
    const mode = select("mode").value as Player["mode"];
    select("mode").value = robot.mode;
    edit({ type: "setRobotMode", id: selected, mode });
  };
  click("apply", () =>
    edit({ type: "applyPreset", id: select("preset").value }),
  );
  click("upright", () => edit({ type: "resetRobot", id: selected }));
  for (const [key, direction] of [
    ["left", 1],
    ["right", -1],
  ] as const)
    click(key, () => {
      const robot = current();
      if (!robot || robot.fallen) return;
      const angle = robot.yaw + (direction * Math.PI) / 12;
      edit({
        type: "rotateRobot",
        id: selected,
        yaw: Math.atan2(Math.sin(angle), Math.cos(angle)),
      });
    });
  click("push", () => {
    if (!strength.reportValidity()) return;
    const axis = Number(select("axis").value),
      force = [0, 0, 0];
    force[Math.floor(axis / 2)] =
      strength.valueAsNumber * (axis % 2 === 0 ? 1 : -1);
    edit({
      type: "applyForce",
      id: selected,
      fx: force[0],
      fy: force[1],
      fz: force[2],
    });
  });
  click("add", () => add.showModal());
  click("create", () => {
    add.close();
    edit({
      type: "addRobot",
      team: select("team").value as Player["team"],
      mode: select("initial").value as Player["mode"],
    });
  });
  function ask(command: Edit, title: string, detail: string, action: string) {
    confirmEdit = command;
    show(confirm.querySelector("h2")!, title);
    show(confirm.querySelector("p")!, detail);
    show(button("confirm"), action);
    confirm.showModal();
  }
  click("remove", () =>
    ask(
      { type: "removeRobot", id: selected },
      "Убрать с поля?",
      playerName(selected) + " будет удалён из матча.",
      "Удалить",
    ),
  );
  click("restart", () =>
    ask(
      { type: "resetMatch" },
      "Сбросить матч?",
      "Время обнулится. Мяч и роботы вернутся на стартовые позиции. Состав сохранится.",
      "Сбросить",
    ),
  );
  click("confirm", () => {
    confirm.close();
    if (confirmEdit) edit(confirmEdit);
  });
  // Before the first click the native webview sends keys to <body>. Keep
  // Space and punctuation native inside buttons, lists, fields and dialogs.
  document.addEventListener(
    "keydown",
    (event) => {
      const target = event.target;
      const inScene =
        target === document.body ||
        stage.contains(target as Node) ||
        // For one task after Escape, WebKit can still send events to the
        // close button of a now-hidden dialog instead of the previous body.
        (target instanceof Element && target.closest("dialog:not([open])"));
      if (
        !inScene ||
        event.defaultPrevented ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.repeat ||
        event.isComposing ||
        root.querySelector("dialog[open]")
      )
        return;
      if (event.key === "?") {
        event.preventDefault();
        button("help").click();
      } else if (event.code === "Space" || event.code === "Period") {
        event.preventDefault();
        button(event.code === "Space" ? "pause" : "step").click();
      }
    },
    { signal },
  );
  // This is a separate, simulation-only entrypoint: no K1 connection, no
  // simulation startup, and no "current" session lookup after this handshake.
  onState("loading", false, "");
  let sessionId: string;
  try {
    sessionId = await invoke<string>("k1_simulator_3d_session");
    if (!sessionId || typeof sessionId !== "string") throw new Error();
  } catch {
    onState("ended", false, "");
    return dispose;
  }
  try {
    viewport = createSim3dViewport(stage, {
      onSelect: choose,
      onMove(id, x, y) {
        edit(
          id === "ball"
            ? { type: "moveBall", x, y }
            : { type: "moveRobot", id, x, y },
        );
      },
      onForce(id, fx, fy, fz) {
        edit({ type: "applyForce", id, fx, fy, fz });
      },
      onError(error) {
        renderError = error ?? "";
        if (renderError) tool(false);
        viewport?.setEditable(editable && !renderError);
        message();
        enable();
      },
      onModeChange: setCamera,
      onBlocked: () => report("Место недоступно."),
      onPreview(point) {
        preview = point
          ? point.blocked
            ? "Место недоступно"
            : "X " +
              formatCoordinate(point.x) +
              " м · Y " +
              formatCoordinate(point.y) +
              " м"
          : "";
        feedback();
      },
      onForcePreview(force) {
        preview = force === null ? "" : "Толчок · " + force.toFixed(1) + " Н";
        feedback();
      },
    });
  } catch {
    renderError = "Не удалось открыть 3D-сцену. Проверь поддержку WebGL 2.";
  }
  session = connectScene(sessionId, {
    onFrame,
    onState,
    onError: report,
    onApplied,
  });
  return dispose;
}
