import {
  accents,
  defaultTheme,
  themes,
  type AccentId,
  type ThemeId,
} from "./catalog";

export type AppearancePreferences = {
  version: 1;
  themeId: ThemeId;
  accentId: AccentId | null;
};

const key = "pacmahs.appearance";

export function parseAppearance(raw: string | null): AppearancePreferences {
  const fallback: AppearancePreferences = {
    version: 1,
    themeId: defaultTheme.id,
    accentId: null,
  };
  if (!raw) return fallback;
  try {
    const data: unknown = JSON.parse(raw);
    if (
      !data ||
      typeof data !== "object" ||
      !("version" in data) ||
      data.version !== 1
    )
      return fallback;
    return {
      version: 1,
      themeId:
        "themeId" in data
          ? (themes.find(({ id }) => id === data.themeId)?.id ??
            fallback.themeId)
          : fallback.themeId,
      accentId:
        "accentId" in data
          ? (accents.find(({ id }) => id === data.accentId)?.id ?? null)
          : null,
    };
  } catch {
    return fallback;
  }
}

export function readAppearance(): AppearancePreferences {
  try {
    return parseAppearance(localStorage.getItem(key));
  } catch {
    return parseAppearance(null);
  }
}

export function writeAppearance(value: AppearancePreferences): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
