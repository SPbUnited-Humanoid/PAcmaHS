import { WebGLRenderer } from "three";
import { simulatorPlayerLabel } from "./sim-match";
import type { Frame } from "./sim3d/session";
import {
  FieldCamera,
  type Point,
  type Sim3dCameraMode,
} from "./sim-3d-renderer/camera";
import { createMatchScene } from "./sim-3d-renderer/scene";
import "./sim-3d-renderer/scene.css";

export type { Sim3dCameraMode };

type Callbacks = {
  onSelect(id: string): void;
  onMove(id: string, x: number, y: number): void;
  onForce?(id: string, fx: number, fy: number, fz: number): void;
  onError(message: string | null): void;
  onBlocked?(): void;
  onModeChange?(mode: Sim3dCameraMode): void;
  onPreview?(point: (Point & { blocked?: boolean }) | null): void;
  onForcePreview?(newtons: number | null): void;
};
type Gesture =
  | {
      pointer: number;
      start: Point;
      previous: Point;
      kind: "orbit" | "pan";
    }
  | {
      pointer: number;
      start: Point;
      kind: "move" | "force";
      id: string;
      origin: Point;
      anchor: Point;
      generation?: number;
      epoch: number;
      offset?: Point;
    };

const delta: Record<string, [number, number]> = {
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

function entity(
  frame: Frame,
  id: string,
): Frame["ball"] | Frame["robots"][number] | undefined {
  return id === "ball"
    ? frame.ball
    : frame.robots.find((robot) => robot.id === id);
}

function placement(frame: Frame, id: string, x: number, y: number) {
  const close = (p: readonly number[], r: number) =>
    Math.hypot(p[0] - x, p[1] - y) < r;
  const ball = id === "ball";
  // NUSim validates again on receipt; a moving neighbour can still veto the drop.
  const blocked =
    Math.abs(x) > (ball ? 6.85 : 6.7) ||
    Math.abs(y) > (ball ? 4.4 : 4.2) ||
    (!ball && close(frame.ball.position, 0.38)) ||
    frame.robots.some(
      (robot) => robot.id !== id && close(robot.position, ball ? 0.38 : 0.6),
    );
  return { x, y, blocked };
}

/** This viewport never steps physics, opens a port or discovers another session. */
export function createSim3dViewport(host: HTMLElement, callbacks: Callbacks) {
  const canvas = document.createElement("canvas");
  canvas.className = "sim3d-canvas";
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "Трёхмерная сцена матча");
  canvas.setAttribute("aria-busy", "true");
  canvas.setAttribute(
    "aria-keyshortcuts",
    "ArrowLeft ArrowRight ArrowUp ArrowDown Home Escape",
  );
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let renderer: WebGLRenderer | undefined;
  let scene: ReturnType<typeof createMatchScene> | undefined;
  const camera = new FieldCamera();
  let snapshot: Frame | undefined;
  let loaded = false,
    ready = false,
    lost = false,
    editable = false,
    forceMode = false;
  let selected = "",
    hover = "";
  let gesture: Gesture | undefined;
  let width = 0,
    height = 0,
    scheduled = 0;
  let error: string | null = null;
  const resizeObserver = new ResizeObserver(resize);

  function report(message: string | null) {
    if (message === error || signal.aborted) return;
    error = message;
    callbacks.onError(message);
  }
  function changeMode(mode: Sim3dCameraMode) {
    const changed = camera.mode !== mode;
    cancel();
    camera.setMode(mode, snapshot?.robots.find((r) => r.id === selected)?.yaw);
    if (changed) callbacks.onModeChange?.(mode);
    invalidate();
  }
  function resize() {
    if (!renderer || signal.aborted) return;
    const rect = host.getBoundingClientRect();
    const w = Math.round(rect.width),
      h = Math.round(rect.height);
    if (width === w && height === h) return;
    cancel();
    width = w;
    height = h;
    if (!width || !height) return;
    // Bound Retina GPU memory and fill work, notably on external 4K screens.
    const dpr = Math.min(
      window.devicePixelRatio || 1,
      2,
      Math.sqrt(4_000_000 / (width * height)),
    );
    renderer.setDrawingBufferSize(width, height, dpr);
    camera.resize(width, height);
    invalidate();
  }

  function render() {
    scheduled = 0;
    if (
      !scene ||
      !renderer ||
      !width ||
      !height ||
      lost ||
      signal.aborted ||
      document.hidden
    )
      return;
    const target = snapshot && entity(snapshot, selected);
    if (target && !gesture) camera.follow(target.position, selected === "ball");
    scene.decorate(camera.lens, width, height, selected, hover);
    renderer.render(scene.graph, camera.lens);
    if (canvas.getAttribute("aria-busy") !== String(!ready))
      canvas.setAttribute("aria-busy", String(!ready));
  }
  function invalidate() {
    if (!scheduled && !lost && !signal.aborted && !document.hidden)
      scheduled = requestAnimationFrame(render);
  }
  function update(next: Frame) {
    if (signal.aborted) return;
    if (gesture && "id" in gesture) {
      const current = entity(next, gesture.id);
      if (
        !current ||
        next.matchEpoch !== gesture.epoch ||
        ("generation" in current &&
          current.generation !== gesture.generation) ||
        (gesture.kind === "force" && next.paused)
      )
        cancel();
    }
    snapshot = next;
    if (!loaded || !scene || lost) return;
    ready = scene.update(next);
    if (!ready) {
      cancel();
      report("Поза K1 не соответствует модели. Проверь версию стенда.");
    } else {
      report(null);
      // Recompute occupancy and the origin of a push even if the pointer
      // stops moving. The rest of the match may still be in motion.
      if (gesture && "id" in gesture && gesture.offset)
        projectEdit(gesture, false);
    }
    invalidate();
  }
  function setSelection(id: string) {
    if (selected === id) return;
    cancel();
    selected = id;
    canvas.setAttribute(
      "aria-label",
      "Трёхмерная сцена матча: " +
        (id === "ball" ? "Мяч" : simulatorPlayerLabel(id)),
    );
    invalidate();
  }
  function canEdit() {
    return editable && ready && !lost && !signal.aborted && !document.hidden;
  }
  function cursor(shift = false) {
    if (gesture) return;
    const shape = !hover
      ? "grab"
      : !canEdit()
        ? "pointer"
        : forceMode || shift
          ? "crosshair"
          : "move";
    if (canvas.style.cursor !== shape) canvas.style.cursor = shape;
  }
  function cancel() {
    if (!gesture) return;
    const current = gesture;
    gesture = undefined;
    scene?.clearPreview();
    hover = "";
    cursor();
    if (canvas.hasPointerCapture(current.pointer))
      canvas.releasePointerCapture(current.pointer);
    if (current.kind === "force") callbacks.onForcePreview?.(null);
    if (current.kind === "move") callbacks.onPreview?.(null);
    invalidate();
  }

  function pick(event: PointerEvent) {
    const rect = canvas.getBoundingClientRect();
    if (!scene || !ready || !camera.point(event, rect)) return "";
    return scene.pick(camera, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    });
  }

  function start(event: PointerEvent) {
    if (gesture && event.pointerId !== gesture.pointer) return cancel();
    if (lost || !event.isPrimary || gesture || event.button > 2) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    const id = event.button === 0 ? pick(event) : "";
    const pointer = event.pointerId;
    const point = { x: event.clientX, y: event.clientY };
    if (id) {
      setSelection(id);
      callbacks.onSelect(id);
      if (!snapshot || !canEdit()) return;
      const actor = entity(snapshot, id);
      const anchor = camera.groundPoint();
      const push = forceMode || event.shiftKey;
      if (
        !actor ||
        !anchor ||
        (push && (snapshot.paused || !callbacks.onForce))
      )
        return;
      gesture = {
        pointer,
        start: point,
        kind: push ? "force" : "move",
        id,
        generation: "generation" in actor ? actor.generation : undefined,
        epoch: snapshot.matchEpoch,
        anchor,
        origin: { x: actor.position[0], y: actor.position[1] },
      };
      canvas.style.cursor = push ? "crosshair" : "grabbing";
    } else {
      gesture = {
        pointer,
        start: point,
        previous: point,
        kind: event.button === 0 ? "orbit" : "pan",
      };
      canvas.style.cursor = "grabbing";
    }
    canvas.setPointerCapture(pointer);
  }

  function drag(event: PointerEvent, commit = false) {
    const g = gesture;
    if (!g) {
      if (event.pointerType === "touch" || event.buttons || commit) return;
      const id = pick(event);
      if (id !== hover) invalidate();
      hover = id;
      cursor(event.shiftKey);
      return;
    }
    if (event.pointerId !== g.pointer) return;
    const dx = event.clientX - g.start.x,
      dy = event.clientY - g.start.y;
    if ("previous" in g) {
      const before = camera.mode;
      const px = event.clientX - g.previous.x,
        py = event.clientY - g.previous.y;
      if ((px || py) && Math.hypot(dx, dy) >= 3) {
        if (g.kind === "pan") camera.pan(px, py, height);
        else camera.orbit(px, py);
        g.previous = { x: event.clientX, y: event.clientY };
        if (camera.mode !== before) callbacks.onModeChange?.(camera.mode);
      }
      if (commit) cancel();
      invalidate();
      return;
    }
    if (!canEdit() || !snapshot || !scene) return cancel();
    if (!g.offset && Math.hypot(dx, dy) < 3) {
      if (commit) cancel();
      return;
    }
    const visible = camera.point(event, canvas.getBoundingClientRect());
    const ground = visible && camera.groundPoint();
    if (!ground) return cancel();
    g.offset = { x: ground.x - g.anchor.x, y: ground.y - g.anchor.y };
    projectEdit(g, commit);
    invalidate();
  }

  function projectEdit(g: Extract<Gesture, { id: string }>, commit: boolean) {
    if (!snapshot || !scene || !g.offset || !canEdit()) return cancel();
    const { x, y } = g.offset;
    if (g.kind === "force") {
      const length = Math.hypot(x, y);
      const limit = g.id === "ball" ? 10 : 100;
      const strength = limit * Math.min(length / 2, 1);
      const target = entity(snapshot, g.id);
      if (!target || snapshot.paused) return cancel();
      if (commit) {
        cancel();
        // One bounded, 100 ms maximum simulated impulse. No stateful force
        // stream or automatic replay after a missed input event.
        if (strength > 0 && canEdit()) {
          // Leave round-off headroom for the backend's strict 3D norm check.
          const scale = Math.min(strength, limit - 1e-10) / length;
          callbacks.onForce?.(g.id, x * scale, y * scale, 0);
        }
      } else {
        scene.push(target.position, x, y);
        callbacks.onForcePreview?.(strength);
      }
    } else {
      const place = placement(snapshot, g.id, g.origin.x + x, g.origin.y + y);
      if (commit) {
        cancel();
        if (!place.blocked && canEdit())
          callbacks.onMove(g.id, place.x, place.y);
      } else {
        scene.preview(g.id, place);
        callbacks.onPreview?.(place);
      }
    }
  }

  function key(event: KeyboardEvent) {
    if (event.key === "Escape") return cancel();
    if (event.altKey || event.ctrlKey || event.metaKey || gesture) return;
    if (event.key === "Home") {
      event.preventDefault();
      changeMode("free");
      return;
    }
    if (
      !Object.hasOwn(delta, event.key) ||
      !canEdit() ||
      !snapshot ||
      forceMode
    )
      return;
    const actor = entity(snapshot, selected);
    if (!actor) return;
    event.preventDefault();
    const [dx, dy] = delta[event.key];
    const distance = event.shiftKey ? 0.5 : 0.1;
    const p = placement(
      snapshot,
      selected,
      actor.position[0] + distance * dx,
      actor.position[1] + distance * dy,
    );
    if (p.blocked) callbacks.onBlocked?.();
    else callbacks.onMove(selected, p.x, p.y);
  }

  async function initialize() {
    try {
      const gl = canvas.getContext("webgl2", { antialias: true, alpha: false });
      if (!gl) throw new Error("WebGL2 unavailable");
      renderer = new WebGLRenderer({ canvas, context: gl, antialias: true });
    } catch {
      return report(
        "WebGL 2 недоступен. Проверь аппаратное ускорение и драйвер видеокарты.",
      );
    }
    if (signal.aborted) {
      renderer.dispose();
      return;
    }
    host.append(canvas);
    canvas.style.cursor = "grab";
    scene = createMatchScene(host);
    canvas.addEventListener(
      "webglcontextlost",
      (event) => {
        event.preventDefault();
        lost = true;
        cancel();
        ready = false;
        scene?.releaseGraphics();
        canvas.setAttribute("aria-busy", "true");
        report("Потерян контекст 3D. Ожидание восстановления…");
      },
      { signal },
    );
    canvas.addEventListener(
      "webglcontextrestored",
      () => {
        lost = false;
        if (snapshot) update(snapshot);
        invalidate();
      },
      { signal },
    );
    canvas.addEventListener("pointerdown", start, { signal });
    canvas.addEventListener("pointermove", (e) => drag(e), { signal });
    canvas.addEventListener("pointerup", (e) => drag(e, true), { signal });
    for (const name of ["pointercancel", "lostpointercapture"] as const) {
      canvas.addEventListener(
        name,
        (e) => {
          if (gesture?.pointer === e.pointerId) cancel();
        },
        { signal },
      );
    }
    canvas.addEventListener(
      "pointerleave",
      () => {
        hover = "";
        cursor();
        invalidate();
      },
      { signal },
    );
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (gesture || lost) return;
        const amount =
          e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1);
        camera.zoom(amount, camera.point(e, canvas.getBoundingClientRect()));
        invalidate();
      },
      { signal, passive: false },
    );
    canvas.addEventListener("contextmenu", (e) => e.preventDefault(), {
      signal,
    });
    canvas.addEventListener("keydown", key, { signal });
    canvas.addEventListener("blur", cancel, { signal });
    window.addEventListener("blur", cancel, { signal });
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) cancel();
        else invalidate();
      },
      { signal },
    );
    resizeObserver.observe(host);
    resize();
    try {
      await scene.loadModel();
      if (signal.aborted) return;
      loaded = true;
      if (snapshot) update(snapshot);
    } catch {
      if (!signal.aborted)
        report(
          "Не удалось открыть встроенную модель K1. Закрой и открой 3D-сцену заново.",
        );
    }
  }
  queueMicrotask(() => {
    if (!signal.aborted) void initialize();
  });
  return {
    update,
    setSelection,
    setEditable(value: boolean) {
      editable = value;
      if (!editable && gesture && "id" in gesture) cancel();
      cursor();
    },
    setForceMode(value: boolean) {
      if (value !== forceMode) {
        cancel();
        forceMode = value;
        cursor();
      }
    },
    setCameraMode: changeMode,
    recenter() {
      changeMode("free");
    },
    dispose() {
      if (signal.aborted) return;
      cancel();
      lifecycle.abort();
      resizeObserver.disconnect();
      cancelAnimationFrame(scheduled);
      scene?.dispose();
      renderer?.dispose();
      renderer?.forceContextLoss();
      canvas.remove();
    },
  };
}
