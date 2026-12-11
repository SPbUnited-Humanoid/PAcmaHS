import {
  dock,
  gap,
  resizePosition,
  contains,
  panel,
  remove,
  split,
  type Layout,
  type Panel,
  type Edge,
  minimum,
  compactLayout,
} from "./layout";
import { dockDuration, dockEasing, type DockTarget } from "./dock-preview";

// When two siblings are already a row/column, their shared seam is a SINGLE
// insertion point. Give the incoming panel one third of the row while leaving
// their previous relative split intact. Both sides of the seam return the exact
// same tree. Do not silently resize the pair twice when crossing the seam.
export function insertAtRail(
  base: Layout,
  moving: Panel,
  { id, edge }: DockTarget,
  compact: boolean,
): Layout {
  if (compact) return dock(base, moving, id, edge, true);
  const rest = remove(base, moving);
  if (!rest) return base;
  const axis = edge === "left" || edge === "right" ? "row" : "column";
  const after = edge === "right" || edge === "bottom";
  function visit(node: Layout): Layout {
    if (node.kind === "panel") {
      if (node.id !== id) return node;
      return after
        ? split(axis, 0.5, node, panel(moving))
        : split(axis, 0.5, panel(moving), node);
    }
    const { a, b } = node;
    if (
      node.axis === axis &&
      a.kind === "panel" &&
      b.kind === "panel" &&
      (a.id === id || b.id === id)
    ) {
      const items = [a as Layout, b as Layout];
      const weights = [2 * node.ratio, 2 * (1 - node.ratio)];
      const place = Number(id === b.id) + Number(after);
      items.splice(place, 0, panel(moving));
      weights.splice(place, 0, 1);
      return split(
        axis,
        weights[0] / 3,
        items[0],
        split(axis, weights[1] / (weights[1] + weights[2]), items[1], items[2]),
      );
    }
    return split(node.axis, node.ratio, visit(a), visit(b));
  }
  return visit(rest);
}

// Outer docking wraps the whole remaining workspace. A local rail splits
// just one pane; wrapping keeps the other rows/columns in their original order.
function insertAtWorkspaceEdge(
  base: Layout,
  moving: Panel,
  edge: Edge,
): Layout {
  const horizontal = edge === "left" || edge === "right";
  const axis = horizontal ? "row" : "column";
  const after = edge === "right" || edge === "bottom";
  if (base.kind === "split" && base.axis === axis) {
    const outer = after ? base.b : base.a;
    if (outer.kind === "panel" && outer.id === moving) return base;
  }
  const rest = remove(base, moving);
  if (!rest) return base;
  return after
    ? split(axis, 0.74, rest, panel(moving))
    : split(axis, 0.26, panel(moving), rest);
}

const glyph: Record<Edge, string> = {
  left: "M12 4 6 10l6 6",
  right: "M8 4l6 6-6 6",
  top: "M4 12l6-6 6 6",
  bottom: "M4 8l6 6 6-6",
};
const faces: Edge[] = ["left", "right", "top", "bottom"];
export interface SlotPlan {
  target: DockTarget | { id: "workspace"; edge: Edge };
  tree: Layout;
  visible: Layout;
  key: string;
}
// Crossing a perpendicular split means there are at least two panels along
// this edge. Otherwise a single local guide already serves the whole side.
function hasFullEdge(node: Layout, edge: Edge): boolean {
  const horizontal = edge === "left" || edge === "right";
  while (node.kind === "split") {
    if (node.axis !== (horizontal ? "row" : "column")) return false;
    node = edge === "left" || edge === "top" ? node.a : node.b;
  }
  return true;
}

// The guides disappear on release. Predict the unpadded slot from the same
// split ratios and minima as the CSS grid without forcing a second layout.
export function landingSize(
  node: Layout,
  id: Panel,
  width: number,
  height: number,
) {
  while (node.kind === "split") {
    const row = node.axis === "row";
    const available = (row ? width : height) - gap;
    const a = resizePosition(node, available, available * node.ratio);
    const first = contains(node.a, id);
    const extent = first ? a : available - a;
    if (row) width = extent;
    else height = extent;
    node = first ? node.a : node.b;
  }
  return Math.round(width) + " × " + Math.round(height) + " px";
}

interface Lane {
  rect?: DOMRect;
  near?: string;
  own: SlotPlan;
}
export function attachRails(
  canvas: HTMLElement,
  viewport: HTMLElement,
  panes: Map<Panel, HTMLElement>,
  base: Layout,
  moving: Panel,
  compact: boolean,
  maxWidth: number,
  maxHeight: number,
  view: DOMRect,
  animating: () => boolean,
) {
  const lanes = new Map<HTMLElement, Lane>();
  const source = panes.get(moving)!;
  source.dataset.railSource = "";

  const outer = document.createElement("div");
  outer.className = "dock-outer-layer";
  outer.setAttribute("aria-hidden", "true");
  const outerLanes = new Map<Edge, HTMLElement>();
  // The viewport is fixed throughout a gesture. A window resize cancels it.
  outer.style.left = view.left + "px";
  outer.style.top = view.top + "px";
  outer.style.width = view.width + "px";
  outer.style.height = view.height + "px";
  const makeLane = (
    parent: HTMLElement,
    target: SlotPlan["target"],
    tree: Layout,
  ) => {
    const visible = compact ? compactLayout(tree) : tree;
    const [w, h] = minimum(visible);
    // Keep the committed visible mode identical to its preview. In compact
    // mode a full-height column is unavailable, rather than misleading.
    if (w > maxWidth || h + (compact ? 180 : 0) > maxHeight) return;
    const el = document.createElement("i");
    el.className = "dock-rail";
    el.dataset.side = target.edge;
    el.dataset.for = target.id;
    el.setAttribute("aria-hidden", "true");
    el.innerHTML =
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path/></svg>';
    el.querySelector("path")!.setAttribute("d", glyph[target.edge]);
    if (target.id === "workspace") {
      const label = document.createElement("span");
      label.className = "dock-outer-caption";
      label.textContent =
        target.edge === "left" || target.edge === "right"
          ? "На всю высоту"
          : "На всю ширину";
      el.append(label);
      outerLanes.set(target.edge, el);
    } else parent.append(el);
    lanes.set(el, {
      own: { target, tree, visible, key: JSON.stringify(visible) },
    });
  };
  for (const [id, pane] of panes) {
    if (id === moving || !canvas.contains(pane)) continue;
    for (const edge of faces) {
      if (compact && (edge === "left" || edge === "right")) continue;
      const target = { id, edge };
      makeLane(pane, target, insertAtRail(base, moving, target, compact));
    }
  }
  if (!compact) {
    for (const edge of faces)
      makeLane(
        outer,
        { id: "workspace", edge },
        insertAtWorkspaceEdge(base, moving, edge),
      );
  }

  let raf = 0,
    lastX = 0,
    lastY = 0;
  function invalidate() {
    for (const lane of lanes.values()) lane.rect = undefined;
  }
  function frame(visible: Layout, active?: SlotPlan["target"]) {
    invalidate();
    if (!outerLanes.size) return;
    const [w, h] = minimum(visible);
    const available = (edge: Edge) =>
      outerLanes.has(edge) &&
      (!hasFullEdge(visible, edge) ||
        (active?.id === "workspace" && active.edge === edge));
    // Reserve only spare room in the current layout. A scrolled stack cannot
    // expose a horizontal guide without painting over its visible content.
    const inset = (a: Edge, b: Edge, spare: number) => {
      const count = Number(available(a)) + Number(available(b));
      const size = count ? Math.min(13, Math.floor(spare / count)) : 0;
      return size >= 8 ? size : 0;
    };
    const x = inset("left", "right", maxWidth - w);
    const y = inset("top", "bottom", view.height - 8 - h);
    const space = (edge: Edge) =>
      available(edge) ? (edge === "left" || edge === "right" ? x : y) : 0;
    canvas.style.padding = [
      space("top"),
      space("right"),
      space("bottom"),
      space("left"),
    ]
      .map((n) => n + "px")
      .join(" ");
    outer.style.setProperty("--rail-top", space("top") + "px");
    outer.style.setProperty("--rail-bottom", space("bottom") + "px");
    for (const [edge, el] of outerLanes) {
      const width = space(edge);
      if (width) {
        el.style.setProperty("--lane", width + "px");
        el.toggleAttribute("data-narrow", width < 13);
        if (!el.parentElement) outer.append(el);
      } else el.remove();
    }
    if (!outer.childElementCount) outer.remove();
    else if (!outer.isConnected) document.body.append(outer);
  }
  // Slide newly exposed rails in from outside the viewport with exactly
  // the same easing as the panes. This also handles a second projection
  // interrupting the first FLIP, using only its already measured rectangles.
  function reveal(before: DOMRect[]) {
    if (!outer.isConnected) return;
    const free: Record<Edge, number> = {
      left: Math.min(...before.map((r) => r.left - view.left)),
      right: Math.min(...before.map((r) => view.right - r.right)),
      top: Math.min(...before.map((r) => r.top - view.top)),
      bottom: Math.min(...before.map((r) => view.bottom - r.bottom)),
    };
    for (const [edge, el] of outerLanes) {
      for (const animation of el.getAnimations()) animation.cancel();
      if (!el.isConnected) continue;
      const width = parseFloat(el.style.getPropertyValue("--lane"));
      const offset = width - Math.max(0, free[edge]);
      if (offset <= 0) continue;
      const dir = edge === "left" || edge === "top" ? -1 : 1;
      const axis = edge === "left" || edge === "right" ? "X" : "Y";
      el.animate(
        [
          { transform: "translate" + axis + "(" + dir * offset + "px)" },
          { transform: "none" },
        ],
        { duration: dockDuration, easing: dockEasing },
      );
    }
  }
  function refresh() {
    const active = hit(lastX, lastY).lane;
    const moving = animating();
    // Batch reads, and reuse guide rectangles until a new projection, a
    // scroll, or a FLIP animation can change their actual painted bounds.
    for (const [el, lane] of lanes)
      if (el.isConnected) lane.rect ??= el.getBoundingClientRect();
    for (const [el, lane] of lanes) {
      const r = lane.rect;
      if (!r) continue;
      const d = Math.hypot(
        Math.max(r.left - lastX, 0, lastX - r.right),
        Math.max(r.top - lastY, 0, lastY - r.bottom),
      );
      const near = Math.max(0, 1 - d / 168).toFixed(3);
      if (lane.near !== near) {
        el.style.setProperty("--near", near);
        lane.near = near;
      }
      el.toggleAttribute("data-under-pointer", lane === active);
      if (moving) lane.rect = undefined;
    }
    raf = moving ? requestAnimationFrame(refresh) : 0;
  }
  function focus(x: number, y: number) {
    lastX = x;
    lastY = y;
    if (!raf) raf = requestAnimationFrame(refresh);
  }
  function scroll() {
    invalidate();
    focus(lastX, lastY);
  }
  viewport.addEventListener("scroll", scroll);
  function hit(x: number, y: number) {
    const node = document.elementFromPoint(x, y);
    const el = node?.closest<HTMLElement>(".dock-rail");
    return {
      pane: node?.closest<HTMLElement>(".panel[data-panel]"),
      lane: el ? lanes.get(el) : undefined,
    };
  }
  function crossed(px: number, py: number, x: number, y: number) {
    if (px === x && py === y) return;
    const here = hit(x, y),
      there = hit(px, py);
    if (here.lane) {
      if (here.lane === there.lane) return;
      return here.lane.own;
    }
    const pane = here.pane;
    if (!pane || pane === source || !canvas.contains(pane)) return;
    // A fast sample can jump over a rail into a panel's centre. Accept only
    // a rail that the segment passed through on the actual painted pane.
    // Ask the browser at that precise point too (slot occlusion / FLIP).
    if (pane === there.pane) return;
    const r = pane.getBoundingClientRect();
    const dx = x - px,
      dy = y - py;
    const enterX =
      dx > 0 ? (r.left - px) / dx : dx < 0 ? (r.right - px) / dx : -Infinity;
    const enterY =
      dy > 0 ? (r.top - py) / dy : dy < 0 ? (r.bottom - py) / dy : -Infinity;
    const t = Math.max(enterX, enterY);
    if (!(t >= 0 && t < 1)) return;
    const u = Math.min(
      1,
      t + 3 / Math.max(1, Math.abs(enterX > enterY ? dx : dy)),
    );
    const sample = hit(px + dx * u, py + dy * u);
    if (sample.pane === pane) return sample.lane?.own;
  }
  return {
    crossed,
    focus,
    frame,
    reveal,
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      viewport.removeEventListener("scroll", scroll);
      canvas.style.removeProperty("padding");
      delete source.dataset.railSource;
      outer.remove();
      for (const el of lanes.keys()) el.remove();
      lanes.clear();
    },
  };
}
