import type { Edge, Panel } from "./layout";

export type DockTarget = { id: Panel; edge: Edge };
export const dockDuration = 220;
export const dockEasing = "cubic-bezier(.22,.82,.22,1)";
export const reduceDockMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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
