/** Only these six combinations can start a local K1 match. */
export type MatchConfig =
  | { format: "solo"; working: "one" }
  | { format: "duel"; working: "one" | "all" }
  | { format: "teams"; working: "one" | "team" | "all" };
