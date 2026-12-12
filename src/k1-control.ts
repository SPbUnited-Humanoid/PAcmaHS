import "./k1-control.css";
import {
  availableK1Profiles,
  readK1Agents,
  setK1Mode,
  runK1Action,
  type K1Snapshot,
  type K1AgentInventory,
} from "./k1-client";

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
      <div class="k1-agent-select" data-k1-agent-reader hidden>
        <select data-k1-agent-profile aria-label="Робот для чтения агентов"><option value="">Выбери K1</option></select>
        <button type="button" data-k1-agent-refresh disabled>Прочитать</button>
      </div>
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
      <div data-k1-confirm hidden>
        <p data-k1-confirm-label></p>
        <div class="k1-control-buttons">
          <button type="button" data-k1-confirm-send>Подтвердить</button>
          <button type="button" data-k1-confirm-cancel>Отмена</button>
        </div>
      </div>
    <p class="k1-control-result" role="status" data-k1-control-result></p>
  </div>`;
}

export function bindK1Control(
  root: HTMLElement,
  demo: boolean,
): (snapshot?: K1Snapshot | null) => void {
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
  const reader = root.querySelector<HTMLElement>("[data-k1-agent-reader]")!;
  const profile = root.querySelector<HTMLSelectElement>(
    "[data-k1-agent-profile]",
  )!;
  const refresh = root.querySelector<HTMLButtonElement>(
    "[data-k1-agent-refresh]",
  )!;
  const confirmation = root.querySelector<HTMLElement>("[data-k1-confirm]")!;
  const confirmLabel = root.querySelector<HTMLElement>(
    "[data-k1-confirm-label]",
  )!;
  const confirmSend = root.querySelector<HTMLButtonElement>(
    "[data-k1-confirm-send]",
  )!;
  let selected: K1Snapshot["profile"];
  let requestedMode: Mode | undefined;
  let requestedAction: "stand" | "lie" | undefined;
  let canRunActions = false;
  let pending = false;
  let epoch = 0;
  let request = 0;
  function cancel() {
    requestedMode = undefined;
    requestedAction = undefined;
    confirmation.hidden = true;
  }
  root
    .querySelector("[data-k1-confirm-cancel]")
    ?.addEventListener("click", cancel);
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel();
  });
  confirmSend.addEventListener("click", async () => {
    const target = selected;
    const next = requestedMode;
    const action = requestedAction;
    if (
      !target ||
      (!next && !action) ||
      (action && !canRunActions) ||
      pending ||
      !root.isConnected
    )
      return;
    const run = epoch;
    cancel();
    pending = true;
    show();
    const label = action ? (action === "stand" ? "Встать" : "Лечь") : next!;
    result.textContent = `Отправляю: ${label}…`;
    try {
      if (action) await runK1Action(target.id, action);
      else await setK1Mode(target.id, next!);
      if (root.isConnected && run === epoch)
        result.textContent = action
          ? `K1 принял действие «${label}».`
          : `K1 принял команду ${next}. Фактический режим не считывается.`;
    } catch (error) {
      if (root.isConnected && run === epoch)
        result.textContent =
          typeof error === "string"
            ? error
            : "Ответ K1 не получен. Проверь фактический режим перед повтором.";
    } finally {
      pending = false;
      show();
    }
  });
  let inventory: K1AgentInventory | undefined;
  let mode: Mode = "DAMP";
  let activeAgent = "default";
  let lastSource: string | undefined;
  if (demo) {
    agent.replaceChildren(
      ...demoAgents.map(([id, label]) => new Option(label, id)),
    );
  }
  function show() {
    current.textContent = demo ? `Режим: ${mode}` : "Режим: нет данных";
    agentCurrent.textContent = demo
      ? "Текущий: " + demoAgents.find(([id]) => id === activeAgent)![1]
      : inventory
        ? "Текущий при чтении: " +
          (inventory.agents.find(
            (entry) => entry.id === inventory?.activeAgentId,
          )?.name ?? "не определён")
        : "Текущий: нет данных";
    apply.disabled = !demo || agent.value === activeAgent;
    for (const button of modeButtons) {
      button.disabled = !demo && (!selected || pending);
      button.setAttribute(
        "aria-pressed",
        String(demo && button.dataset.k1Mode === mode),
      );
    }
    for (const button of actionButtons) {
      const action = actions.find(([id]) => id === button.dataset.k1Action);
      button.disabled = demo
        ? !action?.[2].some((allowed) => allowed === mode)
        : !canRunActions ||
          pending ||
          (action?.[0] !== "stand" && action?.[0] !== "lie");
    }
  }
  function update(snapshot?: K1Snapshot | null) {
    const connected = snapshot?.connection.status === "connected";
    const next =
      connected && snapshot.canSetRobotMode ? snapshot.profile : undefined;
    const state = demo
      ? "demo"
      : next
        ? "live"
        : connected
          ? "read-only"
          : "offline";
    const nextActions = !!next && snapshot?.canRunRobotActions === true;
    if (
      lastSource === state &&
      selected?.id === next?.id &&
      canRunActions === nextActions
    )
      return;
    canRunActions = nextActions;
    if (lastSource) result.textContent = "";
    lastSource = state;
    selected = next;
    ++epoch;
    cancel();
    root.dataset.source = state;
    source.textContent = demo
      ? "Демо · команды локальные"
      : next
        ? next.label
        : connected
          ? "K1 · только чтение"
          : "Нет подключения";
    help.textContent = demo
      ? "Режимы и действия меняются только здесь. Робот не получает команды."
      : next
        ? nextActions
          ? "Доступны режимы, «Встать» и «Лечь». Поворот головы включается в отдельной панели."
          : "Для действий подключись через подготовку мостов по SSH."
        : connected
          ? "Команды доступны только при подключении через штатный профиль K1."
          : "Подключись к K1 для смены режима.";
    show();
  }

  agent.disabled = !demo;
  if (!demo) {
    void availableK1Profiles()
      .then((value) => {
        if (!value?.profiles.length) return;
        profile.append(
          ...value.profiles.map(({ id, label }) => new Option(label, id)),
        );
        if (value.profiles.length === 1) profile.selectedIndex = 1;
        refresh.disabled = !profile.value;
        reader.hidden = false;
      })
      .catch(() => undefined);
    const clear = () => {
      inventory = undefined;
      agent.disabled = true;
      agent.replaceChildren(new Option("Не определён", ""));
      show();
    };
    profile.addEventListener("change", () => {
      ++request;
      clear();
      result.textContent = "";
      refresh.disabled = !profile.value;
    });
    refresh.addEventListener("click", async () => {
      const id = profile.value;
      if (!id || refresh.disabled) return;
      const run = ++request;
      refresh.disabled = true;
      clear();
      result.textContent = "Читаю список агентов…";
      try {
        const next = await readK1Agents(id);
        if (run !== request || !root.isConnected) return;
        inventory = next;
        agent.replaceChildren(
          new Option("Установленные агенты", ""),
          ...next.agents.map(({ id, name }) => new Option(name, id)),
        );
        if (
          next.activeAgentId &&
          next.agents.some(({ id }) => id === next.activeAgentId)
        ) {
          agent.value = next.activeAgentId;
        }
        agent.disabled = next.agents.length === 0;
        result.textContent = next.agents.length
          ? `Прочитано: ${next.agents.length}. Выбор на роботе не меняется.`
          : "Список агентов пуст.";
        show();
      } catch {
        if (run === request && root.isConnected)
          result.textContent = "Не удалось прочитать список агентов.";
      } finally {
        if (run === request) refresh.disabled = !profile.value;
      }
    });
  }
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
      if (!next) return;
      if (!demo) {
        if (!selected || pending) return;
        requestedAction = undefined;
        requestedMode = next[0];
        confirmLabel.textContent = `${selected.label}: ${next[1]} (${next[0]})? Робот может начать движение или потерять опору.`;
        confirmation.hidden = false;
        confirmSend.scrollIntoView({ block: "nearest" });
        return;
      }
      mode = next[0];
      result.textContent = `Демо: ${next[1]} (${mode}).`;
      show();
    });
  for (const button of actionButtons)
    button.addEventListener("click", () => {
      const action = actions.find(([id]) => id === button.dataset.k1Action);
      if (!demo) {
        if (
          !selected ||
          !canRunActions ||
          pending ||
          (action?.[0] !== "stand" && action?.[0] !== "lie")
        )
          return;
        requestedMode = undefined;
        requestedAction = action[0];
        confirmLabel.textContent = `${selected.label}: ${action[1]}? Убедись, что рядом нет людей.`;
        confirmation.hidden = false;
        confirmSend.scrollIntoView({ block: "nearest" });
        return;
      }
      if (!action?.[2].some((allowed) => allowed === mode)) return;
      if (action[0] === "stand") mode = "PREP";
      if (action[0] === "lie") mode = "DAMP";
      result.textContent = `Демо: ${action[1]}.`;
      show();
    });
  update();
  return update;
}
