import "./behavior-map.css";
// Archived RoboCup Demo maps: game.xml plus its eight included subtrees,
// from robocup-behavior-maps (base 3e15f4b). The dashboard telemetry reader
// does not carry BehaviorTreeSnapshot; the only active highlight is a fixture.
import fullMap from "./behavior-map/full.svg?raw";
import waitingMap from "./behavior-map/sidebar-offline.svg?raw";
import demoMap from "./behavior-map/sidebar-demo.svg?raw";

// Only bundled SVG assets enter the HTML; never inline user or robot input.
const artwork = (svg: string, label: string) =>
  svg.replace(
    "<svg ",
    `<svg class="behavior-map-art" role="img" aria-label="${label}" `,
  );

export const behaviorMapPage = `
  <section id="behavior-map" hidden aria-label="Карта поведения">
    <header class="behavior-map-toolbar">
      <p><code>game.xml</code> · RoboCup Demo · 9 деревьев · 164 узла <strong>Без телеметрии</strong></p>
      <div class="behavior-map-zoom" role="group" aria-label="Масштаб карты">
        <button type="button" data-map-zoom="out" aria-label="Уменьшить карту">−</button>
        <output aria-live="polite"></output>
        <button type="button" data-map-zoom="in" aria-label="Увеличить карту">+</button>
        <button type="button" data-map-zoom="fit" aria-pressed="true">По ширине</button>
      </div>
    </header>
    <div class="behavior-map-scroll" tabindex="0" role="region" aria-label="Полная карта XML">
      </div>
  </section>`;

export function bindBehaviorMap(page: HTMLElement): void {
  const viewport = page.querySelector<HTMLElement>(".behavior-map-scroll")!;
  if (viewport.firstElementChild) return;
  viewport.innerHTML = `${artwork(fullMap, "Полная карта RoboCup Demo: MainTree и восемь поддеревьев. Вложенные блоки показывают действия, условия и переменные.")}`;
  const image = viewport.querySelector<SVGSVGElement>(".behavior-map-art")!;
  // The XML summary now lives in the toolbar. Trim only its original
  // title strip at every scale, preserving all node coordinates.
  image.setAttribute("viewBox", "0 92 1830 3923");
  image.setAttribute("height", "3923");
  const output = page.querySelector("output")!;
  const fit = page.querySelector<HTMLButtonElement>('[data-map-zoom="fit"]')!;
  const plus = page.querySelector<HTMLButtonElement>('[data-map-zoom="in"]')!;
  const minus = page.querySelector<HTMLButtonElement>('[data-map-zoom="out"]')!;
  let scale: number | null = null;
  const fitted = () => Math.min(1, viewport.clientWidth / 1830);
  const zoom = (next: number | null) => {
    scale = next;
    image.style.inlineSize = next === null ? "" : `${1830 * next}px`;
    fit.setAttribute("aria-pressed", String(next === null));
    output.value = next === null ? "Авто" : `${Math.round(next * 100)} %`;
    plus.disabled = next === 2;
    minus.disabled = next === 0.1;
  };
  const step = (factor: number) =>
    zoom(Math.min(2, Math.max(0.1, (scale ?? fitted()) * factor)));
  plus.addEventListener("click", () => step(1.25));
  minus.addEventListener("click", () => step(0.8));
  fit.addEventListener("click", () => zoom(null));
  zoom(null);
}

export function behaviorMapPanel(demo: boolean): string {
  return `<div class="behavior-map-mini-scroll" tabindex="0" role="region" aria-label="Игровые развилки">
    <p class="behavior-map-source">${demo ? "Демо · пример игрового состояния" : "Нет данных о решениях · показана схема"}</p>
    ${artwork(demo ? demoMap : waitingMap, demo ? "Игровые развилки: пример PLAY, striker, chase" : "Игровые развилки без подсветки: нет снимка поведения")}
  </div>`;
}
