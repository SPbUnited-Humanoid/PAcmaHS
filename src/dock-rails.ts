import {
  dock,
  panel,
  remove,
  split,
  type Layout,
  type Panel,
  type Edge,
  minimum,
  compactLayout,
} from "./layout";
import type { DockTarget } from "./dock-preview";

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

const glyph: Record<Edge, string> = {
  left: "M12 4 6 10l6 6",
  right: "M8 4l6 6-6 6",
  top: "M4 12l6-6 6 6",
  bottom: "M4 8l6 6 6-6",
};
const faces: Edge[] = ["left", "right", "top", "bottom"];
export interface SlotPlan {
  target: DockTarget;
  tree: Layout;
  visible: Layout;
  key: string;
}
interface Lane {
  el: HTMLElement;
  own: SlotPlan;
}
export function attachRails(
  canvas: HTMLElement,
  panes: Map<Panel, HTMLElement>,
  base: Layout,
  moving: Panel,
  compact: boolean,
  maxWidth: number,
  maxHeight: number,
) {
  const lanes = new Map<HTMLElement, Lane>();
  const source = panes.get(moving)!;
  source.dataset.railSource = "";
  for (const [id, pane] of panes) {
    if (id === moving || !canvas.contains(pane)) continue;
    for (const edge of faces) {
      if (compact && (edge === "left" || edge === "right")) continue;
      const target = { id, edge };
      const tree = insertAtRail(base, moving, target, compact);
      const visible = compact ? compactLayout(tree) : tree;
      const [w, h] = minimum(visible);
      if (w > maxWidth || h + (compact ? 180 : 0) > maxHeight) continue;
      const own = { target, tree, visible, key: JSON.stringify(visible) };
      const el = document.createElement("i");
      el.className = "dock-rail";
      el.dataset.side = edge;
      el.dataset.for = id;
      el.setAttribute("aria-hidden", "true");
      el.innerHTML =
        '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path/></svg>';
      pane.append(el);
      lanes.set(el, { el, own });
      el.querySelector("path")!.setAttribute("d", glyph[edge]);
    }
  }
  let raf = 0,
    lastX = 0,
    lastY = 0,
    stopAt = 0;
  function refresh(now: number) {
    const active = hit(lastX, lastY).lane?.el;
    // Read every on-screen rectangle first, then update only presentation.
    const distances = [...lanes.keys()].map((el) => {
      const r = el.getBoundingClientRect();
      return [
        el,
        Math.hypot(
          Math.max(r.left - lastX, 0, lastX - r.right),
          Math.max(r.top - lastY, 0, lastY - r.bottom),
        ),
      ] as const;
    });
    for (const [el, d] of distances) {
      const near = Math.max(0, 1 - d / 168);
      el.style.setProperty("--near", near.toFixed(3));
      el.toggleAttribute("data-under-pointer", el === active);
    }
    raf = now < stopAt ? requestAnimationFrame(refresh) : 0;
  }
  function focus(x: number, y: number) {
    lastX = x;
    lastY = y;
    stopAt = performance.now() + 240;
    if (!raf) raf = requestAnimationFrame(refresh);
  }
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
    const pane = here.pane;
    if (!pane || pane === source || !canvas.contains(pane)) return;
    if (here.lane) {
      if (here.lane === there.lane) return;
      return here.lane.own;
    }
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
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      delete source.dataset.railSource;
      for (const el of lanes.keys()) el.remove();
      lanes.clear();
    },
  };
}
