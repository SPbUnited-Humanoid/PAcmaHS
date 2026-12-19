import type { SimBodyMode } from "./sim-body-mode";
import {
  simulatorPlayerLabel,
  type MatchConfig,
  type SimulatorPlayer,
} from "./sim-match";
import "./sim-field.css";

type Point = { x: number; y: number };
type Team = "blue" | "red";
type Mode = "active" | "static";
type Robot = Point & {
  id: string;
  yaw: number;
  generation?: number;
  active: boolean; // Telemetry source, not the mode of its simulator process.
  team: Team;
  mode: Mode;
  bodyMode?: SimBodyMode;
  bodyModeRevision?: number;
  fallen: boolean;
  codeStatus: "inactive" | "starting" | "running" | "delayed" | "crashed";
};

const modeLabels = { active: "Рабочий", static: "Статичный" };
const codeLabels = {
  inactive: "Код отключён",
  starting: "Код: запуск",
  running: "Код запущен",
  delayed: "Задержка кода",
  crashed: "Сбой кода",
};
const perTeam = 3;
const robotName = simulatorPlayerLabel;

function describe(r: Robot) {
  return [
    robotName(r.id),
    modeLabels[r.mode],
    codeLabels[r.codeStatus],
    r.fallen ? "Упал" : "На ногах",
    ...(r.active ? ["Источник телеметрии"] : []),
  ].join(", ");
}
const modeOptions = `<option value="static">${modeLabels.static}</option><option value="active">${modeLabels.active}</option>`;

const cameraRates = [5, 10, 15, 20, 25, 30];
const speeds = [25, 50, 100, 150, 200];
const decimal = new Intl.NumberFormat("ru", { maximumFractionDigits: 2 });
const times = (number: number) => "×" + decimal.format(number);
const slowHint =
  "Симуляция медленнее заданной: не хватает времени на физику и рендер. Запланированные кадры не пропускаются. Снизьте скорость симуляции.";

type Timing = {
  cameraFps: number;
  speedPercent: number;
  actualFps: number | null;
  actualFactor: number | null;
  limited: boolean;
  camera: boolean;
};

export type WorldSnapshot = {
  field: { length: number; width: number };
  robots: Robot[];
  ball: Point;
  robotCount: { min: number; max: number };
  telemetrySource?: SimulatorPlayer;
  timing?: Timing;
  matchEpoch?: number;
  paused?: boolean;
  presets: { id: string; label: string }[];
};

type FieldAction =
  | { type: "snapshot" }
  | { type: "setTiming"; cameraFps: number; speedPercent: number }
  | ({ type: "configureMatch" } & MatchConfig)
  | { type: "addRobot"; team: Team; mode: Mode }
  | { type: "removeRobot"; id: string }
  | { type: "setRobotMode"; id: string; mode: Mode }
  | ({ type: "moveRobot"; id: string } & Point)
  | ({ type: "moveBall" } & Point)
  | { type: "applyPreset"; id: string }
  | { type: "resetRobot"; id: string };

export type SimRequest = FieldAction & {
  matchEpoch?: number;
  expectedGeneration?: number;
};

export type SimFieldHandle = {
  setSceneAvailable(available: boolean): void;
  refresh(): void;
  setPaused(paused: boolean): void;
  dispose(): void;
};

const markup = `
  <div class="sim-field-heading">
    <span class="sim-field-title"><strong>Поле</strong><span class="sim-field-pause" role="status" title="Продолжить матч можно в 3D-окне"></span></span>
    <output aria-label="Роботов в командах"><span data-team="blue"></span><span data-team="red"></span></output>
  </div>
  <div class="sim-field-body" hidden>
    <div class="sim-timing" aria-label="Темп симулятора" hidden>
      <label>Скорость <select data-sim-speed aria-label="Скорость симуляции">
        ${speeds.map((speed) => `<option value="${speed}">${times(speed / 100)}</option>`).join("")}
      </select></label>
      <div class="sim-timing-rate">
        <output data-sim-rate aria-label="Фактическая скорость симуляции и FPS камеры"></output>
        <span class="sim-timing-warning" tabindex="0" aria-label="${slowHint}" title="${slowHint}" hidden>⚠ Темп ниже заданного</span>
      </div>
    </div>
    <div class="sim-field-team" role="group" aria-label="Новый робот">
      <select aria-label="Команда нового робота" title="Команда нового робота">
        <option value="blue">Синие</option><option value="red">Красные</option>
      </select>
      <select aria-label="Режим нового робота" title="Запуск встроенного кода симулятора для нового робота">${modeOptions}</select>
      <button type="button" aria-label="Добавить робота">+</button>
    </div>
    <div class="sim-field-map">
      <div class="sim-field-pitch" role="group" aria-label="Положение роботов и мяча">
        <svg aria-hidden="true" viewBox="-7 -4.5 14 9" preserveAspectRatio="none">
          <rect x="-7" y="-4.5" width="14" height="9" />
          <path d="M0 -4.5V4.5 M-7 -3H-4V3H-7 M7 -3H4V3H7 M-7 -2H-6V2H-7 M7 -2H6V2H7"/>
          <path class="sim-field-goals" d="M-7 -1.3H-7.5V1.3H-7 M7 -1.3H7.5V1.3H7"/>
          <circle r="1.5" />
          <circle r=".07" fill="currentColor"/>
          <circle cx="-5" r=".07" fill="currentColor"/>
          <circle cx="5" r=".07" fill="currentColor"/>
        </svg>
      </div>
    </div>
    <div class="sim-field-feedback">
      <div role="alert"></div>
      <div role="status"></div>
      <div class="sim-restart" hidden>Перезапуск: Статичный → Рабочий</div>
      <div class="sim-field-coordinates"></div>
    </div>
    <div class="sim-field-controls sim-field-object">
      <select aria-label="Объект на поле"></select>
      <select aria-label="Режим выбранного робота" title="Рабочий запускает встроенный код симулятора">${modeOptions}</select>
      <button type="button" aria-label="Удалить робота">−</button>
    </div>
    <div class="sim-field-controls sim-field-state">
      <div class="sim-health" role="status" aria-atomic="true">
        <span class="sim-code"></span><span class="sim-pose"></span>
      </div>
      <button type="button" aria-label="Поставить на ноги" title="Поставить выбранного робота на ноги">На ноги</button>
    </div>
    <div class="sim-field-controls sim-field-presets">
      <select aria-label="Расстановка"></select>
      <button type="button" aria-label="Применить расстановку">Применить</button>
    </div>
  </div>
  <div class="sim-field-loading" role="status">Загрузка поля…</div>
`;

const reasons = new Map([
  ["Position occupied by another robot", "Место занято другим роботом."],
  ["Position occupied by the ball", "Место занято мячом."],
  ["Position outside the placement area", "Выбери точку в пределах поля."],
  ["No clear starting position", "Нет свободной стартовой позиции."],
  ["Unknown simulated robot", "Этого робота уже нет на поле."],
  [
    "Simulation match changed; refresh the scene",
    "Матч изменился. Повтори действие.",
  ],
  [
    "Simulated robot changed; refresh the scene",
    "Робот изменился. Повтори действие.",
  ],
  ["Unknown formation", "Расстановка недоступна."],
  ["Team already has three K1s", "В этой команде уже три робота."],
  [
    "Position occupied by a robot or the ball",
    "Место занято роботом или мячом.",
  ],
  ["Unknown K1 team", "Команда не найдена."],
  ["Expected static or active K1 mode", "Выбери рабочий или статичный режим."],
  [
    "Invalid match format or working selection",
    "Проверь формат матча и число рабочих роботов.",
  ],
  ["Expected numeric coordinates", "Проверь координаты на поле."],
  [
    "Invalid simulation command or arguments",
    "Неверная команда поля или её параметры.",
  ],
  [
    "Keep at least one K1 in the simulation",
    "На поле должен остаться хотя бы один робот.",
  ],
]);

function reason(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return reasons.get(text) ?? (text || "Симулятор не принял команду.");
}

function isValid(world: WorldSnapshot): boolean {
  const validPoint = (p: Point) =>
    Number.isFinite(p?.x) && Number.isFinite(p?.y);
  return (
    Number.isFinite(world?.field?.length) &&
    world.field.length > 0 &&
    Number.isFinite(world.field.width) &&
    world.field.width > 0 &&
    Number.isInteger(world.robotCount?.min) &&
    world.robotCount.min >= 1 &&
    Number.isInteger(world.robotCount.max) &&
    Array.isArray(world.robots) &&
    world.robots.length >= world.robotCount.min &&
    world.robots.length <= world.robotCount.max &&
    world.robots.filter((r) => r?.active).length === 1 &&
    world.robots.every(
      (r) =>
        validPoint(r) &&
        Number.isFinite(r.yaw) &&
        typeof r.active === "boolean" &&
        typeof r.id === "string" &&
        (r.team === "blue" || r.team === "red") &&
        r.id.startsWith(r.team + "-") &&
        /^(blue|red)-[1-3]$/.test(r.id) &&
        (r.mode === "active" || r.mode === "static") &&
        typeof r.fallen === "boolean" &&
        typeof r.codeStatus === "string" &&
        Object.hasOwn(codeLabels, r.codeStatus),
    ) &&
    new Set(world.robots.map((r) => r.id)).size === world.robots.length &&
    validPoint(world.ball) &&
    Array.isArray(world.presets) &&
    world.presets.every(
      (p) => typeof p?.id === "string" && typeof p.label === "string",
    )
  );
}

// Preserve selection, native dropdown state and keyboard focus while polling.
function options(select: HTMLSelectElement, items: WorldSnapshot["presets"]) {
  if (
    select.length === items.length &&
    items.every(
      ({ id, label }, i) =>
        select.options[i].value === id && select.options[i].label === label,
    )
  )
    return;
  const previous = select.value;
  select.replaceChildren(
    ...items.map(({ id, label }) => new Option(label, id)),
  );
  if (items.some((item) => item.id === previous)) select.value = previous;
}

function position(world: WorldSnapshot, id: string) {
  return id === "ball" ? world.ball : world.robots.find((r) => r.id === id);
}

// Same clearance as the simulator: keep the whole body (or ball) on the pitch.
function constrain(
  id: string,
  point: Point,
  field: WorldSnapshot["field"],
): Point {
  const clamp = (v: number, limit: number) =>
    Math.max(-limit, Math.min(limit, v));
  return {
    x: clamp(point.x, field.length / 2 - (id === "ball" ? 0.15 : 0.3)),
    y: clamp(point.y, field.width / 2 - (id === "ball" ? 0.1 : 0.3)),
  };
}

type Gesture = {
  pointer: number;
  target: HTMLButtonElement;
  id: string;
  start: Point;
  origin: Point;
  preview?: Point;
};

export function mountSimField(
  host: HTMLElement,
  request: (request: SimRequest) => Promise<WorldSnapshot>,
  openScene?: () => Promise<void>,
): SimFieldHandle {
  const root = document.createElement("section");
  root.className = "sim-field";
  root.setAttribute("aria-label", "Поле симулятора");
  root.innerHTML = markup;
  host.append(root);
  const el = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const body = el(".sim-field-body");
  const pauseIndicator = el(".sim-field-pause");
  const blueCount = el('output [data-team="blue"]');
  const redCount = el('output [data-team="red"]');
  const pitch = el(".sim-field-pitch");
  const restart = el(".sim-restart");
  const code = el(".sim-code");
  const pose = el(".sim-pose");
  const coords = el(".sim-field-coordinates");
  const map = el(".sim-field-map");
  const feedback = el('.sim-field-feedback [role="status"]');
  const alert = el('.sim-field-feedback [role="alert"]');
  const loading = el(".sim-field-loading");
  const [add, remove, reset, apply] = root.querySelectorAll("button");
  const [team, initial, objects, mode, presets] =
    root.querySelectorAll<HTMLSelectElement>("select:not([data-sim-speed])");
  const timingRow = el(".sim-timing");
  const actual = el("[data-sim-rate]");
  const warning = el(".sim-timing-warning");
  const speed = root.querySelector<HTMLSelectElement>("[data-sim-speed]")!;

  const markers = new Map<string, HTMLButtonElement>();
  const events = new AbortController();
  const { signal } = events;
  let opening = false;
  let sceneAvailable = false;
  let updateSceneButton = () => {};
  if (openScene) {
    const scene = document.createElement("button");
    scene.type = "button";
    scene.className = "sim-field-open-scene";
    scene.textContent = "Открыть 3D-сцену";
    scene.title = "Открыть текущий матч в отдельном 3D-окне";
    scene.hidden = true;
    updateSceneButton = () => {
      scene.hidden = !sceneAvailable;
      scene.disabled = opening;
      scene.toggleAttribute("aria-busy", opening);
    };
    el(".sim-field-heading").append(scene);
    scene.addEventListener(
      "click",
      async () => {
        if (!sceneAvailable || opening || signal.aborted) return;
        alert.textContent = "";
        opening = true;
        updateSceneButton();
        try {
          await openScene();
        } catch (error) {
          if (!signal.aborted) alert.textContent = reason(error);
        } finally {
          opening = false;
          if (!signal.aborted) updateSceneButton();
        }
      },
      { signal },
    );
  }
  let world: WorldSnapshot | undefined;
  let selected = "";
  let drag: Gesture | undefined;
  let timer: number | undefined;
  let inFlight = false;
  let paused = false;
  let pending: SimRequest | undefined;
  let editing: SimRequest | undefined;

  function marker(id: string) {
    let button = markers.get(id);
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.dataset.entity = id;
      button.title = "Перетащите или двигайте стрелками · Shift для шага 0,5 м";
      if (id !== "ball") {
        button.textContent = id.slice(-1);
        for (const [kind, symbol] of [
          ["fall", "↓"],
          ["crash", "!"],
        ]) {
          const badge = document.createElement("span");
          badge.className = "sim-" + kind;
          badge.setAttribute("aria-hidden", "true");
          badge.textContent = symbol;
          button.append(badge);
        }
      }
      pitch.append(button);
      markers.set(id, button);
    }
    return button;
  }

  function place(button: HTMLButtonElement, p: Point) {
    const field = world!.field;
    button.style.left = 50 + (100 * p.x) / field.length + "%";
    button.style.top = 50 - (100 * p.y) / field.width + "%";
  }

  function update(element: HTMLElement, value: string) {
    if (element.textContent !== value) element.textContent = value;
  }

  function clearFeedback() {
    feedback.textContent = "";
    alert.textContent = "";
  }

  function readings(point: Point) {
    const name = selected === "ball" ? "Мяч" : robotName(selected);
    const values =
      name +
      "   X " +
      point.x.toFixed(2) +
      " м   Y " +
      point.y.toFixed(2) +
      " м";
    if (coords.textContent !== values) coords.textContent = values;
  }

  function renderTiming(timing: Timing | undefined) {
    const valid =
      timing &&
      speeds.includes(timing.speedPercent) &&
      cameraRates.includes(timing.cameraFps) &&
      typeof timing.camera === "boolean" &&
      typeof timing.limited === "boolean";
    timingRow.hidden = !valid;
    root.toggleAttribute("data-has-timing", !!valid);
    if (!valid) return;
    const requested = editing?.type === "setTiming" ? editing : timing;
    if (+speed.value !== requested.speedPercent)
      speed.value = String(requested.speedPercent);
    speed.setAttribute("aria-disabled", String(!!editing));
    warning.hidden = !timing.limited;
    timingRow.classList.toggle("limited", timing.limited);
    const validMetric = (n: unknown): n is number =>
      typeof n === "number" && Number.isFinite(n) && n >= 0;
    const rate = validMetric(timing.actualFps)
      ? decimal.format(timing.actualFps)
      : "—";
    const factor = validMetric(timing.actualFactor)
      ? times(timing.actualFactor)
      : "—";
    update(
      actual,
      timing.camera
        ? `Камера: ${rate} FPS · факт. ${factor}`
        : `Камера выключена · факт. ${factor}`,
    );
    timingRow.title = timing.limited ? slowHint : "";
  }

  function render() {
    update(pauseIndicator, world?.paused === true ? "Пауза" : "");
    body.hidden = !world;
    body.setAttribute("aria-busy", String(!!editing));
    if (!world) {
      blueCount.textContent = redCount.textContent = "";
      return;
    }
    const { robots, field, robotCount, ball } = world;
    renderTiming(world.timing);
    if (!position(world, selected))
      selected = robots.find((robot) => robot.active)!.id;
    const items = robots.map((robot) => ({
      id: robot.id,
      label: robotName(robot.id),
    }));
    items.push({ id: "ball", label: "Мяч" });
    options(objects, items);
    if (objects.value !== selected) objects.value = selected;
    options(presets, world.presets);
    pitch.style.aspectRatio = field.length + " / " + field.width;
    const dimensions = field.length + " × " + field.width + " м";
    pitch.title = "Размер поля: " + dimensions;
    const player = robots.find((r) => r.id === selected);
    const blue = robots.filter((r) => r.team === "blue").length;
    const red = robots.length - blue;
    const full = (team.value === "blue" ? blue : red) >= perTeam;
    update(blueCount, "Синие " + blue + "/" + perTeam);
    update(redCount, "Красные " + red + "/" + perTeam);
    team.disabled = initial.disabled = !!editing;
    add.title = full
      ? "В команде уже три робота"
      : "Добавить робота в выбранную команду";
    remove.title = !player
      ? "Выбери робота"
      : robots.length <= robotCount.min
        ? "Нужен хотя бы один робот"
        : "Удалить: " + robotName(selected);
    mode.disabled = !player;
    mode.setAttribute("aria-disabled", String(!player || !!editing));
    const wantedMode =
      editing?.type === "setRobotMode" && editing.id === selected
        ? editing.mode
        : (player?.mode ?? "");
    if (mode.value !== wantedMode) mode.value = wantedMode;
    objects.title = player ? describe(player) : "Мяч";
    restart.hidden = player?.codeStatus !== "crashed" || !!drag;
    code.dataset.status = player?.codeStatus ?? "";
    pose.classList.toggle("fallen", !!player?.fallen);
    code.title =
      player?.codeStatus === "crashed"
        ? "Перезапуск: Статичный → Рабочий"
        : "Встроенный код симулятора";
    update(code, player ? codeLabels[player.codeStatus] : "Мяч");
    update(pose, player ? (player.fallen ? "Упал" : "На ногах") : "");
    // Native disabled blurs the focused command, breaking repeated keyboard
    // use. Expose disabled semantics and guard handlers without ejecting focus.
    remove.setAttribute(
      "aria-disabled",
      String(!player || robots.length <= robotCount.min || !!editing),
    );
    add.setAttribute(
      "aria-disabled",
      String(full || robots.length >= robotCount.max || !!editing),
    );
    reset.setAttribute(
      "aria-disabled",
      String(selected === "ball" || !!editing),
    );
    apply.setAttribute("aria-disabled", String(!presets.length || !!editing));
    presets.disabled = !presets.length || !!editing;
    objects.disabled = !!editing;
    for (const [id, button] of markers) {
      if (!position(world, id)) {
        button.remove();
        markers.delete(id);
      }
    }
    for (const robot of robots) {
      const button = marker(robot.id);
      const label = describe(robot);
      button.setAttribute("aria-label", label);
      button.title =
        label + ". Перетаскивай или двигай стрелками · Shift для шага 0,5 м";
      button.dataset.team = robot.team;
      button.dataset.mode = robot.mode;
      button.classList.toggle("fallen", robot.fallen);
      button.classList.toggle("crashed", robot.codeStatus === "crashed");
      button.style.setProperty("--heading", -robot.yaw + "rad");
      place(button, robot);
    }
    const football = marker("ball");
    football.setAttribute("aria-label", "Мяч");
    place(football, ball);
    for (const [id, button] of markers)
      button.setAttribute("aria-pressed", String(id === selected));
    // Do not snap back to a stale poll between pointerup and the acknowledged drop.
    if (editing?.type === "moveBall" || editing?.type === "moveRobot") {
      const dropped = markers.get(
        editing.type === "moveBall" ? "ball" : editing.id,
      );
      if (dropped) place(dropped, editing);
      readings(editing);
    } else readings(position(world, selected)!);
  }

  // At most one outstanding IPC request. A single user edit takes precedence
  // over the next poll and is never replayed on failure or after unmount.
  async function pump() {
    // A native preview may be launched in the background. Load its first
    // snapshot, then pause repetitive polling until the window is visible.
    if (
      signal.aborted ||
      inFlight ||
      drag ||
      (!pending && (paused || (document.hidden && world)))
    )
      return;
    clearTimeout(timer);
    const command: SimRequest = pending ?? { type: "snapshot" };
    pending = undefined;
    inFlight = true;
    try {
      const next = await request(command);
      if (signal.aborted || drag) return;
      if (!isValid(next))
        throw new Error("Симулятор вернул некорректное поле.");
      loading.textContent = "";
      if (
        command.type === "resetRobot" &&
        next.robots.some((r) => r.id === command.id && !r.fallen)
      )
        feedback.textContent = robotName(command.id) + " снова на ногах";
      if (command.type === "addRobot") {
        const added = next.robots.find(
          (r) => !world?.robots.some((old) => r.id === old.id),
        );
        if (added) selected = added.id;
      }
      if (command.type === "applyPreset")
        feedback.textContent = "Расстановка применена";
      world = next;
    } catch (error) {
      if (signal.aborted || drag) return;
      if (command.type === "snapshot") {
        // A failed read is not a rejection of a queued action. Ask the same
        // managed session exactly once and use its reply instead.
        if (pending) return;
        world = undefined;
        clearFeedback();
        loading.textContent = reason(error);
      } else alert.textContent = reason(error);
    } finally {
      inFlight = false;
      if (!signal.aborted && !drag) {
        editing = pending;
        render();
        if (pending) void pump();
        else if (!paused && !document.hidden)
          timer = window.setTimeout(pump, world ? 200 : 1200);
      }
    }
  }

  function edit(command: SimRequest) {
    if (!world || editing || signal.aborted || paused || drag) return;
    // Pin the action to the world the operator actually saw, not whatever
    // a poll returns while an edit is queued. A second window can replace a
    // robot with the same number or reset the whole match in the meantime.
    const { matchEpoch } = world;
    if (Number.isSafeInteger(matchEpoch)) {
      if ("id" in command && command.type !== "applyPreset") {
        const { id } = command;
        const expectedGeneration = world.robots.find(
          (robot) => robot.id === id,
        )?.generation;
        if (!Number.isSafeInteger(expectedGeneration)) {
          alert.textContent = "Робот изменился. Повтори действие.";
          return;
        }
        command = { ...command, matchEpoch, expectedGeneration };
      } else {
        command = { ...command, matchEpoch };
      }
    }
    editing = command;
    pending = command;
    clearFeedback();
    render();
    void pump();
  }

  function move(id: string, point: Point) {
    if (!world) return;
    const { x, y } = constrain(id, point, world.field);
    edit(
      id === "ball"
        ? { type: "moveBall", x, y }
        : { type: "moveRobot", id, x, y },
    );
  }

  function finish(commit: boolean) {
    if (!drag) return;
    const { id, target, pointer, preview } = drag;
    drag = undefined;
    target.classList.remove("dragging");
    if (target.hasPointerCapture(pointer))
      target.releasePointerCapture(pointer);
    if (commit && preview) move(id, preview);
    else {
      render();
      void pump();
    }
  }

  function cancel() {
    finish(false);
  }

  // CSS stacking only decides what is drawn on top. At the smallest scale a
  // legal ball position can be less than 6 px from the centre of a robot.
  function nearest(event: PointerEvent) {
    if (!world) return;
    const rect = pitch.getBoundingClientRect();
    let best: HTMLButtonElement | undefined;
    let distance = Infinity;
    for (const [id, button] of markers) {
      const point = position(world, id)!;
      const d = Math.hypot(
        event.clientX -
          rect.left -
          rect.width * (0.5 + point.x / world.field.length),
        event.clientY -
          rect.top -
          rect.height * (0.5 - point.y / world.field.width),
      );
      if (d > 12) continue;
      if (d < distance || (d === distance && id === selected)) {
        best = button;
        distance = d;
      }
    }
    return best;
  }

  let hovered: HTMLButtonElement | undefined;
  function highlight(button?: HTMLButtonElement) {
    if (hovered === button) return;
    hovered?.classList.remove("near-pointer");
    hovered = button;
    hovered?.classList.add("near-pointer");
  }

  function start(event: PointerEvent) {
    const target = nearest(event);
    const id = target?.dataset.entity;
    if (
      !world ||
      !target ||
      !id ||
      paused ||
      drag ||
      editing ||
      event.button !== 0 ||
      !event.isPrimary
    )
      return;
    const origin = position(world, id);
    if (!origin) return;
    event.preventDefault();
    highlight();
    clearFeedback();
    target.setPointerCapture(event.pointerId);
    selected = id;
    target.focus({ preventScroll: true });
    drag = {
      id,
      target,
      pointer: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      origin,
    };
    render();
  }

  function preview(event: PointerEvent) {
    if (!drag || !world || event.pointerId !== drag.pointer) return;
    const dx = event.clientX - drag.start.x;
    const dy = event.clientY - drag.start.y;
    if (!drag.preview && Math.hypot(dx, dy) < 3) return;
    const rect = pitch.getBoundingClientRect();
    if (!rect.width || !rect.height) return cancel();
    const { length, width } = world.field;
    drag.preview = constrain(
      drag.id,
      {
        x: drag.origin.x + (dx * length) / rect.width,
        y: drag.origin.y - (dy * width) / rect.height,
      },
      world.field,
    );
    drag.target.classList.add("dragging");
    place(drag.target, drag.preview);
    readings(drag.preview);
  }

  map.addEventListener("pointerdown", start, { signal });
  map.addEventListener(
    "pointermove",
    (event) => {
      if (drag) preview(event);
      else if (!editing && event.pointerType !== "touch")
        highlight(nearest(event));
    },
    { signal },
  );
  map.addEventListener("pointerleave", () => highlight(), { signal });
  pitch.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== drag?.pointer) return;
      preview(event);
      const bounds = pitch.parentElement!.getBoundingClientRect();
      finish(
        event.clientX >= bounds.left &&
          event.clientX <= bounds.right &&
          event.clientY >= bounds.top &&
          event.clientY <= bounds.bottom,
      );
    },
    { signal },
  );
  for (const name of ["pointercancel", "lostpointercapture"] as const) {
    pitch.addEventListener(
      name,
      (event) => {
        if (event.pointerId === drag?.pointer) cancel();
      },
      { signal },
    );
  }
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("resize", cancel, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) cancel();
      else void pump();
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") cancel();
    },
    { signal },
  );
  pitch.addEventListener(
    "click",
    (event) => {
      const id = (event.target as HTMLElement).dataset.entity;
      // Pointer selection is resolved by distance on pointerdown, not by the
      // browser's click target. Retain keyboard and assistive activation.
      if (event.detail === 0 && id && !editing && !drag) {
        clearFeedback();
        selected = id;
        render();
      }
    },
    { signal },
  );
  pitch.addEventListener(
    "keydown",
    (event) => {
      const id = (event.target as HTMLElement).dataset.entity;
      if (
        !world ||
        !id ||
        drag ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey
      )
        return;
      const step = event.shiftKey ? 0.5 : 0.1;
      const dx =
        event.key === "ArrowLeft"
          ? -step
          : event.key === "ArrowRight"
            ? step
            : 0;
      const dy =
        event.key === "ArrowDown" ? -step : event.key === "ArrowUp" ? step : 0;
      if (!dx && !dy) return;
      event.preventDefault();
      const p = position(world, id);
      if (!p || editing) return;
      selected = id;
      move(id, { x: p.x + dx, y: p.y + dy });
    },
    { signal },
  );
  objects.onchange = () => {
    clearFeedback();
    selected = objects.value;
    render();
  };
  presets.onchange = clearFeedback;
  function onCommand(button: HTMLButtonElement, command: () => SimRequest) {
    button.onclick = () => {
      if (world && button.getAttribute("aria-disabled") !== "true")
        edit(command());
    };
  }
  team.onchange = () => {
    clearFeedback();
    render();
  };
  initial.onchange = clearFeedback;
  mode.onchange = () => {
    if (editing || selected === "ball" || paused || drag) return render();
    edit({ type: "setRobotMode", id: selected, mode: mode.value as Mode });
  };
  speed.onchange = () => {
    if (!world?.timing || editing || paused || drag) return render();
    const cameraFps = world.timing.cameraFps;
    const speedPercent = Number(speed.value);
    if (cameraRates.includes(cameraFps) && speeds.includes(speedPercent))
      edit({ type: "setTiming", cameraFps, speedPercent });
  };
  onCommand(remove, () => ({ type: "removeRobot", id: selected }));
  onCommand(add, () => ({
    type: "addRobot",
    team: team.value as Team,
    mode: initial.value as Mode,
  }));
  onCommand(apply, () => ({ type: "applyPreset", id: presets.value }));
  onCommand(reset, () => ({ type: "resetRobot", id: selected }));
  void pump();
  return {
    setSceneAvailable(available) {
      sceneAvailable = available;
      updateSceneButton();
    },
    refresh: () => void pump(),
    setPaused(value) {
      if (signal.aborted || paused === value) return;
      paused = value;
      if (paused) {
        // Hiding the panel cancels a preview, not a drop already queued behind a poll.
        clearTimeout(timer);
        cancel();
      } else void pump();
    },
    dispose() {
      events.abort();
      clearTimeout(timer);
      pending = undefined;
      drag = undefined;
      root.remove();
    },
  };
}

export {
  isValid as isValidWorld,
  reason as simulatorReason,
  options as setOptions,
};
