import "./k1-control.css";
import {
  availableK1Profiles,
  readK1Agents,
  type K1Snapshot,
  type K1AgentInventory,
} from "./k1-client";
import type { LiveK1Control } from "./k1-live-control";
import {
  bindSimBodyMode,
  isSimBodyMode,
  type SimBodyScope,
} from "./sim-body-mode";
import { simulatorPlayerLabel } from "./sim-match";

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
      <span data-k1-control-target hidden></span>
      <p id="k1-control-help" data-k1-control-help></p>
      <button type="button" data-k1-control-link hidden>Подключить управление</button>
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
        ${modes.map(([id, label]) => `<button type="button" data-k1-mode="${id}" aria-pressed="false" aria-describedby="k1-control-help"><strong>${label}</strong><small>${id}</small></button>`).join("")}
      </div>
    </section>
    <section class="k1-control-group k1-control-actions" aria-labelledby="k1-actions-title">
      <h3 id="k1-actions-title">Действия</h3>
      <div class="k1-control-buttons">
        ${actions.map(([id, label]) => `<button type="button" data-k1-action="${id}" aria-describedby="k1-control-help">${label}</button>`).join("")}
      </div>
    </section>
    <p class="k1-control-result" role="status" data-k1-control-result></p>
  </div>`;
}

export function bindK1Control(
  root: HTMLElement,
  demo: boolean,
  ownedSimulatorSession: () => string | null,
  physical: LiveK1Control,
): (snapshot?: K1Snapshot | null) => void {
  const agent = root.querySelector<HTMLSelectElement>("[data-k1-agent]")!;
  const apply = root.querySelector<HTMLButtonElement>("[data-k1-apply]")!;
  const source = root.querySelector<HTMLElement>("[data-k1-control-source]")!;
  const current = root.querySelector<HTMLElement>("[data-k1-control-current]")!;
  const target = root.querySelector<HTMLElement>("[data-k1-control-target]")!;
  const help = root.querySelector<HTMLElement>("[data-k1-control-help]")!;
  const result = root.querySelector<HTMLElement>("[data-k1-control-result]")!;
  const link = root.querySelector<HTMLButtonElement>("[data-k1-control-link]")!;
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
  let request = 0;
  let connectedRobotId: string | undefined;
  let lastConnection: string | undefined;
  const report = (message: string, blocked = false) => {
    if (result.textContent !== message) result.textContent = message;
    result.toggleAttribute("data-blocked", blocked);
  };
  const reportPhysicalBlock = (action?: string) =>
    report(
      action === "lie"
        ? "Команда «Лечь» отключена. Ничего не отправлено."
        : root.dataset.source === "simulator"
          ? "В симуляторе доступны только виртуальные режимы DAMP, PREP и WALK."
          : root.dataset.source === "read-only"
            ? "K1 доступен только на чтение. Команда не отправлена."
            : "Нет связи с выбранным K1. Команда не отправлена.",
      true,
    );
  let simulatorSnapshot: K1Snapshot | null | undefined;
  function simulatorBinding(): SimBodyScope | null {
    if (
      demo ||
      !root.isConnected ||
      simulatorSnapshot?.connection.source !== "simulator" ||
      simulatorSnapshot.connection.status !== "connected" ||
      simulatorSnapshot.profile != null
    )
      return null;
    const player = simulatorSnapshot.simulatorPlayer;
    const sessionId = ownedSimulatorSession();
    if (
      !sessionId ||
      !player ||
      !/^(blue|red)-[1-3]$/.test(player.id) ||
      !Number.isSafeInteger(player.epoch) ||
      player.epoch < 0
    )
      return null;
    return {
      sessionId,
      player,
      readerSession: simulatorSnapshot.simulatorCameraSession,
    };
  }
  const virtual = bindSimBodyMode(simulatorBinding, show, report);
  let inventory: K1AgentInventory | undefined;
  let mode: Mode = "DAMP";
  let activeAgent = "default";
  let lastSource: string | undefined;
  let shownMessage: ReturnType<LiveK1Control["message"]>;
  const physicalProfile = () =>
    lastSource === "read-only" &&
    simulatorSnapshot?.connection.source === "stock_sdk" &&
    simulatorSnapshot.profile?.canPrepareBridges
      ? simulatorSnapshot.profile
      : undefined;
  if (demo) {
    agent.replaceChildren(
      ...demoAgents.map(([id, label]) => new Option(label, id)),
    );
  }
  function show() {
    const simulated = lastSource === "simulator";
    const real = physicalProfile();
    const active = physical.active();
    const live = real && active?.robotId === real.id ? active : undefined;
    const confirmed = demo
      ? mode
      : simulated
        ? virtual.mode()
        : live
          ? physical.status()?.mode
          : undefined;
    root.dataset.source = live ? "physical" : (lastSource ?? "offline");
    source.textContent = demo
      ? "Демо · команды локальные"
      : simulated
        ? "Симулятор"
        : live
          ? "K1 · управление подключено"
          : lastSource === "read-only"
            ? "K1 · только чтение"
            : "Нет подключения";
    help.textContent = demo
      ? "Действия меняют только демо."
      : simulated
        ? "Режимы действуют только на виртуальный K1, который сейчас служит источником телеметрии."
        : live
          ? "Для движения удерживай джойстик с возвратом в центр или L1 на DualSense."
          : real
            ? "Управление подключается к штатному SDK K1 по SSH."
            : lastSource === "read-only"
              ? "Можно прочитать список агентов. Режимы и движение отключены."
              : "Режимы и движение отключены.";
    current.textContent = confirmed
      ? `Режим: ${confirmed}`
      : "Режим: нет данных";
    const player = simulated ? simulatorBinding()?.player : undefined;
    target.hidden = !player && !live;
    target.textContent = player
      ? `Виртуальный K1: ${simulatorPlayerLabel(player.id)}`
      : live
        ? `${real?.label} · ${live.serial} · ${live.firmware}`
        : "";
    link.hidden = !real;
    link.textContent = live
      ? "Отключить управление"
      : physical.opening()
        ? "Отменить подключение"
        : "Подключить управление";
    const message = real ? physical.message() : undefined;
    if (message && message !== shownMessage)
      report(message.text, message.blocked);
    shownMessage = message;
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
      const next = button.dataset.k1Mode;
      button.setAttribute(
        "aria-disabled",
        String(
          !demo &&
            !(simulated && isSimBodyMode(next) && virtual.enabled(next)) &&
            !(live && next && physical.allowed("mode", next)),
        ),
      );
      button.setAttribute("aria-pressed", String(next === confirmed));
    }
    for (const button of actionButtons) {
      const action = actions.find(([id]) => id === button.dataset.k1Action);
      button.setAttribute(
        "aria-disabled",
        String(
          demo
            ? !action?.[2].some((allowed) => allowed === mode)
            : !(
                live &&
                action &&
                action[0] !== "lie" &&
                physical.allowed("action", action[0])
              ),
        ),
      );
    }
  }
  function update(snapshot?: K1Snapshot | null) {
    simulatorSnapshot = snapshot;
    const connection = snapshot?.connection.status ?? "offline";
    const robotId = snapshot?.profile?.id;
    const state = demo
      ? "demo"
      : snapshot?.connection.source === "simulator"
        ? "simulator"
        : connection === "connected" && robotId
          ? "read-only"
          : "offline";
    if (
      lastSource === state &&
      connectedRobotId === robotId &&
      lastConnection === connection
    ) {
      virtual.update();
      show();
      return;
    }
    if (lastSource) report("");
    lastSource = state;
    connectedRobotId = robotId;
    lastConnection = connection;
    root.dataset.source = state;
    virtual.update();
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
      report("");
      refresh.disabled = !profile.value;
    });
    refresh.addEventListener("click", async () => {
      const id = profile.value;
      if (!id || refresh.disabled) return;
      const run = ++request;
      refresh.disabled = true;
      clear();
      report("Читаю список агентов…");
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
        report(
          next.agents.length
            ? `Прочитано: ${next.agents.length}. Выбор на роботе не меняется.`
            : "Список агентов пуст.",
        );
        show();
      } catch {
        if (run === request && root.isConnected)
          report("Не удалось прочитать список агентов.", true);
      } finally {
        if (run === request) refresh.disabled = !profile.value;
      }
    });
  }
  agent.addEventListener("change", show);
  link.addEventListener("click", () => {
    if (physicalProfile()) void physical.toggle();
  });
  apply.addEventListener("click", () => {
    const selection = demoAgents.find(([id]) => id === agent.value);
    if (!demo || !selection) return;
    activeAgent = selection[0];
    report(`Демо: выбран ${selection[1]}.`);
    show();
  });
  for (const button of modeButtons)
    button.addEventListener("click", () => {
      const next = modes.find(([id]) => id === button.dataset.k1Mode);
      if (!demo) {
        if (root.dataset.source === "simulator" && isSimBodyMode(next?.[0])) {
          void virtual.change(next[0]);
          return;
        }
        if (root.dataset.source === "physical" && next) {
          void physical.request("mode", next[0]);
          return;
        }
        return reportPhysicalBlock();
      }
      if (!next) return report("Неизвестный режим. Ввод отклонён.", true);
      mode = next[0];
      report(`Демо: ${next[1]} (${mode}).`);
      show();
    });
  for (const button of actionButtons)
    button.addEventListener("click", () => {
      const action = actions.find(([id]) => id === button.dataset.k1Action);
      if (root.dataset.source === "physical" && action && action[0] !== "lie") {
        void physical.request("action", action[0]);
        return;
      }
      if (!demo) return reportPhysicalBlock(action?.[0]);
      if (!action) return report("Неизвестное действие. Ввод отклонён.", true);
      if (!action[2].some((allowed) => allowed === mode)) {
        const label = modes.find(([id]) => id === mode)?.[1] ?? mode;
        return report(`«${action[1]}» недоступно в режиме «${label}».`, true);
      }
      if (action[0] === "stand") mode = "PREP";
      if (action[0] === "lie") mode = "DAMP";
      report(`Демо: ${action[1]}.`);
      show();
    });
  update();
  return update;
}
