export const panels = {
  k1control: { title: "K1 · Управление", min: [280, 270] },
  simulator: { title: "Поле симулятора", min: [278, 316] },
  robocup: { title: "RoboCup Demo", min: [300, 235] },
  behavior: { title: "Игровые развилки", min: [300, 240] },
  motors: { title: "Приводы K1", min: [338, 328] },
  joints: { title: "Состояние робота", min: [306, 226] },
  camera: { title: "Камера", min: [390, 236] },
  motion: { title: "Движение", min: [228, 176] },
  head: { title: "Голова", min: [204, 176] },
  battery: { title: "Заряд батареи", min: [278, 156] },
  temperatures: { title: "Температура приводов", min: [290, 156] },
  audio: { title: "Звуки", min: [290, 204] },
} as const;

export type Panel = keyof typeof panels;

export const hiddenInSimulator: readonly Panel[] = [
  "audio",
  "battery",
  "temperatures",
  "motors",
];

export function simulatorLayout(
  tree: Layout | null,
  withField: boolean,
): Layout | null {
  for (const id of [...hiddenInSimulator, "simulator"] as const) {
    if (tree && contains(tree, id)) tree = remove(tree, id);
  }
  if (!withField) return tree;
  const field = panel("simulator");
  return tree ? split("row", 0.72, tree, field) : field;
}
type Axis = "row" | "column";
export type Edge = "left" | "right" | "top" | "bottom";

export type Layout =
  | { kind: "panel"; id: Panel }
  | { kind: "split"; axis: Axis; ratio: number; a: Layout; b: Layout };

export type Split = Extract<Layout, { kind: "split" }>;
export const gap = 6;
export const panel = (id: Panel): Layout => ({ kind: "panel", id });
export const split = (
  axis: Axis,
  ratio: number,
  a: Layout,
  b: Layout,
): Split => ({
  kind: "split",
  axis,
  ratio,
  a,
  b,
});

export const presets = [
  {
    label: "Booster Studio",
    tree: split(
      "column",
      0.72,
      split(
        "row",
        0.31,
        panel("joints"),
        split(
          "column",
          0.65,
          panel("camera"),
          split("row", 0.5, panel("motion"), panel("head")),
        ),
      ),
      split("row", 0.5, panel("battery"), panel("temperatures")),
    ),
  },
  {
    label: "Камера и управление",
    tree: split(
      "row",
      0.73,
      panel("camera"),
      split("column", 0.55, panel("motion"), panel("head")),
    ),
  },
  { label: "Карта моторов K1", tree: panel("motors") },
  {
    label: "Диагностика",
    tree: split(
      "row",
      0.48,
      panel("joints"),
      split("column", 0.45, panel("battery"), panel("temperatures")),
    ),
  },
] as const;

export const isPanel = (value: unknown): value is Panel =>
  typeof value === "string" && Object.hasOwn(panels, value);

export function minimum(node: Layout): [number, number] {
  if (node.kind === "panel") return [...panels[node.id].min];
  const [aw, ah] = minimum(node.a);
  const [bw, bh] = minimum(node.b);
  return node.axis === "row"
    ? [aw + bw + gap, Math.max(ah, bh)]
    : [Math.max(aw, bw), ah + bh + gap];
}

function orderedPanels(node: Layout): Panel[] {
  return node.kind === "panel"
    ? [node.id]
    : [...orderedPanels(node.a), ...orderedPanels(node.b)];
}

export function compactRatios(node: Layout): number[] {
  return node.kind === "panel" ? [] : [node.ratio, ...compactRatios(node.b)];
}

export function compactLayout(node: Layout, ratios?: number[]): Layout {
  const ids = orderedPanels(node);
  const stack = (at: number): Layout => {
    const current = panel(ids[at]);
    if (at === ids.length - 1) return current;
    const rest = stack(at + 1);
    const firstHeight = minimum(current)[1] + 30;
    const restHeight = minimum(rest)[1] + 30 * (ids.length - at - 1);
    return split(
      "column",
      (ratios?.length === ids.length - 1 ? ratios[at] : undefined) ??
        firstHeight / (firstHeight + restHeight),
      current,
      rest,
    );
  };
  return stack(0);
}

export function contains(node: Layout | null, id: Panel): boolean {
  if (!node) return false;
  return node.kind === "panel"
    ? node.id === id
    : contains(node.a, id) || contains(node.b, id);
}

export function remove(node: Layout, id: Panel): Layout | null {
  if (node.kind === "panel") return node.id === id ? null : node;
  const a = remove(node.a, id);
  const b = remove(node.b, id);
  return a && b ? split(node.axis, node.ratio, a, b) : (a ?? b);
}

export function dock(
  node: Layout,
  moving: Panel,
  target: Panel,
  edge: Edge,
  compact = false,
): Layout {
  if (moving === target || !contains(node, moving) || !contains(node, target))
    return node;
  if (compact && (edge === "top" || edge === "bottom")) {
    // In a stack, adjacent panels can belong to different wide-layout splits.
    // Rebuilding those splits for an unchanged order would move them on resize.
    const order = orderedPanels(node);
    const adjacent = order.indexOf(target) + (edge === "top" ? -1 : 1);
    if (order[adjacent] === moving) return node;
  }
  const rest = remove(node, moving);
  if (!rest) return node;
  const axis = edge === "left" || edge === "right" ? "row" : "column";
  const first = edge === "left" || edge === "top";
  const insert = (item: Layout): Layout => {
    if (item.kind === "split")
      return split(item.axis, item.ratio, insert(item.a), insert(item.b));
    if (item.id !== target) return item;
    return first
      ? split(axis, 0.5, panel(moving), item)
      : split(axis, 0.5, item, panel(moving));
  };
  return insert(rest);
}

export function resizePosition(
  node: Split,
  available: number,
  requested: number,
): number {
  const dimension = node.axis === "row" ? 0 : 1;
  const a = minimum(node.a)[dimension];
  const b = minimum(node.b)[dimension];
  if (available < a + b) return a;
  return Math.min(available - b, Math.max(a, requested));
}

export function decode(value: unknown): Layout | null {
  let total = 0;
  const seen = new Set<Panel>();
  const parse = (raw: unknown): Layout => {
    if (
      ++total > Object.keys(panels).length * 2 - 1 ||
      typeof raw !== "object" ||
      raw === null
    )
      throw new Error("Неверная сетка");
    const v = raw as Record<string, unknown>;
    if (
      v.kind === "panel" &&
      isPanel(v.id) &&
      v.id !== "simulator" &&
      !seen.has(v.id)
    ) {
      seen.add(v.id);
      return panel(v.id);
    }
    if (
      v.kind === "split" &&
      (v.axis === "row" || v.axis === "column") &&
      typeof v.ratio === "number" &&
      v.ratio > 0 &&
      v.ratio < 1
    )
      return split(v.axis, v.ratio, parse(v.a), parse(v.b));
    throw new Error("Неверная сетка");
  };
  return value === null ? null : parse(value);
}
