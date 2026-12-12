import { accents, defaultTheme, themes } from "./catalog";
import type { AppearancePreferences } from "./preferences";

// Use the document root so the dialog, updater and drag preview share the theme.
export function applyAppearance(
  root: HTMLElement,
  value: AppearancePreferences,
): void {
  const theme = themes.find(({ id }) => id === value.themeId) ?? defaultTheme;
  const accent = accents.find(
    ({ id }) => id === (value.accentId ?? theme.defaultAccent),
  );
  root.dataset.theme = theme.id;
  root.dataset.accent = accent?.id ?? theme.defaultAccent;
  root.style.colorScheme = theme.scheme;
  const tokens = { ...theme.tokens, ...accent?.tokens };
  for (const [name, token] of Object.entries(tokens)) {
    root.style.setProperty(name, token);
  }
}
