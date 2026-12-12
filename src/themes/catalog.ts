import { accents } from "./accents";
import { graphite } from "./graphite";

type ThemeContract = {
  id: string;
  label: string;
  scheme: "dark" | "light";
  defaultAccent: (typeof accents)[number]["id"];
  tokens: Readonly<Record<keyof typeof graphite.tokens, string>>;
};

export const themes = [graphite] as const satisfies readonly ThemeContract[];
export const defaultTheme = graphite;
export { accents };

export type ThemeId = (typeof themes)[number]["id"];
export type AccentId = (typeof accents)[number]["id"];
