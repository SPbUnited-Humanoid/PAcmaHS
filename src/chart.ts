import { liveTemperaturePlot } from "./temperature-history";
import "./chart.css";
import { liveBatteryPlot } from "./battery-history";

const width = 270;
const height = 120;

const definitions = {
  battery: {
    title: "Заряд батареи",
    unit: "%",
    high: 100,
    low: 0,
    series: [
      { label: "Заряд", samples: [31, 31, 34, 34, 36, 36, 41, 41, 46, 46] },
    ],
  },
  temperature: {
    title: "Температура приводов",
    unit: "°C",
    high: 55,
    low: 35,
    series: [
      { label: "Демо 1", samples: [66, 64, 42, 43, 24, 21, 21, 36, 42, 48] },
      { label: "Демо 2", samples: [78, 71, 66, 50, 36, 36, 30, 42, 45, 50] },
      { label: "Демо 3", samples: [92, 82, 82, 66, 66, 55, 55, 52, 48, 47] },
      { label: "Демо 4", samples: [104, 100, 91, 91, 82, 72, 81, 69, 78, 75] },
    ],
  },
};

type Kind = keyof typeof definitions;
const clamp = (n: number, min: number, max: number) =>
  Math.max(min, Math.min(n, max));
const labelNumber = new Intl.NumberFormat("ru", {
  maximumFractionDigits: 1,
});

function interpolate(series: number[], progress: number): number {
  const offset = progress * (series.length - 1);
  const left = Math.floor(offset);
  return (
    series[left] + (series[Math.ceil(offset)] - series[left]) * (offset - left)
  );
}

function valueLabel(kind: Kind, plotY: number): string {
  const { high, low, unit } = definitions[kind];
  return (
    labelNumber.format(high - (plotY / height) * (high - low)) + " " + unit
  );
}

// Both the SVG and its inspection cursor must use the same demo sample.
function demoSeries(kind: Kind, charge?: number) {
  const { series } = definitions[kind];
  if (kind !== "battery" || charge === undefined) return series;
  const samples = series[0].samples;
  const last = height * (1 - charge / 100);
  return [
    {
      label: series[0].label,
      samples: samples.map((y, i) =>
        clamp(
          y + ((last - samples[samples.length - 1]) * i) / (samples.length - 1),
          0,
          height,
        ),
      ),
    },
  ];
}

class ChartPlot extends HTMLElement {
  connectedCallback(): void {
    const kind = this.dataset.chart;
    if (kind !== "battery" && kind !== "temperature") return;
    if (this.querySelector(".chart-inspection")) {
      this.onResize?.observe(this);
      return;
    }
    const series = demoSeries(
      kind,
      this.dataset.charge === undefined
        ? undefined
        : Number(this.dataset.charge),
    );
    const overlay = document.createElement("div");
    overlay.className = "chart-inspection";
    overlay.hidden = true;
    overlay.setAttribute("aria-hidden", "true");
    const line = document.createElement("div");
    line.className = "chart-crosshair";
    overlay.append(line);
    const markers = series.map((_, i) => {
      const dot = document.createElement("span");
      const label = document.createElement("span");
      dot.className = "chart-marker chart-ink-" + i;
      label.className = "chart-value chart-ink-" + i;
      overlay.append(dot, label);
      return { dot, label };
    });
    this.append(overlay);
    const announcement = document.createElement("span");
    announcement.className = "chart-announcement";
    announcement.setAttribute("role", "status");
    this.append(announcement);
    let progress = 0.5;
    let active = false;
    const render = (speak = false) => {
      const plotWidth = this.clientWidth;
      const plotHeight = this.clientHeight;
      if (!plotWidth || !plotHeight) return;
      const x = progress * plotWidth;
      overlay.hidden = false;
      line.style.left = Math.min(x, plotWidth - 1) + "px";
      const values = markers.map(({ dot, label }, i) => {
        const sample = interpolate(series[i].samples, progress);
        const y = (sample / height) * plotHeight;
        dot.style.left = x + "px";
        dot.style.top = y + "px";
        label.hidden = false;
        label.textContent =
          (kind === "temperature" ? series[i].label + ": " : "") +
          valueLabel(kind, sample);
        return { label, y };
      });
      const boxes = values
        .map(({ label, y }) => {
          const { width, height } = label.getBoundingClientRect();
          return {
            label,
            left: clamp(
              x + 9 + width <= plotWidth ? x + 9 : x - 9 - width,
              0,
              Math.max(0, plotWidth - width),
            ),
            top: clamp(y - height / 2, 0, Math.max(0, plotHeight - height)),
            width,
            height,
          };
        })
        .sort((a, b) => a.top - b.top);
      let bottom = -Infinity;
      for (const box of boxes) {
        box.label.style.left = box.left + "px";
        box.label.style.top = box.top + "px";
        // Keep every intersection dot, but only display labels that fit.
        box.label.hidden =
          box.top < bottom + 3 ||
          box.width > plotWidth ||
          box.height > plotHeight;
        if (!box.label.hidden) bottom = box.top + box.height;
      }
      if (speak)
        announcement.textContent = values
          .map(({ label }) => label.textContent)
          .join(", ");
    };
    const clear = () => {
      active = false;
      overlay.hidden = true;
      announcement.textContent = "";
    };
    this.addEventListener("pointermove", (event) => {
      if (event.pointerType === "touch") return;
      const box = this.getBoundingClientRect();
      progress = clamp((event.clientX - box.left) / box.width, 0, 1);
      active = true;
      render();
    });
    this.addEventListener("pointerleave", clear);
    this.addEventListener("blur", clear);
    this.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        clear();
        return;
      }
      const step = 1 / (series[0].samples.length - 1);
      switch (event.key) {
        case "ArrowLeft":
          progress = clamp(progress - step, 0, 1);
          break;
        case "ArrowRight":
          progress = clamp(progress + step, 0, 1);
          break;
        case "Home":
          progress = 0;
          break;
        case "End":
          progress = 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      active = true;
      render(true);
    });
    this.onResize = new ResizeObserver(() => {
      if (active) render();
    });
    this.onResize.observe(this);
  }

  private onResize?: ResizeObserver;
  disconnectedCallback(): void {
    this.onResize?.disconnect();
  }
}

customElements.define("k1-chart-plot", ChartPlot);

export function chart(kind: Kind, demo: boolean, charge?: number): string {
  const { title, unit, high, low } = definitions[kind];
  const series = demoSeries(kind, charge);
  const axis = Array.from({ length: 5 }, (_, i) => {
    const value =
      kind === "temperature" && !demo
        ? 128 - 32 * i
        : high - ((high - low) * i) / 4;
    return "<span>" + value + (unit === "%" ? "%" : "°") + "</span>";
  }).join("");
  const plot = demo
    ? '<k1-chart-plot class="plot" data-chart="' +
      kind +
      (charge === undefined ? "" : '" data-charge="' + charge) +
      '" tabindex="0" role="group" aria-label="' +
      title +
      '. Демо. Стрелки перемещают курсор по графику, Escape скрывает его.">' +
      '<svg viewBox="0 0 270 120" preserveAspectRatio="none" aria-hidden="true">' +
      series
        .map(
          ({ samples }, i) =>
            '<polyline class="series series-' +
            i +
            '" points="' +
            samples
              .map((y, x) => (x * width) / (samples.length - 1) + "," + y)
              .join(" ") +
            '"/>',
        )
        .join("") +
      "</svg></k1-chart-plot>"
    : kind === "battery"
      ? liveBatteryPlot()
      : liveTemperaturePlot();
  const legend =
    demo && kind === "temperature"
      ? '<div class="chart-legend" aria-label="Демонстрационные ряды температур">' +
        series
          .map(
            (s, i) =>
              '<span class="chart-key chart-ink-' +
              i +
              '"><i aria-hidden="true"></i>' +
              s.label +
              "</span>",
          )
          .join("") +
        "</div>"
      : "";
  return (
    '<div class="chart"><div class="chart-axis">' +
    axis +
    "</div>" +
    plot +
    '<div class="chart-time"><span>−5 мин</span><span>−2 мин</span><span>' +
    (demo && charge === undefined ? "Пример" : "Сейчас") +
    "</span></div></div>" +
    legend
  );
}
