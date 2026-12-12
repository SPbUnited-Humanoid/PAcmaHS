import "./k1-control.css";

const modes = [
  ["DAMP", "Расслаблен"],
  ["PREP", "Стоит"],
  ["WALK", "Ходьба"],
  ["SOCCER", "Футбол"],
  ["CUSTOM", "Свой режим"],
] as const;
const demoAgents = [
  ["default", "Booster Agent"],
  ["soccer", "Soccer Master"],
  ["chat", "Hi Chat"],
  ["teach", "Teach"],
  ["dance", "Dance Master"],
  ["lion", "Lion Dance"],
] as const;
const actions = [
  ["stand", "Встать", ["DAMP", "PREP"]],
  ["lie", "Лечь", ["PREP", "WALK"]],
  ["wave", "Помахать", ["PREP", "WALK"]],
  ["dance", "Танец", ["WALK"]],
] as const;
type Mode = (typeof modes)[number][0];

export function k1ControlMarkup(): string {
  return `<div class="k1-control" data-k1-control>
    <div class="k1-control-summary">
      <strong data-k1-control-source>Нет подключения</strong>
      <span data-k1-control-current>Режим: нет данных</span>
      <p data-k1-control-help></p>
    </div>
    <section class="k1-control-group k1-control-agent" aria-labelledby="k1-agent-title">
      <h3 id="k1-agent-title">Агент</h3>
      <p class="k1-control-note" data-k1-agent-current></p>
      <div class="k1-agent-select">
        <select data-k1-agent aria-label="Агент робота"><option value="">Не определён</option></select>
        <button type="button" data-k1-apply>Выбрать</button>
      </div>
    </section>
    <section class="k1-control-group k1-control-modes" aria-labelledby="k1-mode-title">
      <h3 id="k1-mode-title">Режим</h3>
      <div class="k1-mode-grid">
        ${modes.map(([id, label]) => `<button type="button" data-k1-mode="${id}" aria-pressed="false"><strong>${label}</strong><small>${id}</small></button>`).join("")}
      </div>
    </section>
    <section class="k1-control-group k1-control-actions" aria-labelledby="k1-actions-title">
      <h3 id="k1-actions-title">Действия</h3>
      <div class="k1-control-buttons">
        ${actions.map(([id, label]) => `<button type="button" data-k1-action="${id}">${label}</button>`).join("")}
      </div>
    </section>
    <section class="k1-control-group k1-control-manual" aria-labelledby="k1-continuous-title">
      <h3 id="k1-continuous-title">Ручное управление</h3>
      <div class="k1-control-buttons">
        <button type="button" data-k1-open="motion">Джойстик ходьбы</button>
        <button type="button" data-k1-open="head">Поворот головы</button>
      </div>
    </section>
    <p class="k1-control-result" role="status" data-k1-control-result></p>
  </div>`;
}

export function bindK1Control(
  root: HTMLElement,
  demo: boolean,
  openPanel: (panel: "motion" | "head") => void,
): (connected: boolean) => void {
  const agent = root.querySelector<HTMLSelectElement>("[data-k1-agent]")!;
  const apply = root.querySelector<HTMLButtonElement>("[data-k1-apply]")!;
  const source = root.querySelector<HTMLElement>("[data-k1-control-source]")!;
  const current = root.querySelector<HTMLElement>("[data-k1-control-current]")!;
  const help = root.querySelector<HTMLElement>("[data-k1-control-help]")!;
  const result = root.querySelector<HTMLElement>("[data-k1-control-result]")!;
  const modeButtons =
    root.querySelectorAll<HTMLButtonElement>("[data-k1-mode]");
  const actionButtons =
    root.querySelectorAll<HTMLButtonElement>("[data-k1-action]");
  const agentCurrent = root.querySelector<HTMLElement>(
    "[data-k1-agent-current]",
  )!;
  let mode: Mode = "DAMP";
  let activeAgent = "default";
  let lastConnected: boolean | undefined;
  if (demo) {
    agent.replaceChildren(
      ...demoAgents.map(([id, label]) => new Option(label, id)),
    );
  }
  function show() {
    current.textContent = demo ? `Режим: ${mode}` : "Режим: нет данных";
    agentCurrent.textContent = demo
      ? "Текущий: " + demoAgents.find(([id]) => id === activeAgent)![1]
      : "Текущий: нет данных";
    apply.disabled = !demo || agent.value === activeAgent;
    for (const button of modeButtons) {
      button.disabled = !demo;
      button.setAttribute(
        "aria-pressed",
        String(demo && button.dataset.k1Mode === mode),
      );
    }
    for (const button of actionButtons) {
      const action = actions.find(([id]) => id === button.dataset.k1Action);
      button.disabled =
        !demo || !action?.[2].some((allowed) => allowed === mode);
    }
  }
  function update(connected: boolean) {
    if (connected === lastConnected) return;
    lastConnected = connected;
    root.dataset.source = demo ? "demo" : connected ? "read-only" : "offline";
    source.textContent = demo
      ? "Демо · команды локальные"
      : connected
        ? "K1 · только чтение"
        : "Нет подключения";
    help.textContent = demo
      ? "Режимы и действия меняются только здесь. Робот не получает команды."
      : connected
        ? "Канал управления не подтверждён. Агент и режим робота пока не читаются."
        : "Подключи K1 для телеметрии или включи демо, чтобы проверить панель.";
    if (!demo) result.textContent = "";
    show();
  }

  agent.disabled = !demo;
  agent.addEventListener("change", show);
  apply.addEventListener("click", () => {
    const selection = demoAgents.find(([id]) => id === agent.value);
    if (!demo || !selection) return;
    activeAgent = selection[0];
    result.textContent = `Демо: выбран ${selection[1]}.`;
    show();
  });
  for (const button of modeButtons)
    button.addEventListener("click", () => {
      const next = modes.find(([id]) => id === button.dataset.k1Mode);
      if (!demo || !next) return;
      mode = next[0];
      result.textContent = `Демо: ${next[1]} (${mode}).`;
      show();
    });
  for (const button of actionButtons)
    button.addEventListener("click", () => {
      const action = actions.find(([id]) => id === button.dataset.k1Action);
      if (!demo || !action?.[2].some((allowed) => allowed === mode)) return;
      if (action[0] === "stand") mode = "PREP";
      if (action[0] === "lie") mode = "DAMP";
      result.textContent = `Демо: ${action[1]}.`;
      show();
    });
  for (const button of root.querySelectorAll<HTMLButtonElement>(
    "[data-k1-open]",
  ))
    button.addEventListener("click", () => {
      const panel = button.dataset.k1Open;
      if (panel === "motion" || panel === "head") openPanel(panel);
    });
  update(false);
  return update;
}
