import "./panel.css";
import type { JointReading, K1Snapshot } from "../k1-client";
import meshUrl from "./assets/k1-front.svg";
import licenseText from "./assets/Booster-LICENSE.txt?raw";
import simLicenseText from "./assets/NUSim-LICENSE.txt?raw";
import atlas from "./assets/zones.json";
import verifiedParts from "./assets/drive-parts.json";
import fixture from "../../src-tauri/fixtures/k1-demo.ndjson?raw";
import {
  decodeSettings,
  formatValue,
  isCrank,
  isMetric,
  metrics,
  measured,
  metricsFor,
  motorValues,
  prefKey,
  severity,
  validLimits,
  type Metric,
} from "./model";

const labels = [
  "Голова · yaw",
  "Голова · pitch",
  ...["Л", "П"].flatMap((s) =>
    ["Плечо · pitch", "Плечо · roll", "Плечо · yaw", "Локоть"].map(
      (n) => s + " · " + n,
    ),
  ),
  ...["Л", "П"].flatMap((s) =>
    [
      "Бедро · pitch",
      "Бедро · roll",
      "Бедро · yaw",
      "Колено",
      "Голень · верх",
      "Голень · низ",
    ].map((n) => s + " · " + n),
  ),
];
const columns = [
  [0, 6, 7, 8, 9, 16, 17, 18, 19, 20, 21],
  [1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15],
];
type DriveLocation = { x: number; y: number; joint: string };
type DrivePart = {
  id: number;
  pathSvg: string;
  description: string;
  visibility: "external" | "under-shell";
};
const zones: DriveLocation[] = atlas.motors;
const modelScale = atlas.image.height / atlas.viewBox[3];
function motorAxis({ x, y }: DriveLocation): string {
  return `M${x - 4},${y}h8M${x},${y - 4}v8`;
}
const modelImage = `<image href="${meshUrl}" x="${atlas.image.x}" y="${atlas.image.y}" width="${atlas.image.width}" height="${atlas.image.height}" />`;
const driveParts = verifiedParts.parts as DrivePart[];
function modelParts(selected: number, states: string[]): string {
  const transform = `translate(${atlas.image.x} ${atlas.image.y}) scale(${modelScale})`;
  const shapes = driveParts
    .map(
      (p) =>
        `<path d="${p.pathSvg}" data-mi-id="${p.id}" data-model-part="${p.visibility}" data-level="${states[p.id]}" data-active="${p.id === selected}" vector-effect="non-scaling-stroke"><title>${p.description}</title></path>`,
    )
    .join("");
  return `<g class="mi-model-parts" transform="${transform}">${shapes}</g>`;
}
const pad = (i: number) => String(i).padStart(2, "0");
const keys = Object.keys(metrics) as Metric[];
const statusText = {
  error: "Ошибка",
  warning: "Предупреждение",
  unknown: "Нет °C",
  normal: "Норма",
};
type Source = Pick<K1Snapshot, "connection" | "joints" | "temperatures">;

// Browser preview reads the same explicitly synthetic fixture as Rust, never a live fallback.
function browserDemo(): Source {
  const serial = JSON.parse(fixture.split("\n")[0]).data.serial as Omit<
    JointReading,
    "index" | "name"
  >[];
  const joints = serial.map((j, index) => ({
    ...j,
    index,
    name: zones[index].joint,
  }));
  return {
    connection: { status: "demo" },
    joints: { status: "demo", sample: { receivedAtMs: 0, value: joints } },
    temperatures: {
      status: "demo",
      sample: {
        receivedAtMs: 0,
        value: joints.map((j) => ({
          index: j.index,
          celsius: j.motorTemperatureRaw,
        })),
      },
    },
  };
}
export function bindMotors(
  root: HTMLElement,
  demo: boolean,
  snapshot: K1Snapshot | null,
): void {
  let pref = decodeSettings(null);
  try {
    const saved = JSON.parse(localStorage.getItem(prefKey) ?? "null");
    pref = decodeSettings(saved);
    // Migrate retired metrics only; never overwrite an unknown schema.
    const retired = (k: unknown) => k === "current" || k === "torque";
    if (
      saved?.version === 1 &&
      (retired(saved.mode) ||
        (Array.isArray(saved.pins) && saved.pins.some(retired)))
    ) {
      localStorage.setItem(prefKey, JSON.stringify(pref));
    }
  } catch {
    /* Storage can be unavailable. */
  }
  let selected = 0;
  const source = snapshot ?? (demo ? browserDemo() : null);
  const values = zones.map((_, i) => motorValues(i, demo, source));
  const numeric = (n: number, k: Metric) => formatValue(k, values[n][k]);
  root.innerHTML = `<div class="mi-head"><div><small>K1 / ДИАГНОСТИКА</small><b>Карта приводов</b></div><span class="mi-source">${demo ? "ДЕМО" : source?.connection.status === "connected" ? "ТЕЛЕМЕТРИЯ" : "НЕТ ПОДКЛЮЧЕНИЯ"}</span></div>
  <div class="mi-alarms" aria-label="Температурные предупреждения и ошибки"></div>
  <div class="mi-scroll">
  <div class="mi-grid"><section class="mi-figure" aria-label="Карта суставов K1"><svg class="mi-map" role="group" aria-label="Официальная модель K1 с 22 приводами"></svg><div class="mi-compact"><div class="mi-mini-frame"><svg class="mi-mini" viewBox="-40 100 560 520" role="group" aria-label="Температура физических приводов"></svg><div class="mi-mini-tags"></div></div><div class="mi-compact-detail" aria-label="Выбранный привод"></div><div class="mi-rows" aria-label="Показания всех приводов"></div></div><div class="mi-caption">ВИД СПЕРЕДИ · + ОСЬ · ПУНКТИР: ПОД ОБШИВКОЙ</div></section>
  <aside class="mi-rail"><div class="mi-controls"><label class="mi-field">ПАРАМЕТР НА КАРТЕ<select data-mi-mode>${keys.map((k) => `<option value="${k}">${metrics[k].label}</option>`).join("")}</select></label>
  <details class="mi-options"><summary>Отображать всегда</summary><div>${keys.map((k) => `<label><input type="checkbox" data-mi-pin="${k}"/>${metrics[k].label}</label>`).join("")}</div></details>
  <details class="mi-options"><summary>Пороги температуры</summary><form class="mi-limits"><small>Общие для 22 моторов. Только для отображения, не заводские пределы.</small><label>Предупреждение, °C<input name="warning" type="number" min="0" max="255" step="any" required /></label><label>Ошибка, °C<input name="error" type="number" min="0" max="255" step="any" required /></label><button type="submit">Применить</button><small role="status" data-mi-note></small></form></details></div>
  <section class="mi-detail" aria-label="Выбранный привод"></section></aside></div>
  <details class="mi-origin"><summary>О модели и источниках</summary><p>Booster K1 Professional · 22 привода. Фронтальная проекция модели NUSim из официальных STL Booster Robotics. Крест обозначает ось привода, а не его габариты. Сплошной контур показывает крышку, пунктир — деталь под обшивкой. Ни один контур не обозначает целый мотор. Каталожные номера приводов по суставам не подтверждены. Координаты анатомические, не текущая поза.</p><p>Для приводов стопы нужен физический parallel feedback; углы виртуальной стопы не подставляются. Raw температура не используется для сигнализации без подтверждённых °C.</p><p>Booster Robotics · booster_assets · BSD-3-Clause; <a href="https://github.com/NUbots/NUSim/blob/37f2b3fd806308291facc4d465dce45d39e10810/mujoco/models/k1/VENDORED.md" target="_blank" rel="noopener noreferrer">источник модели NUSim</a></p><pre></pre></details></div>`;
  root.querySelector("pre")!.textContent =
    `${licenseText.trim()}\n\n${simLicenseText.trim()}`;
  root.querySelector<HTMLSelectElement>("[data-mi-mode]")!.value = pref.mode;
  root.querySelectorAll<HTMLInputElement>("[data-mi-pin]").forEach((x) => {
    x.checked = pref.pins.includes(x.dataset.miPin as Metric);
  });
  const form = root.querySelector<HTMLFormElement>(".mi-limits")!;
  const warning = form.elements.namedItem("warning") as HTMLInputElement;
  const error = form.elements.namedItem("error") as HTMLInputElement;
  warning.value = String(pref.warning);
  error.value = String(pref.error);
  const persist = () => {
    try {
      localStorage.setItem(prefKey, JSON.stringify(pref));
    } catch {
      root.querySelector("[data-mi-note]")!.textContent =
        "Сохранение недоступно для этого запуска.";
    }
  };
  function render() {
    const states = values.map((v) => severity(v.temperature, pref));
    const active = states
      .flatMap((s, i) => (s === "error" || s === "warning" ? [i] : []))
      .sort((a, b) =>
        states[a] === states[b] ? a - b : states[a] === "error" ? -1 : 1,
      );
    const alarms = root.querySelector<HTMLElement>(".mi-alarms")!;
    // Keep all alarms in a sticky, separately scrollable strip, including hidden/off-screen joints.
    alarms.innerHTML = active.length
      ? `<b>ТЕМПЕРАТУРА · ${active.length}</b>` +
        active
          .map(
            (i) =>
              `<button type="button" data-alert="${i}" data-mi-id="${i}" data-level="${states[i]}" aria-label="${statusText[states[i]]}: ${labels[i]}, ${numeric(i, "temperature")}">${states[i] === "error" ? "‼" : "▲"} #${pad(i)} · ${numeric(i, "temperature")}</button>`,
          )
          .join("")
      : `<span>${states.every((s) => s === "unknown") ? "Нет показаний температуры" : states.includes("unknown") ? "На доступных датчиках перегрева нет · часть без данных" : "Нет температурных предупреждений"}</span>`;
    const lineKeys = states.map((s, i) =>
      measured(metricsFor(pref.mode, pref.pins, s), values[i]),
    );
    const rowH = Math.max(
      43,
      23 + 14 * Math.max(...lineKeys.map((k) => k.length)),
    );
    const height = Math.max(520, rowH * 11 + 10);
    const dy = height / 2 - 360;
    const map = root.querySelector<SVGSVGElement>(".mi-map")!;
    map.setAttribute("viewBox", `-153 0 786 ${height}`);
    const connectors: string[] = [],
      callouts: string[] = [];
    columns.forEach((column, side) =>
      column.forEach((i, row) => {
        const z = zones[i],
          state = states[i],
          fields = lineKeys[i];
        const y = (height - rowH * 11) / 2 + rowH * row + 2;
        const x = side ? 466 : -150,
          end = side ? x : x + 163;
        const ly = y + 16,
          mid = side ? 445 : 35;
        connectors.push(
          `<path class="mi-wire" data-active="${i === selected}" d="M${z.x},${z.y + dy} L${mid},${ly} H${end}" />`,
        );
        // A missing measurement never gets a card. The unboxed ID is still a
        // keyboard/pointer target for inspecting this physical drive.
        const annotation =
          fields.length === 0
            ? `<text x="${side ? 5 : 158}" text-anchor="${side ? "start" : "end"}" y="18" class="mi-empty-id">#${pad(i)}</text>`
            : `<rect width="163" height="${fields.length === 1 ? 40 : 19 + fields.length * 14}" rx="5"/><text x="6" y="13" class="mi-call-title">${pad(i)} · ${labels[i]}</text>${fields.map((k, j) => `<text x="6" y="${fields.length === 1 ? 33 : 27 + j * 14}" data-parameter="${k}" class="mi-reading${k === "temperature" ? " mi-heat" : ""}">${k === "temperature" && state === "error" ? "‼ " : k === "temperature" && state === "warning" ? "▲ " : ""}${metrics[k].short}  ${numeric(i, k)}</text>`).join("")}`;
        callouts.push(
          `<g role="button" tabindex="0" class="mi-call" data-count="${fields.length}" data-mi-id="${i}" aria-label="Привод ${i}: ${labels[i]}" aria-pressed="${i === selected}" data-level="${state}" transform="translate(${x} ${y})">${annotation}</g>`,
        );
      }),
    );
    map.innerHTML = `<g transform="translate(0 ${dy})">${modelImage}${modelParts(selected, states)}<g class="mi-zones">${zones.map((z, i) => `<path d="${motorAxis(z)}" data-geometry="axis" data-mi-id="${i}" data-level="${states[i]}" data-active="${i === selected}"><title>${pad(i)} · ${labels[i]} · ось привода</title></path>`).join("")}</g></g>${connectors.join("")}${callouts.join("")}`;
    const mini = root.querySelector<SVGSVGElement>(".mi-mini")!;
    const tags: string[] = [],
      leaders: string[] = [];
    columns.forEach((column, side) =>
      column.forEach((i, row) => {
        if (values[i].temperature === undefined) return;
        const temperature = numeric(i, "temperature");
        const z = zones[i],
          x = side ? 430 : 50,
          y = 134 + row * 44;
        leaders.push(
          `<path class="mi-wire" data-active="${i === selected}" d="M${z.x},${z.y} L${side ? 414 : 66},${y + 10} H${x}"/>`,
        );
        tags.push(
          `<button type="button" class="mi-minitag" data-mi-id="${i}" data-level="${states[i]}" aria-pressed="${i === selected}" aria-label="Привод ${i}: ${labels[i]}, ${temperature}, ${statusText[states[i]]}" style="left:${((x + 40) * 100) / 560}%;top:${((y + 10 - 100) * 100) / 520}%">${temperature}</button>`,
        );
      }),
    );
    mini.innerHTML = `${modelImage}${modelParts(selected, states)}<g class="mi-mini-zones">${zones.map((z, i) => `<path d="${motorAxis(z)}" data-geometry="axis" data-mi-id="${i}" data-level="${states[i]}" data-active="${i === selected}"><title>${pad(i)} · ${labels[i]} · ось привода</title></path>`).join("")}</g>${leaders.join("")}`;
    root.querySelector(".mi-mini-tags")!.innerHTML = tags.join("");
    root.querySelector(".mi-rows")!.innerHTML = lineKeys
      .map((fields, i) =>
        !fields.length
          ? ""
          : `<button type="button" class="mi-rowbtn" data-count="${fields.length}" data-mi-id="${i}" data-level="${states[i]}" aria-pressed="${i === selected}"><strong>#${pad(i)} · ${labels[i]}</strong><span>${fields.map((k) => `<span data-parameter="${k}" class="${k === "temperature" ? "mi-heat" : ""}">${k === "temperature" && states[i] === "error" ? "‼ " : k === "temperature" && states[i] === "warning" ? "▲ " : ""}${metrics[k].short} ${numeric(i, k)}</span>`).join("")}</span></button>`,
      )
      .join("");
    const available = measured(keys, values[selected]);
    const readings = available.length
      ? `<dl data-count="${available.length}">${available.map((k) => `<div><dt>${metrics[k].label}</dt><dd data-level="${k === "temperature" ? states[selected] : ""}">${numeric(selected, k)}</dd></div>`).join("")}</dl>`
      : "";
    const detail = `<small>ВЫБРАННЫЙ ПРИВОД</small><h3>#${pad(selected)} · ${labels[selected]}</h3><code>${zones[selected].joint}</code>${readings}${isCrank(selected) ? "<small>Два физических привода в голени. В текущем источнике доступны только виртуальные углы стопы, не измерения приводов.</small>" : ""}`;
    for (const box of root.querySelectorAll(".mi-detail,.mi-compact-detail"))
      box.innerHTML = detail;
  }
  root.addEventListener("change", (e) => {
    const target = e.target;
    if (target instanceof HTMLSelectElement && isMetric(target.value))
      pref.mode = target.value;
    else if (
      target instanceof HTMLInputElement &&
      isMetric(target.dataset.miPin)
    ) {
      const k = target.dataset.miPin;
      pref.pins = target.checked
        ? [...new Set([...pref.pins, k])]
        : pref.pins.filter((p) => p !== k);
    } else return;
    persist();
    render();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!validLimits(warning.valueAsNumber, error.valueAsNumber)) {
      root.querySelector("[data-mi-note]")!.textContent =
        "Нужно: 0 ≤ предупреждение < ошибка ≤ 255 °C.";
      return;
    }
    pref.warning = warning.valueAsNumber;
    pref.error = error.valueAsNumber;
    root.querySelector("[data-mi-note]")!.textContent =
      "Пороги применены ко всем приводам.";
    persist();
    render();
  });
  function select(target: EventTarget | null, keyboard: boolean) {
    if (!(target instanceof Element)) return;
    const choice = target.closest<HTMLElement | SVGElement>("[data-mi-id]");
    if (!choice) return;
    selected = Number(choice.dataset.miId);
    render();
    if (keyboard) {
      const klass = [".mi-call", ".mi-minitag", ".mi-rowbtn"].find((c) =>
        choice.matches(c),
      );
      const selectors = [klass, ".mi-rowbtn", ".mi-minitag", ".mi-call"].filter(
        Boolean,
      );
      for (const c of selectors) {
        const el = root.querySelector<HTMLElement | SVGElement>(
          `${c}[data-mi-id="${selected}"]`,
        );
        if (el?.getClientRects().length) {
          el.focus();
          break;
        }
      }
    }
  }
  root.addEventListener("click", (e) => select(e.target, e.detail === 0));
  root.addEventListener("keydown", (e) => {
    if (
      e.target instanceof Element &&
      e.target.closest(".mi-call") &&
      (e.key === "Enter" || e.key === " ")
    ) {
      e.preventDefault();
      select(e.target, true);
    }
  });
  render();
}
