import type { Edge, Panel } from "./layout";

export type DockTarget = { id: Panel; edge: Edge };
export const dockDuration = 220;
export const dockEasing = "cubic-bezier(.22,.82,.22,1)";
export const reduceDockMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// The rect is sampled from the painted panel, including its current FLIP
// transform. The side is chosen on entry, not by hidden mid-panel boundaries.
export function nearestDockEdge(
  x: number,
  y: number,
  box: DOMRect,
  compact: boolean,
): Edge {
  const dy = (y - box.top) / box.height;
  if (compact) return dy < 0.5 ? "top" : "bottom";
  const dx = (x - box.left) / box.width;
  const edges: [number, Edge][] = [
    [dx, "left"],
    [1 - dx, "right"],
    [dy, "top"],
    [1 - dy, "bottom"],
  ];
  return edges.reduce((a, b) => (a[0] <= b[0] ? a : b))[1];
}

export function asDockTransform(
  x: number,
  y: number,
  sx: number,
  sy = sx,
): string {
  return `translate3d(${x}px, ${y}px, 0) scale(${sx}, ${sy})`;
}

export function animateDockPanel(
  element: HTMLElement,
  before: DOMRect | undefined,
  after: DOMRect,
): Animation | undefined {
  if (
    !before ||
    !before.width ||
    !before.height ||
    !after.width ||
    !after.height ||
    reduceDockMotion() ||
    Math.max(
      Math.abs(before.x - after.x),
      Math.abs(before.y - after.y),
      Math.abs(before.width - after.width),
      Math.abs(before.height - after.height),
    ) < 0.5
  )
    return;
  return element.animate(
    [
      {
        transform: asDockTransform(
          before.x - after.x,
          before.y - after.y,
          before.width / after.width,
          before.height / after.height,
        ),
        transformOrigin: "0 0",
      },
      { transform: "none", transformOrigin: "0 0" },
    ],
    { duration: dockDuration, easing: dockEasing },
  );
}
