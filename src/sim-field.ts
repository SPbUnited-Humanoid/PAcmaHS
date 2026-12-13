import "./sim-field.css";

type Point = { x: number; y: number };
type Robot = Point & { id: string; yaw: number; active: boolean };

export type WorldSnapshot = {
  field: { length: number; width: number };
  robots: Robot[];
  ball: Point;
  robotCount: { min: number; max: number };
  presets: { id: string; label: string }[];
};

export type SimRequest =
  | { type: "snapshot" }
  | { type: "setRobotCount"; count: number }
  | ({ type: "moveRobot"; id: string } & Point)
  | ({ type: "moveBall" } & Point)
  | { type: "applyPreset"; id: string }
  | { type: "resetRobot"; id: string };

export type SimFieldHandle = {
  refresh(): void;
  setPaused(paused: boolean): void;
  dispose(): void;
};

const markup = `
  <div class="sim-field-heading"><strong>Поле</strong><span></span></div>
  <div class="sim-field-body" hidden>
    <div class="sim-field-team">
      Роботов в команде
      <button type="button" aria-label="Убрать робота">−</button>
      <output aria-label="Количество роботов"></output>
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
    <div class="sim-field-controls">
      <select aria-label="Объект на поле"></select>
      <button type="button" aria-label="Поставить на ноги" title="Поставить выбранного робота на ноги">На ноги</button>
    </div>
    <div class="sim-field-coordinates"></div>
    <div class="sim-field-controls sim-field-presets">
      <select aria-label="Расстановка"></select>
      <button type="button" aria-label="Применить расстановку">Применить</button>
    </div>
  </div>
  <div class="sim-field-feedback" role="status">Загрузка поля…</div>
`;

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
        !!r.id &&
        r.id !== "ball",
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
): SimFieldHandle {
  const root = document.createElement("section");
  root.className = "sim-field";
  root.setAttribute("aria-label", "Поле симулятора");
  root.innerHTML = markup;
  host.append(root);
  const el = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const body = el(".sim-field-body");
  const size = el(".sim-field-heading span");
  const pitch = el(".sim-field-pitch");
  const count = el("output");
  const coords = el(".sim-field-coordinates");
  const feedback = el(".sim-field-feedback");
  const [remove, add, reset, apply] = root.querySelectorAll("button");
  const [objects, presets] = root.querySelectorAll("select");
  const markers = new Map<string, HTMLButtonElement>();
  const events = new AbortController();
  const { signal } = events;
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
      button.textContent = id === "ball" ? "" : id;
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

  function readings(point: Point) {
    const values =
      "X " + point.x.toFixed(2) + " м     Y " + point.y.toFixed(2) + " м";
    if (coords.textContent !== values) coords.textContent = values;
  }

  function render() {
    body.hidden = !world;
    body.setAttribute("aria-busy", String(!!editing));
    if (!world) {
      size.textContent = "";
      return;
    }
    const { robots, field, robotCount, ball } = world;
    if (!position(world, selected))
      selected = robots.find((robot) => robot.active)!.id;
    const items = robots.map((robot) => ({
      id: robot.id,
      label: "№" + robot.id + (robot.active ? " · активный" : " · пассивный"),
    }));
    items.push({ id: "ball", label: "Мяч" });
    options(objects, items);
    if (objects.value !== selected) objects.value = selected;
    options(presets, world.presets);
    pitch.style.aspectRatio = field.length + " / " + field.width;
    const dimensions = field.length + " × " + field.width + " м";
    if (size.textContent !== dimensions) size.textContent = dimensions;
    if (count.textContent !== String(robots.length))
      count.textContent = String(robots.length);
    remove.disabled = robots.length <= robotCount.min || !!editing;
    add.disabled = robots.length >= robotCount.max || !!editing;
    reset.disabled = selected === "ball" || !!editing;
    apply.disabled = presets.disabled = !presets.length || !!editing;
    objects.disabled = !!editing;
    for (const [id, button] of markers) {
      if (!position(world, id)) {
        button.remove();
        markers.delete(id);
      }
    }
    for (const robot of robots) {
      const button = marker(robot.id);
      button.setAttribute(
        "aria-label",
        "Робот №" + robot.id + (robot.active ? ", активный" : ", пассивный"),
      );
      button.classList.toggle("active", robot.active);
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
      if (!world || command.type !== "snapshot") feedback.textContent = "";
      world = next;
    } catch (error) {
      if (signal.aborted || drag) return;
      if (command.type === "snapshot") {
        pending = undefined;
        world = undefined;
      }
      feedback.textContent =
        error instanceof Error ? error.message : String(error);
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
    editing = command;
    pending = command;
    feedback.textContent = "";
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

  function start(event: PointerEvent) {
    const target = event.target as HTMLButtonElement;
    const id = target.dataset.entity;
    if (
      !world ||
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

  pitch.addEventListener("pointerdown", start, { signal });
  pitch.addEventListener("pointermove", preview, { signal });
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
      if (id && !editing && !drag) {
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
    selected = objects.value;
    render();
  };
  remove.onclick = () => {
    if (world) edit({ type: "setRobotCount", count: world.robots.length - 1 });
  };
  add.onclick = () => {
    if (world) edit({ type: "setRobotCount", count: world.robots.length + 1 });
  };
  apply.onclick = () => edit({ type: "applyPreset", id: presets.value });
  reset.onclick = () => edit({ type: "resetRobot", id: selected });
  void pump();
  return {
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
