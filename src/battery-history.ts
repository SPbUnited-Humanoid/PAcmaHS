import type { K1Snapshot } from "./k1-client";

const SPAN = 5 * 60_000;
const STALE = 10_000;
const LIMIT = 900;
const WIDTH = 270;
const HEIGHT = 120;

type Point = { at: number; percent: number; group: number };

export class BatteryHistory {
  private readings: Point[] = [];
  private separated = true;
  private group = 0;
  private last = -Infinity;
  private now = 0;
  private fresh = false;

  reset(): void {
    this.readings = [];
    this.separated = true;
    this.group = 0;
    this.last = -Infinity;
    this.now = 0;
    this.fresh = false;
  }

  update(snapshot: K1Snapshot | null, now: number): void {
    this.now = Math.max(this.now, now);
    const battery = snapshot?.battery;
    const sample =
      snapshot?.connection.status === "connected" &&
      battery?.status === "available"
        ? battery.sample
        : null;
    const at = sample?.receivedAtMs;
    const percent = sample?.value.percent;
    this.fresh =
      typeof at === "number" &&
      Number.isFinite(at) &&
      at <= this.now &&
      this.now - at < STALE &&
      typeof percent === "number" &&
      Number.isFinite(percent) &&
      percent >= 0 &&
      percent <= 100;
    if (!this.fresh) {
      this.separated = true;
    } else if (at! > this.last) {
      if (this.separated || at! - this.last >= STALE) this.group++;
      this.readings.push({ at: at!, percent: percent!, group: this.group });
      this.last = at!;
      this.separated = false;
    }
    this.readings = this.readings
      .filter(({ at }) => this.now - at <= SPAN)
      .slice(-LIMIT);
  }

  view() {
    return {
      fresh: this.fresh,
      points: this.readings.map((p) => ({
        ...p,
        x: WIDTH * (1 - (this.now - p.at) / SPAN),
        y: HEIGHT * (1 - p.percent / 100),
      })),
    };
  }
}

const measurements = new WeakMap<
  HTMLElement,
  ReturnType<BatteryHistory["view"]>
>();

export function liveBatteryPlot(): string {
  return `<div class="plot live-battery" data-live-battery role="group"
    aria-label="История заряда за пять минут. Стрелки выбирают измерение.">
    <svg viewBox="0 0 270 120" preserveAspectRatio="none" aria-hidden="true"></svg>
    <span class="no-series" data-battery-empty>Нет телеметрии</span>
    <span class="no-series battery-gap" data-battery-gap hidden>Нет свежих данных</span>
    <span class="chart-value chart-ink-0" data-battery-detail role="status" hidden></span>
  </div>`;
}

const coordinate = (n: number) => n.toFixed(2);
const pct = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const time = new Intl.DateTimeFormat("ru-RU", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

export function renderLiveBattery(
  plot: HTMLElement,
  state: ReturnType<BatteryHistory["view"]>,
) {
  const initialized = measurements.has(plot);
  measurements.set(plot, state);
  const relief = plot.querySelector<HTMLElement>("[data-battery-detail]")!;
  const readout = (requested?: number) => {
    const points = measurements.get(plot)!.points;
    const at = requested ?? Number(relief.dataset.at);
    const index = points.findIndex((p) => p.at === at);
    if (index < 0) {
      relief.hidden = true;
      return;
    }
    const p = points[index];
    relief.dataset.at = String(p.at);
    relief.textContent = `${time.format(p.at)} · ${pct.format(p.percent)} %`;
    relief.style.left = `${Math.max(3, Math.min(95, (100 * p.x) / WIDTH))}%`;
    relief.style.top = `${Math.max(12, Math.min(92, (100 * p.y) / HEIGHT))}%`;
    relief.hidden = false;
  };
  if (!initialized) {
    plot.addEventListener("pointermove", (event) => {
      const bounds = plot.getBoundingClientRect();
      if (bounds.width <= 0) return;
      const x = (WIDTH * (event.clientX - bounds.left)) / bounds.width;
      const best = measurements
        .get(plot)!
        .points.reduce<(typeof state.points)[number] | undefined>(
          (nearest, p) =>
            !nearest || Math.abs(p.x - x) < Math.abs(nearest.x - x)
              ? p
              : nearest,
          undefined,
        );
      if (best) readout(best.at);
    });
    const clear = () => {
      delete relief.dataset.at;
      relief.hidden = true;
    };
    plot.addEventListener("pointerleave", clear);
    plot.addEventListener("blur", clear);
    plot.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        clear();
        return;
      }
      const pts = measurements.get(plot)!.points;
      if (
        !pts.length ||
        !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
      )
        return;
      const i = pts.findIndex((p) => p.at === Number(relief.dataset.at));
      const target =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? pts.length - 1
            : i < 0
              ? pts.length - 1
              : Math.max(
                  0,
                  Math.min(
                    pts.length - 1,
                    i + (event.key === "ArrowRight" ? 1 : -1),
                  ),
                );
      event.preventDefault();
      readout(pts[target].at);
    });
  }

  const paths = new Map<number, typeof state.points>();
  for (const point of state.points) {
    if (!paths.has(point.group)) paths.set(point.group, []);
    paths.get(point.group)!.push(point);
  }
  plot.querySelector("svg")!.innerHTML = Array.from(paths.values(), (group) =>
    group.length === 1
      ? `<circle data-battery-point cx="${coordinate(group[0].x)}" cy="${coordinate(group[0].y)}" r="2" />`
      : `<polyline data-battery-segment class="series series-0" points="${group.map((p) => `${coordinate(p.x)},${coordinate(p.y)}`).join(" ")}" />`,
  ).join("");
  plot.querySelector<HTMLElement>("[data-battery-empty]")!.hidden =
    state.points.length > 0;
  plot.querySelector<HTMLElement>("[data-battery-gap]")!.hidden =
    state.fresh || !state.points.length;
  plot.dataset.samples = String(state.points.length);
  if (state.points.length) plot.tabIndex = 0;
  else plot.removeAttribute("tabindex");
  readout();
}
