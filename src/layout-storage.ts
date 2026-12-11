import { decode, panels, type Layout } from "./layout";

const key = "pacmahs.workspace.layouts";
const archivePrefix = key + ".recovery.";
type CompactSizes = { compact?: number[] };
export type SavedLayout = { name: string; tree: Layout | null } & CompactSizes;
export type Workspace = {
  active: Layout | null;
  saved: SavedLayout[];
  // Saved names are unique and immutable; unlike an array index an identity survives reordering.
  selectedName?: string;
} & CompactSizes;

function compactSizes(value: unknown): CompactSizes {
  // Optional additive preference: v1 clients ignore it; a damaged preference
  // must not make an otherwise readable layout unusable.
  return Array.isArray(value) &&
    value.length < Object.keys(panels).length &&
    value.every((n) => typeof n === "number" && n > 0 && n < 1)
    ? { compact: value }
    : {};
}

export function parseWorkspace(json: string): Workspace {
  const data = JSON.parse(json);
  if (
    data?.version !== 1 ||
    !Array.isArray(data.saved) ||
    data.saved.length > 50
  )
    throw new Error("Неподдерживаемый формат раскладок");
  const names = new Set<string>();
  const saved = data.saved.map((entry: unknown): SavedLayout => {
    if (!entry || typeof entry !== "object")
      throw new Error("Неверная раскладка");
    const { name, tree, compact } = entry as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name !== name.trim() ||
      name.length > 60 ||
      names.has(name)
    )
      throw new Error("Некорректное имя раскладки");
    names.add(name);
    return { name, tree: decode(tree), ...compactSizes(compact) };
  });
  return {
    active: decode(data.active),
    saved,
    ...compactSizes(data.compact),
    ...(typeof data.selectedName === "string" && names.has(data.selectedName)
      ? { selectedName: data.selectedName }
      : {}),
  };
}

export const serialize = (workspace: Workspace): string =>
  JSON.stringify({ version: 1, ...workspace }, null, 2);

export function loadWorkspace(storage = localStorage): Workspace | undefined {
  const stored = storage.getItem(key);
  return stored === null ? undefined : parseWorkspace(stored);
}

export function saveWorkspace(
  workspace: Workspace,
  storage = localStorage,
): void {
  storage.setItem(key, serialize(workspace));
}

export function recoveryCopies(storage = localStorage): string[] {
  return Object.keys(storage)
    .filter((key) => key.startsWith(archivePrefix))
    .sort()
    .reverse();
}

/** Only an explicit reset/import can replace unreadable data, after archiving its exact bytes. */
export function replaceUnreadable(
  workspace: Workspace,
  storage = localStorage,
): void {
  const raw = storage.getItem(key);
  if (raw !== null) {
    const prefix = archivePrefix + new Date().toISOString();
    let dest = prefix;
    for (let i = 1; storage.getItem(dest) !== null; i++)
      dest = prefix + "." + i;
    storage.setItem(dest, raw); // Quota/permission errors leave the primary value untouched.
  }
  saveWorkspace(workspace, storage);
}
export function rawCopy(id: string, storage = localStorage): string | null {
  return id === "current"
    ? storage.getItem(key)
    : id.startsWith(archivePrefix)
      ? storage.getItem(id)
      : null;
}
export function recoveryLabel(id: string): string {
  return id === "current"
    ? "Исходник до восстановления"
    : id.slice(archivePrefix.length).replace("T", " ");
}
