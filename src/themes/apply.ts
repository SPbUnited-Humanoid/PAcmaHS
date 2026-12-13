import { simulatorSurfaces } from "./simulator";
import { accents, defaultTheme, noThemeDecoration, themes } from "./catalog";
import type { AppearancePreferences } from "./preferences";

// Use the document root so the dialog, updater and drag preview share the theme.
export function applyAppearance(
  root: HTMLElement,
  value: AppearancePreferences,
  simulator = false,
): void {
  const theme = themes.find(({ id }) => id === value.themeId) ?? defaultTheme;
  const accentId = simulator ? "teal" : (value.accentId ?? theme.defaultAccent);
  const accent = accents.find(({ id }) => id === accentId);
  root.toggleAttribute("data-simulator", simulator);
  root.dataset.theme = theme.id;
  root.dataset.accent = accent?.id ?? theme.defaultAccent;
  root.style.colorScheme = theme.scheme;
  const tokens = {
    ...theme.tokens,
    ...theme.presentation,
    ...noThemeDecoration,
    ...(!simulator && "decoration" in theme ? theme.decoration : {}),
    ...accent?.tokens,
    ...(!simulator && !value.accentId && "defaultAccentOverrides" in theme
      ? theme.defaultAccentOverrides
      : {}),
    ...(simulator ? simulatorSurfaces : {}),
  };
  for (const [name, token] of Object.entries(tokens)) {
    root.style.setProperty(name, token);
  }
}
