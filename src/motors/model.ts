import type { K1Snapshot } from "../k1-client";

export const metrics = {
  temperature: { label: "Температура", short: "T", unit: "°C", digits: 0 },
  position: { label: "Положение", short: "q", unit: "рад", digits: 2 },
  velocity: { label: "Скорость", short: "dq", unit: "рад/с", digits: 2 },
  modeRaw: { label: "Режим (raw)", short: "mode", unit: "", digits: 0 },
  rawTemperature: {
    label: "Температура (raw)",
    short: "raw T",
    unit: "",
    digits: 0,
  },
} as const;
export type Metric = keyof typeof metrics;
export type Severity = "normal" | "unknown" | "warning" | "error";
export type Values = Partial<Record<Metric, number>>;
export type Settings = {
  version: 2;
  pins: Metric[];
  warning: number;
  error: number;
};
export const defaults: Settings = {
  version: 2,
  pins: ["temperature"],
  warning: 65,
  error: 80,
};
export const prefKey = "pacmahs.motor-inspector.v1";
export const isMetric = (k: unknown): k is Metric =>
  typeof k === "string" && Object.hasOwn(metrics, k);
export function validLimits(w: number, e: number): boolean {
  return (
    Number.isFinite(w) && Number.isFinite(e) && w >= 0 && e <= 255 && w < e
  );
}
export function decodeSettings(raw: unknown): Settings {
  if (raw && typeof raw === "object") {
    const s = raw as Partial<Omit<Settings, "version">> & {
      version?: unknown;
      mode?: unknown;
    };
    if (
      (s.version === 1 || s.version === 2) &&
      Array.isArray(s.pins) &&
      typeof s.warning === "number" &&
      typeof s.error === "number" &&
      validLimits(s.warning, s.error)
    )
      return {
        version: 2,
        pins: [
          ...new Set([
            ...(s.version === 1
              ? [isMetric(s.mode) ? s.mode : ("temperature" as const)]
              : []),
            ...s.pins.filter(isMetric),
          ]),
        ],
        warning: s.warning,
        error: s.error,
      };
  }
  return { ...defaults, pins: [...defaults.pins] };
}
export function severity(t: number | undefined, s: Settings): Severity {
  if (typeof t !== "number" || !Number.isFinite(t)) return "unknown";
  return t >= s.error ? "error" : t >= s.warning ? "warning" : "normal";
}
export function metricsFor(pins: Metric[], s: Severity): Metric[] {
  return [
    ...new Set<Metric>([
      ...pins,
      ...(s === "warning" || s === "error" ? ["temperature" as const] : []),
    ]),
  ];
}
/** Filter after selecting parameters; numeric zero is a real reading. */
export function measured(keys: readonly Metric[], values: Values): Metric[] {
  return keys.filter((k) => Number.isFinite(values[k]));
}
export function isCrank(i: number): boolean {
  return [14, 15, 20, 21].includes(i);
}
export function motorValues(
  id: number,
  demo: boolean,
  snapshot: Pick<K1Snapshot, "connection" | "joints" | "temperatures"> | null,
): Values {
  const status = demo ? "demo" : "available";
  if (snapshot?.connection.status !== (demo ? "demo" : "connected")) return {};
  // Only live parallel temperatures identify the physical cranks. Neither
  // serial ankle kinematics nor the serial demo fixture measures a crank.
  const crank = isCrank(id);
  if (crank && demo) return {};
  const j =
    !crank && snapshot.joints?.status === status
      ? snapshot.joints.sample.value.find((j) => j.index === id)
      : undefined;
  const temperature =
    snapshot.temperatures?.status === status
      ? snapshot.temperatures.sample.value.find((t) => t.index === id)?.celsius
      : undefined;
  // Raw SDK temperature is not implicitly Celsius.
  return Object.fromEntries(
    Object.entries({
      position: j?.positionRad,
      velocity: j?.velocityRadS,
      modeRaw: j?.motorModeRaw,
      rawTemperature: j?.motorTemperatureRaw,
      temperature,
    }).filter(([, v]) => typeof v === "number" && Number.isFinite(v)),
  );
}
export function formatValue(k: Metric, v: number | undefined): string {
  if (v === undefined) return "—";
  const { digits, unit } = metrics[k];
  return v.toFixed(digits) + (unit ? " " + unit : "");
}
