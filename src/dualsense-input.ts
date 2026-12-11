// App-wide input, independent of the mounted workspace panels.
export type DualSenseInput = Readonly<{
  walkX: number;
  walkY: number;
  turn: number;
  headX: number;
  headY: number;
}>;

let current: DualSenseInput | null = null;
const listeners = new Set<() => void>();
const keys = ["walkX", "walkY", "turn", "headX", "headY"] as const;

export const dualSenseInput = () => current;
export const dualSenseMoving = (input: DualSenseInput | null) =>
  input !== null && keys.some((key) => input[key] !== 0);

export function onDualSenseInput(listener: () => void): void {
  listeners.add(listener);
}

export function publishDualSenseInput(next: DualSenseInput | null): void {
  const previous = current;
  if (
    previous === next ||
    (previous && next && keys.every((key) => previous[key] === next[key]))
  )
    return;
  current = next;
  for (const listener of listeners) listener();
}
