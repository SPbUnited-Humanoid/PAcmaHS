import { accents } from "./accents";
import { graphite } from "./graphite";
import { modern } from "./modern";
import type { ThemePresentation } from "./presentation";

type ThemeContract = {
  id: string;
  label: string;
  scheme: "dark" | "light";
  defaultAccent: (typeof accents)[number]["id"];
  presentation: ThemePresentation;
  tokens: Readonly<Record<keyof typeof graphite.tokens, string>>;
};

export const themes = [
  graphite,
  modern,
] as const satisfies readonly ThemeContract[];
export const defaultTheme = graphite;
export { accents };

export type ThemeId = (typeof themes)[number]["id"];
export type AccentId = (typeof accents)[number]["id"];
