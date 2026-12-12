import type { K1Snapshot } from "./k1-client";

const SPAN = 5 * 60_000;
const STALE = 3_000;
const WIDTH = 270;
const HEIGHT = 120;
const MAX_TEMP = 128;

type Point = { at: number; peak: number; group: number };

export class TemperatureHistory {
  private readings: Point[] = [];
  private fresh = false;
  private now = 0;
  private group = 0;

  reset(): void {
    this.readings = [];
    this.fresh = false;
    this.now = 0;
    this.group = 0;
  }

  update(snapshot: K1Snapshot | null, now: number): void {
    this.now = Math.max(this.now, now);
    const temperatures = snapshot?.temperatures;
    const sample =
      snapshot?.connection.status === "connected" &&
      temperatures?.status === "available"
        ? temperatures.sample
        : null;
    const previous = this.readings.at(-1);
    const peak = sample?.value.reduce(
      (max, { celsius }) =>
        Number.isFinite(celsius) && celsius > 0 && celsius <= 127
          ? Math.max(max, celsius)
          : max,
      0,
    );
    const at = sample?.receivedAtMs;
    const fresh =
      typeof at === "number" &&
      Number.isFinite(at) &&
      at <= this.now &&
      this.now - at < STALE &&
      Boolean(peak);
    if (fresh && at !== undefined && peak && (!previous || at > previous.at)) {
      if (!this.fresh || !previous || at - previous.at >= STALE) this.group++;
      this.readings.push({ at, peak, group: this.group });
    }
    this.fresh = fresh;
    this.readings = this.readings
      .filter(({ at }) => this.now - at <= SPAN)
      .slice(-900);
  }

  view() {
    return {
      fresh: this.fresh,
      points: this.readings.map((p) => ({
        ...p,
        x: WIDTH * (1 - (this.now - p.at) / SPAN),
        y: HEIGHT * (1 - p.peak / MAX_TEMP),
      })),
    };
  }
}

export function liveTemperaturePlot(): string {
  return `<div class="plot live-battery" data-live-temperatures role="group"
    aria-label="Максимальная температура среди доступных приводов за пять минут. Стрелки выбирают измерение.">
    <svg viewBox="0 0 270 120" preserveAspectRatio="none" aria-hidden="true"></svg>
    <span class="no-series" data-temperature-empty>Нет телеметрии</span>
    <span class="no-series battery-gap" data-temperature-gap hidden>Нет свежих данных</span>
    <div class="chart-inspection" data-temperature-inspection hidden><span class="chart-crosshair"></span></div>
    <span class="chart-value chart-ink-0" data-temperature-detail role="status" hidden></span>
  </div>`;
}

type PlotState = ReturnType<TemperatureHistory["view"]>;
const frames = new WeakMap<HTMLElement, PlotState>();
const clock = new Intl.DateTimeFormat("ru-RU", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
export function renderLiveTemperatures(plot: HTMLElement, state: PlotState) {
  const initialized = frames.has(plot);
  frames.set(plot, state);
  const detail = plot.querySelector<HTMLElement>("[data-temperature-detail]")!;
  const inspection = plot.querySelector<HTMLElement>(
    "[data-temperature-inspection]",
  )!;
  const line = inspection.querySelector<HTMLElement>(".chart-crosshair")!;
  const reveal = (at?: number) => {
    const p = frames.get(plot)?.points.find((p) => p.at === at);
    detail.hidden = inspection.hidden = !p;
    if (!p) {
      delete detail.dataset.at;
      return;
    }
    const progress = (p.x / WIDTH) * 100;
    detail.dataset.at = String(p.at);
    detail.textContent = `${clock.format(p.at)} · макс. ${p.peak} °C`;
    detail.style.left = `${Math.min(96, Math.max(4, progress))}%`;
    detail.style.top = "8px";
    detail.style.transform = progress > 50 ? "translateX(-100%)" : "";
    line.style.left = `${progress}%`;
  };
  if (!initialized) {
    plot.addEventListener("pointermove", (event) => {
      const rect = plot.getBoundingClientRect();
      if (!rect.width) return;
      const x = ((event.clientX - rect.left) / rect.width) * WIDTH;
      const nearest = frames
        .get(plot)!
        .points.reduce<PlotState["points"][number] | undefined>(
          (best, p) =>
            !best || Math.abs(p.x - x) <= Math.abs(best.x - x) ? p : best,
          undefined,
        );
      reveal(nearest?.at);
    });
    plot.addEventListener("pointerleave", () => reveal());
    plot.addEventListener("blur", () => reveal());
    plot.addEventListener("keydown", (event) => {
      const points = frames.get(plot)!.points;
      const current = points.findIndex(
        (p) => p.at === Number(detail.dataset.at),
      );
      let i: number;
      switch (event.key) {
        case "Escape":
          reveal();
          return;
        case "Home":
          i = 0;
          break;
        case "End":
          i = points.length - 1;
          break;
        case "ArrowRight":
          i = current < 0 ? points.length - 1 : current + 1;
          break;
        case "ArrowLeft":
          i = current < 0 ? points.length - 1 : current - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      reveal(points[Math.min(points.length - 1, Math.max(0, i))]?.at);
    });
  }
  const groups = new Map<number, PlotState["points"]>();
  for (const p of state.points) {
    if (!groups.has(p.group)) groups.set(p.group, []);
    groups.get(p.group)!.push(p);
  }
  plot.querySelector("svg")!.innerHTML = Array.from(groups.values(), (group) =>
    group.length === 1
      ? `<circle data-battery-point cx="${group[0].x.toFixed(2)}" cy="${group[0].y.toFixed(2)}" r="2"/>`
      : `<polyline class="series series-0" points="${group.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ")}"/>`,
  ).join("");
  plot.querySelector<HTMLElement>("[data-temperature-empty]")!.hidden =
    state.points.length > 0;
  plot.querySelector<HTMLElement>("[data-temperature-gap]")!.hidden =
    state.fresh || !state.points.length;
  plot.dataset.samples = String(state.points.length);
  detail.style.pointerEvents = "none";
  if (state.points.length) plot.tabIndex = 0;
  else plot.removeAttribute("tabindex");
  reveal(Number(detail.dataset.at));
}
