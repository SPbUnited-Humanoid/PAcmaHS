import { decode, type Layout } from "./layout";

const key = "pacmahs.workspace.layouts";
export type SavedLayout = { name: string; tree: Layout | null };
export type Workspace = { active: Layout | null; saved: SavedLayout[] };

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
    const { name, tree } = entry as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name !== name.trim() ||
      name.length > 60 ||
      names.has(name)
    )
      throw new Error("Некорректное имя раскладки");
    names.add(name);
    return { name, tree: decode(tree) };
  });
  return { active: decode(data.active), saved };
}

export const serialize = (workspace: Workspace): string =>
  JSON.stringify({ version: 1, ...workspace }, null, 2);

export function loadWorkspace(storage = localStorage): Workspace | undefined {
  const stored = storage.getItem(key);
  return stored ? parseWorkspace(stored) : undefined;
}

export function saveWorkspace(
  workspace: Workspace,
  storage = localStorage,
): void {
  storage.setItem(key, serialize(workspace));
}
