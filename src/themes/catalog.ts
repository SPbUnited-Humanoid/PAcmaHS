import { accents } from "./accents";
import { graphite } from "./graphite";
import { modern } from "./modern";
import { spbunited } from "./spbunited";
import type { ThemePresentation } from "./presentation";

export const noThemeDecoration = {
  "--console-gradient": "none",
};

type ThemeContract = {
  id: string;
  label: string;
  scheme: "dark" | "light";
  defaultAccent: (typeof accents)[number]["id"];
  presentation: ThemePresentation;
  decoration?: Readonly<Record<keyof typeof noThemeDecoration, string>>;
  defaultAccentOverrides?: Readonly<
    Partial<Record<keyof (typeof accents)[number]["tokens"], string>>
  >;
  tokens: Readonly<Record<keyof typeof graphite.tokens, string>>;
};

export const themes = [
  graphite,
  modern,
  spbunited,
] as const satisfies readonly ThemeContract[];
export const defaultTheme = graphite;
export { accents };

export type ThemeId = (typeof themes)[number]["id"];
export type AccentId = (typeof accents)[number]["id"];
