import { bindK1Control } from "./k1-control";
import { initializeAppearance } from "./ui/appearance";
import { shellMarkup } from "./ui/shell";
import { createPanelFrame } from "./ui/panel-frame";
import "./workspace.css";
import "./dock-rails.css";
import { attachRails, landingSize, type SlotPlan } from "./dock-rails";
import { bindBehaviorMap } from "./behavior-map";
import { BatteryHistory, renderLiveBattery } from "./battery-history";
import {
  TemperatureHistory,
  renderLiveTemperatures,
} from "./temperature-history";
import { renderLiveCamera } from "./live-camera";
import { startAppUpdates } from "./app-update";
import { watchDualSense } from "./dualsense";
import {
  animateDockPanel,
  asDockTransform,
  dockDuration,
  dockEasing,
  reduceDockMotion,
} from "./dock-preview";
import { exportLayout } from "./layout-export";
import {
  bindJoystick,
  finishJoystickGestures,
  formatHeadFeedback,
  type JoystickPosition,
} from "./joystick";
import { bindMotors } from "./motors/panel";
import { createLayoutMenu } from "./layout-menu";
import {
  availableK1Profiles,
  connectK1Profile,
  currentK1Snapshot,
  turnK1Head,
  switchFixture,
  valueOf,
  type K1Snapshot,
} from "./k1-client";
import {
  compactLayout,
  compactRatios,
  contains,
  gap,
  isPanel,
  minimum,
  panel,
  panels,
  presets,
  remove,
  resizePosition,
  split,
  type Layout,
  type Panel,
  type Split,
} from "./layout";
import {
  createWorkspacePersistence,
  recoveryCopies,
  recoveryLabel,
  rawCopy,
  parseWorkspace,
  serialize,
  type Workspace,
} from "./layout-storage";
import { panelContent, sensorContent, type StatusTab } from "./panels";

const bindAppearance = initializeAppearance();
document.body.innerHTML = shellMarkup;
const showAppearance = bindAppearance();

const element = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
watchDualSense(element("dualsense"));
const canvas = element("dock");
const viewport = element("canvas");
const picker = element<HTMLSelectElement>("layouts");
const adder = element<HTMLSelectElement>("add");
const demoButton = element<HTMLButtonElement>("demo");
const freshWorkspace = (): Workspace => ({
  active: structuredClone(presets[0].tree),
  saved: [],
});
const workspacePersistence = createWorkspacePersistence();
let workspace = freshWorkspace();
let selection = "";
let demo = false;
let snapshot: K1Snapshot | null = null;
const liveBatteryHistory = new BatteryHistory();
const liveTemperatureHistory = new TemperatureHistory();
let liveLabel: string | null = null;
let liveEpoch = 0;
let liveTimer: number | undefined;
let sampleExpiry: number | undefined;
let sessionMessage = "";
const motorsView = new WeakMap<
  HTMLElement,
  (snapshot: K1Snapshot | null) => void
>();
let statusTab: StatusTab = "Joints";
let compactSource: Layout | null = null;
let compactTree: Layout | null = null;
const shouldCompact = () =>
  workspace.active !== null &&
  viewport.clientWidth > 0 &&
  minimum(workspace.active)[0] > viewport.clientWidth - 8;

const notice = (message: string) => {
  element("notice").textContent = message;
};
let storageBlocked = false;
let storageConflict = false;
const showStorageConflict = () => {
  storageConflict = true;
  syncRecovery();
  notice(
    "Другое окно изменило раскладки. Эти правки не записаны. Их можно экспортировать перед загрузкой сохранённого.",
  );
};
function syncRecovery(): void {
  element("repair-storage").hidden = !storageBlocked || storageConflict;
  element("reload-workspace").hidden = !storageConflict;
  const copies = element<HTMLSelectElement>("raw-copies");
  const ids = storageBlocked ? ["current"] : [];
  try {
    ids.push(...recoveryCopies());
  } catch {
    /* Browser storage itself may be disabled. */
  }
  copies.replaceChildren(...ids.map((id) => new Option(recoveryLabel(id), id)));
  copies.hidden = element("export-raw").hidden = !ids.length;
  element("backup").toggleAttribute("data-has-recovery", ids.length > 0);
}
try {
  workspace = workspacePersistence.load() ?? workspace;
  restoreSelection();
} catch {
  storageBlocked = true;
  notice(
    "Исходные раскладки сохранены без изменений. Автосохранение отключено.",
  );
}
syncRecovery();
element("repair-storage").addEventListener("click", async () => {
  if (
    !storageBlocked ||
    !(await confirmChange(
      "Сохранить текущую сетку вместо нечитаемых данных? Исходный файл останется в резервных копиях.",
    ))
  )
    return;
  try {
    if (!workspacePersistence.save(workspace, true)) {
      showStorageConflict();
      return;
    }
    storageBlocked = false;
    syncRecovery();
    notice(
      "Сохранение восстановлено. Исходный файл доступен в резервных копиях.",
    );
  } catch {
    notice(
      "Исходник не заменён. Скачай его из резервных копий и проверь свободное место.",
    );
  }
});
element("export-raw").addEventListener("click", () => {
  try {
    const raw = rawCopy(element<HTMLSelectElement>("raw-copies").value);
    if (raw === null) throw new Error();
    void writeExport(raw, true);
  } catch {
    notice("Не удалось прочитать исходный файл.");
  }
});

element("reload-workspace").addEventListener("click", async () => {
  if (
    !storageConflict ||
    !(await confirmChange(
      "Открыть последнюю сохранённую раскладку? Несохранённые изменения этого окна будут потеряны.",
    ))
  )
    return;
  try {
    workspace = workspacePersistence.load() ?? freshWorkspace();
    storageConflict = storageBlocked = false;
    restoreSelection();
    syncRecovery();
    draw();
    notice("Открыта последняя сохранённая раскладка.");
  } catch {
    notice(
      "Сохранённое не читается. Рабочая раскладка этого окна сохранена в памяти.",
    );
  }
});

function persist(message?: string): void {
  if (storageConflict) {
    showStorageConflict();
    return;
  }
  if (storageBlocked) {
    notice(
      "Изменения только в этом окне: исходные данные защищены. Выбери «Восстановить сохранение…».",
    );
    return;
  }
  try {
    if (!workspacePersistence.save(workspace)) {
      showStorageConflict();
      return;
    }
    if (message) notice(message);
  } catch {
    notice("Не удалось сохранить раскладку. Экспортируй резервную копию.");
  }
}

let confirmationPending = false;
function confirmChange(message: string): Promise<boolean> {
  const confirmDialog = element<HTMLDialogElement>("confirm-dialog");
  if (confirmationPending || confirmDialog.open) return Promise.resolve(false);
  confirmationPending = true;
  element("confirm-label").textContent = message;
  confirmDialog.returnValue = "cancel";
  return new Promise((resolve) => {
    confirmDialog.addEventListener(
      "close",
      () => {
        confirmationPending = false;
        resolve(confirmDialog.returnValue === "accept");
      },
      { once: true },
    );
    confirmDialog.showModal();
  });
}

function restoreSelection(): void {
  const pos = workspace.saved.findIndex(
    (entry) => entry.name === workspace.selectedName,
  );
  selection = pos < 0 ? "" : "s:" + pos;
}
const nativeLayouts = createLayoutMenu((action) => {
  if (action === "link-error") {
    notice("Не удалось открыть ссылку GitHub.");
    return;
  }
  if (confirmationPending || document.querySelector("dialog[open]")) {
    syncControls(true);
    return;
  }
  if (action === "appearance") {
    showAppearance();
  } else if (action === "connection") {
    switchPage("connection");
  } else if (action === "demo") {
    switchPage("dashboard");
    void setDemo(!demo).finally(() => syncControls(true));
  } else if (action.startsWith("add:")) {
    const id = action.slice(4);
    if (!isPanel(id)) return;
    switchPage("dashboard");
    addPanel(id);
  } else if (action === "import") {
    switchPage("dashboard");
    element<HTMLDialogElement>("import-dialog").showModal();
  } else if (
    action === "export" ||
    action === "save" ||
    action === "update" ||
    action === "delete"
  ) {
    if (action !== "export") switchPage("dashboard");
    element(action).click();
  } else if (action === "select:current") {
    switchPage("dashboard");
    selectLayout("");
    syncControls(true);
  } else if (/^select:p:\d+$/.test(action)) {
    switchPage("dashboard");
    selectLayout(action.slice(7));
    syncControls(true);
  } else if (action.startsWith("select:s:")) {
    const index = workspace.saved.findIndex(
      (entry) => entry.name === action.slice(9),
    );
    if (index >= 0) {
      switchPage("dashboard");
      selectLayout("s:" + index);
      syncControls(true);
    }
  }
});

function syncControls(forceMenu = false): void {
  picker.replaceChildren(
    new Option("Текущая", ""),
    ...presets.map((p, i) => new Option(p.label, "p:" + i)),
    ...workspace.saved.map((p, i) => new Option(p.name, "s:" + i)),
  );
  picker.value = selection;
  nativeLayouts.sync(
    {
      entries: [
        {
          choice: "select:current",
          label: "Текущая",
          selected: selection === "",
        },
        ...presets.map((preset, i) => ({
          choice: "select:p:" + i,
          label: preset.label,
          selected: selection === "p:" + i,
        })),
        ...workspace.saved.map((entry, i) => ({
          choice: "select:s:" + entry.name,
          label: entry.name,
          selected: selection === "s:" + i,
        })),
      ],
      hasSavedSelection: selection.startsWith("s:"),
      panels: (Object.keys(panels) as Panel[]).map((id) => ({
        id,
        label: panels[id].title,
        opened: contains(workspace.active, id),
      })),
      demo,
    },
    forceMenu,
  );
  for (const id of ["update", "delete"])
    element(id).hidden = !selection.startsWith("s:");
  const missing = (Object.keys(panels) as Panel[]).filter(
    (id) => !contains(workspace.active, id),
  );
  adder.replaceChildren(
    new Option(missing.length ? "+ Добавить панель" : "Все панели открыты", ""),
  );
  adder.disabled = !missing.length;
  for (const id of missing) adder.add(new Option(panels[id].title, id));
}

const profile = element<HTMLSelectElement>("k1-profile");
const profileForm = element<HTMLFormElement>("k1-profile-form");
const disconnect = element<HTMLButtonElement>("k1-stop");
let listedLabels = new Map<string, string>();
let bridgeProfiles = new Set<string>();
const bridgeSetup = element<HTMLDetailsElement>("k1-bridge-setup");
const bridgePassword = element<HTMLInputElement>("k1-bridge-password");
function updateBridgeForm() {
  bridgeSetup.hidden = !bridgeProfiles.has(profile.value);
  if (bridgeSetup.hidden) bridgeSetup.open = false;
  bridgePassword.value = "";
}
profile.addEventListener("change", updateBridgeForm);
bridgeSetup.addEventListener("toggle", () => {
  if (!bridgeSetup.open) bridgePassword.value = "";
});

async function loadK1Profiles(): Promise<void> {
  if (liveLabel) return;
  const hint = element("k1-profile-message");
  const previously = profile.value;
  const epoch = liveEpoch;
  try {
    const list = await availableK1Profiles();
    if (epoch !== liveEpoch) return;
    profile.replaceChildren(
      ...(list?.profiles ?? []).map(({ id, label }, _, profiles) => {
        const duplicate = profiles.some(
          (p) => p.id !== id && p.label === label,
        );
        // Keep the unique part visible even when the name is truncated.
        const option = new Option(duplicate ? `${id} · ${label}` : label, id);
        option.title = option.text;
        return option;
      }),
    );
    if (Array.from(profile.options).some((o) => o.value === previously))
      profile.value = previously;
    listedLabels = new Map(
      (list?.profiles ?? []).map(({ id, label }) => [id, label]),
    );
    const previousBridge = bridgeProfiles.has(profile.value);
    bridgeProfiles = new Set(
      (list?.profiles ?? [])
        .filter((p) => p.canPrepareBridges)
        .map((p) => p.id),
    );
    if (
      previously !== profile.value ||
      previousBridge !== bridgeProfiles.has(profile.value)
    )
      updateBridgeForm();
    profileForm.hidden = !list?.readerAvailable || !list.profiles.length;
    if (sessionMessage && (demoButton.disabled || !disconnect.hidden || demo))
      return;
    hint.textContent = !list
      ? "Подключение доступно только в настольном приложении."
      : !list.readerAvailable
        ? "В этой сборке нет подписчика K1."
        : !list.profiles.length
          ? "Нет локальных профилей с подтверждённым источником K1."
          : "Выбери K1 из локальных профилей. Автоподключения нет.";
  } catch (error) {
    if (epoch !== liveEpoch) return;
    profileForm.hidden = true;
    if (sessionMessage && (demoButton.disabled || !disconnect.hidden || demo))
      return;
    hint.textContent =
      typeof error === "string" ? error : "Не удалось прочитать профили K1.";
  }
}

function repaintHistory(id: Panel, card = panelElements.get(id)): void {
  if (id === "battery") {
    const plot = card?.querySelector<HTMLElement>("[data-live-battery]");
    if (plot) renderLiveBattery(plot, liveBatteryHistory.view());
  } else if (id === "temperatures") {
    const plot = card?.querySelector<HTMLElement>("[data-live-temperatures]");
    if (plot) renderLiveTemperatures(plot, liveTemperatureHistory.view());
  }
}

function cancelLivePoll(): void {
  liveBatteryHistory.reset();
  liveTemperatureHistory.reset();
  repaintHistory("battery");
  repaintHistory("temperatures");
  liveEpoch++;
  clearTimeout(liveTimer);
  clearTimeout(sampleExpiry);
  liveLabel = null;
  disconnect.hidden = true;
}

let headDue: number | undefined;
let headPending = false;
let headInput:
  { root: HTMLElement; point: JoystickPosition; robotId: string } | undefined;
let headRobot: string | undefined;
function updateHeadControl() {
  const panel = panelElements.get("head");
  const field = panel?.querySelector<HTMLElement>("[data-head-arm]");
  const arm = field?.querySelector("input");
  if (!field || !arm) return;
  const robot =
    snapshot?.connection.status === "connected" && snapshot.canRunRobotActions
      ? snapshot.profile?.id
      : undefined;
  field.hidden = !robot;
  if (robot !== headRobot || !robot) {
    arm.checked = false;
    headInput = undefined;
    window.clearTimeout(headDue);
    headDue = undefined;
  }
  headRobot = robot;
}
function driveHead(root: HTMLElement, point: JoystickPosition) {
  if (
    !headRobot ||
    !root.querySelector<HTMLInputElement>("[data-head-arm] input")?.checked
  )
    return;
  headInput = { root, point, robotId: headRobot };
  planHeadCommand();
}
function planHeadCommand() {
  if (headPending || headDue !== undefined || !headInput) return;
  headDue = window.setTimeout(async () => {
    headDue = undefined;
    const input = headInput;
    headInput = undefined;
    const arm = input?.root.querySelector<HTMLInputElement>(
      "[data-head-arm] input",
    );
    if (
      !input?.root.isConnected ||
      input.robotId !== headRobot ||
      !arm?.checked ||
      !document.hasFocus()
    )
      return;
    headPending = true;
    try {
      await turnK1Head(
        input.robotId,
        -input.point.y * 0.3,
        -input.point.x * 0.55,
      );
    } catch (error) {
      arm.checked = false;
      notice(
        typeof error === "string" ? error : "K1 не подтвердил поворот головы.",
      );
    } finally {
      headPending = false;
      planHeadCommand();
    }
  }, 110);
}
function disableHeadInput() {
  const arm = panelElements
    .get("head")
    ?.querySelector<HTMLInputElement>("[data-head-arm] input");
  if (arm) arm.checked = false;
  headInput = undefined;
}
window.addEventListener("blur", disableHeadInput);
function applyLive(next: K1Snapshot | null): void {
  snapshot = next;
  updateHeadControl();
  const control = panelElements.get("k1control");
  if (control) k1ControlViews.get(control)?.(next);
  const now = Date.now();
  liveBatteryHistory.update(next, now);
  liveTemperatureHistory.update(next, now);
  repaintHistory("battery");
  repaintHistory("temperatures");
  renderLiveCamera(panelElements.get("camera"), next);
  for (const preview of document.querySelectorAll<HTMLElement>(
    "[data-camera-preview]",
  ))
    renderLiveCamera(preview, next);
  const status = panelElements.get("joints");
  const joints = status?.querySelector("tbody");
  if (joints && statusTab === "Joints") {
    const updated = document.createElement("template");
    updated.innerHTML = panelContent("joints", false, statusTab, next);
    const rows = updated.content.querySelector("tbody");
    if (rows && joints.innerHTML !== rows.innerHTML)
      joints.replaceChildren(...rows.childNodes);
  } else if (status && statusTab === "Sensors") {
    const scroll = status.querySelector(".table-scroll")!;
    const html = sensorContent(next);
    if (scroll.innerHTML !== html) scroll.innerHTML = html;
  }
  const motors = panelElements.get("motors");
  if (motors) motorsView.get(motors)?.(next);
  const head = panelElements
    .get("head")
    ?.querySelector<HTMLElement>("[data-head-feedback]");
  const feedback = valueOf(next?.head.feedback);
  if (head) {
    head.hidden = !feedback;
    head.textContent = feedback ? formatHeadFeedback(feedback) : "";
  }
}

function sessionStatus(message: string): void {
  sessionMessage = message;
  element("state").textContent = message;
  element("k1-profile-message").textContent = message;
}

function leaveDisplayedSource(): void {
  cancelLivePoll();
  const wasDemo = demo;
  demo = false;
  demoButton.setAttribute("aria-pressed", "false");
  if (wasDemo) {
    panelElements.clear();
    snapshot = null;
    draw();
  } else applyLive(null);
}

function uncertain(message: string): void {
  clearTimeout(sampleExpiry);
  applyLive(null);
  sessionStatus(message);
  disconnect.hidden = false; // The operation may have failed before the reader was stopped.
}

function showLiveStatus(next: K1Snapshot): void {
  const status = next.connection.status;
  const charge = valueOf(next.battery)?.percent;
  const reasons: Record<string, string> = {
    target_identity_unverified: "Источник K1 не подтверждён",
    sdk_reader_not_configured: "В сборке нет подписчика K1",
    sdk_reader_start_failed: "Не удалось запустить подписчик K1",
    sdk_reader_exited: "Подписчик K1 завершился",
    sdk_reader_output_invalid: "Подписчик вернул неверные данные",
    low_state_timeout: "Выбранный K1 не прислал данные",
    low_state_stale: "Данные выбранного K1 перестали поступать",
  };
  const msg =
    status === "connected"
      ? (liveLabel ?? "Booster K1") +
        (next.stockPreviewAtMs === undefined
          ? " · только чтение"
          : " · камера и заряд") +
        (charge === undefined ? "" : ` · заряд ${charge}%`)
      : status === "connecting"
        ? "Ожидаем данные выбранного K1…"
        : (next.connection.reason && reasons[next.connection.reason]) ||
          "Нет подключения";
  sessionStatus(msg);
}

const lowTtlMs = 3_000; // Native TTL for the joint stream and other live topics.
const batteryTtlMs = 10_000;
const pollIntervalMs = 500;
const independentTopics = [
  "battery",
  "camera",
  "imu",
  "odometry",
  "temperatures",
] as const;

// Host and WebView use the same wall clock for receivedAtMs. Use it once to
// determine the remaining lifetime, then let a monotonic timer expire the view
// even when a pending IPC promise never settles.
function remaining(received: number | undefined, ttl: number): number {
  return received !== undefined && Number.isFinite(received)
    ? Math.max(0, Math.min(ttl, received + ttl - Date.now()))
    : 0;
}

function publishLive(
  next: K1Snapshot,
  epoch: number,
  id: string,
  label: string,
): boolean {
  clearTimeout(sampleExpiry);
  if (!["connecting", "connected"].includes(next.connection.status)) {
    if (next.connection.status === "demo") {
      uncertain("Получен другой источник. Показания скрыты.");
    } else {
      applyLive(null);
      showLiveStatus(next);
      cancelLivePoll();
    }
    return false;
  }
  if (next.connection.source !== "stock_sdk" || next.profile?.id !== id) {
    uncertain("Источник K1 не подтверждён. Показания скрыты.");
    return false;
  }
  // Prefer the authority actually used to start the reader, not an old profile list.
  liveLabel =
    next.profile.label === listedLabels.get(id)
      ? label
      : id + " · " + next.profile.label;
  disconnect.hidden = false;
  if (next.connection.status === "connecting") {
    applyLive(null);
    showLiveStatus(next);
    sampleExpiry = window.setTimeout(() => {
      if (epoch === liveEpoch)
        uncertain("Не удалось получить свежие данные K1.");
    }, 5_000);
    return true;
  }
  // Never label a demo sample as a measurement from a physical robot.
  const readings = [
    next.joints,
    next.head.feedback,
    ...independentTopics.map((topic) => next[topic]),
  ];
  if (readings.some((r) => r?.status === "demo")) {
    uncertain("Получен другой источник. Показания скрыты.");
    return false;
  }
  const now = performance.now();
  const lowEnd =
    now +
    remaining(
      next.stockPreviewAtMs ??
        (next.joints?.status === "available"
          ? next.joints.sample.receivedAtMs
          : undefined),
      lowTtlMs,
    );
  const deadlines = independentTopics.flatMap((topic) => {
    const reading = next[topic];
    if (reading?.status !== "available") return [];
    const ttl = topic === "battery" ? batteryTtlMs : lowTtlMs;
    return [{ topic, end: now + remaining(reading.sample?.receivedAtMs, ttl) }];
  });
  function paint() {
    if (epoch !== liveEpoch) return;
    const time = performance.now();
    if (time >= lowEnd) {
      uncertain("Нет свежих данных K1");
      return;
    }
    const current = { ...next };
    let expiry = lowEnd;
    for (const { topic, end } of deadlines) {
      if (time < end) {
        expiry = Math.min(expiry, end);
        continue;
      }
      current[topic] = { status: "unavailable", reason: topic + "_stale" };
      // Studio merges raw actuator values from the IMU's LowState sample
      // into independently timestamped joint positions and velocities.
      if (topic === "imu" && next.joints.status === "available") {
        const { sample } = next.joints;
        const value = sample.value.map((joint) => ({
          ...joint,
          motorTemperatureRaw: null,
          motorModeRaw: null,
        }));
        current.joints = { status: "available", sample: { ...sample, value } };
      }
    }
    applyLive(current);
    showLiveStatus(current);
    sampleExpiry = window.setTimeout(
      paint,
      Math.max(1, Math.ceil(expiry - performance.now())),
    );
  }
  paint();
  return true;
}

async function pollLive(
  epoch: number,
  id: string,
  label: string,
): Promise<void> {
  if (epoch !== liveEpoch) return;
  try {
    const next = await currentK1Snapshot();
    if (epoch !== liveEpoch) return;
    if (publishLive(next, epoch, id, label)) {
      liveTimer = window.setTimeout(
        () => void pollLive(epoch, id, label),
        pollIntervalMs,
      );
    }
  } catch {
    if (epoch !== liveEpoch) return;
    uncertain("Нет свежих данных K1");
    notice("Не удалось получить состояние K1. Отключись перед новой попыткой.");
  }
}

profileForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (demoButton.disabled || !profile.value) return;
  const id = profile.value;
  const label = profile.selectedOptions[0].text;
  const password =
    bridgeProfiles.has(id) && bridgeSetup.open ? bridgePassword.value : "";
  bridgePassword.value = "";
  leaveDisplayedSource();
  const epoch = liveEpoch;
  sessionStatus(
    password
      ? "Проверяем мосты K1 через SSH…"
      : "Ожидаем данные выбранного K1…",
  );
  demoButton.disabled = true;
  try {
    const next = await connectK1Profile(id, password || undefined);
    if (epoch !== liveEpoch) return;
    if (publishLive(next, epoch, id, label)) {
      switchPage("dashboard");
      liveTimer = window.setTimeout(
        () => void pollLive(epoch, id, label),
        pollIntervalMs,
      );
    }
  } catch (error) {
    if (epoch !== liveEpoch) return;
    uncertain("Не удалось подтвердить подключение K1");
    notice(typeof error === "string" ? error : "Не удалось подключиться к K1.");
  } finally {
    demoButton.disabled = false;
  }
});

disconnect.addEventListener("click", () => void setDemo(false));

function switchPage(page: string): void {
  cancelDockDrag?.();
  if (page !== "dashboard") disableHeadInput();
  if (page === "connection") void loadK1Profiles();
  else bridgePassword.value = "";
  if (page === "behavior-map") bindBehaviorMap(element(page));
  for (const id of ["dashboard", "connection", "behavior-map"])
    element(id).hidden = id !== page;
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-page]",
  )) {
    button.setAttribute(
      "aria-current",
      button.dataset.page === page ? "page" : "false",
    );
  }
}

async function setDemo(on: boolean): Promise<void> {
  if (demoButton.disabled) return;
  demoButton.disabled = true;
  leaveDisplayedSource();
  sessionStatus(on ? "Открываем демо…" : "Отключаемся…");
  try {
    const next = await switchFixture(on);
    cancelDockDrag?.();
    snapshot = on ? next : null;
    demo = on;
    panelElements.clear();
    demoButton.setAttribute("aria-pressed", String(on));
    const charge = valueOf(snapshot?.battery)?.percent;
    sessionStatus(
      on
        ? snapshot
          ? "Демо Rust · " +
            (charge === undefined
              ? "нет данных заряда"
              : "заряд " + charge + "%") +
            " · команды отключены"
          : "Веб-превью · команды отключены"
        : "Нет подключения.",
    );
    draw();
  } catch {
    uncertain(
      on ? "Не удалось включить демо K1." : "Отключение K1 не подтверждено.",
    );
    notice("Показания скрыты. Попробуй отключиться ещё раз.");
  } finally {
    demoButton.disabled = false;
  }
}

function createPanelDragPreview(
  card: HTMLElement,
  bounds: DOMRect,
): HTMLElement {
  const preview = card.cloneNode(true) as HTMLElement;
  preview.classList.add("panel-drag-preview");
  if (card.dataset.panel === "camera" && !demo)
    preview.dataset.cameraPreview = "";
  delete preview.dataset.panel;
  preview.inert = true;
  preview.setAttribute("aria-hidden", "true");
  preview.style.width = bounds.width + "px";
  preview.style.height = bounds.height + "px";

  // Keep the copied SVG paint references local to the preview.
  const ids = new Map<string, string>();
  for (const element of preview.querySelectorAll("[id]")) {
    ids.set(element.id, "dock-preview-" + element.id);
    element.id = "dock-preview-" + element.id;
  }
  if (ids.size) {
    for (const svg of preview.querySelectorAll("svg *")) {
      for (const { name, value } of [...svg.attributes]) {
        const updated = value.replace(/url\(#([^)]+)\)/g, (original, id) =>
          ids.has(id) ? "url(#" + ids.get(id) + ")" : original,
        );
        if (value !== updated) svg.setAttribute(name, updated);
      }
    }
  }

  // No chart observers or input handlers are needed on the static preview.
  for (const plot of preview.querySelectorAll("k1-chart-plot")) {
    plot.removeAttribute("data-chart");
  }
  document.body.append(preview);
  const copies = preview.querySelectorAll("*");
  card.querySelectorAll("*").forEach((original, i) => {
    if (original.scrollLeft || original.scrollTop)
      copies[i].scrollTo(original.scrollLeft, original.scrollTop);
  });
  return preview;
}

const panelElements = new Map<Panel, HTMLElement>();
const k1ControlViews = new WeakMap<
  HTMLElement,
  (snapshot?: K1Snapshot | null) => void
>();
let cancelDockDrag: (() => void) | undefined;

function beginDockDrag(
  start: PointerEvent,
  id: Panel,
  card: HTMLElement,
): void {
  if (
    !start.isPrimary ||
    start.button !== 0 ||
    (start.target as Element).closest("button") ||
    !workspace.active
  )
    return;

  start.preventDefault();
  cancelDockDrag?.();
  document.querySelectorAll(".panel-dock-landing").forEach((el) => el.remove());
  const base = workspace.active;
  const compact = canvas.dataset.compact === "true";
  const original = compact && compactTree ? compactTree : base;
  const pointer = start.pointerId;
  const bounds = card.getBoundingClientRect();
  const area = viewport.getBoundingClientRect();
  const view = new DOMRect(
    area.left,
    area.top,
    viewport.clientWidth,
    viewport.clientHeight,
  );
  const maxWidth = canvas.clientWidth;
  const maxHeight = canvas.clientHeight;
  const sourceScroll = snapshotDockScroll(card);
  const restoreSourceScroll = () => restoreDockScroll(sourceScroll);

  const initialGeometry = compact
    ? JSON.stringify(compactLayout(base))
    : JSON.stringify(base);
  const animations = new Map<HTMLElement, Animation>();
  const scale = Math.min(0.5, 164 / bounds.width, 116 / bounds.height);
  const offsetX = -14;
  const offsetY = -16;
  const slot = document.createElement("div");
  slot.className = "panel-dock-slot";
  slot.id = "slot";
  let rails: ReturnType<typeof attachRails> | undefined;
  slot.dataset.dockSlot = id;
  slot.setAttribute("aria-hidden", "true");
  const caption = document.createElement("strong");
  caption.textContent = panels[id].title;
  const size = document.createElement("span");
  slot.append(caption, size);
  let hoverKey = "";
  let ghost: HTMLElement | undefined;
  let projected: { tree: Layout; visible: Layout } | undefined;

  const outside = (x: number, y: number) =>
    x < view.left || x >= view.right || y < view.top || y >= view.bottom;
  // Read each side of a layout change once. The initial reserve and its
  // release move the existing panes without reparenting or resizing per frame.
  const transition = (change: () => void) => {
    if (reduceDockMotion()) {
      change();
      return;
    }
    const before = new Map(
      [...panelElements.values()]
        .filter((pane) => pane.isConnected)
        .map((pane) => [pane, pane.getBoundingClientRect()] as const),
    );
    if (slot.isConnected) before.set(card, slot.getBoundingClientRect());
    for (const [pane, animation] of animations) {
      animation.cancel();
      delete pane.dataset.dockAnimating;
    }
    animations.clear();
    change();
    const after = [...before]
      .filter(([pane]) => pane.isConnected)
      .map(
        ([pane, rect]) => [pane, rect, pane.getBoundingClientRect()] as const,
      );
    rails?.reveal([...before.values()]);
    for (const [pane, from, to] of after) {
      const animation = animateDockPanel(pane, from, to);
      if (!animation) continue;
      animations.set(pane, animation);
      pane.dataset.dockAnimating = "true";
      const clear = () => {
        if (animations.get(pane) === animation) {
          animations.delete(pane);
          delete pane.dataset.dockAnimating;
        }
      };
      animation.onfinish = animation.oncancel = clear;
    }
  };
  const flip = (tree: Layout, target?: SlotPlan["target"]) => {
    transition(() => {
      rails?.frame(tree, target);
      if (target) {
        const height = Math.max(
          view.height - 8,
          minimum(tree)[1] + (compact ? 180 : 0),
        );
        size.textContent = landingSize(tree, id, maxWidth, height);
      }
      mountDockLayout(tree, compact, target ? [id, slot] : undefined);
      restoreSourceScroll();
    });
  };
  const shift = (plan?: SlotPlan) => {
    const key = plan?.key ?? "";
    if (key === hoverKey) return;
    hoverKey = key;
    clearIndicator();
    if (plan && key !== initialGeometry) {
      projected = plan;
      slot.dataset.target = plan.target.id;
      slot.dataset.edge = plan.target.edge;
      flip(plan.visible, plan.target);
      if (isPanel(plan.target.id))
        panelElements.get(plan.target.id)!.dataset.dock = plan.target.edge;
    } else {
      if (projected) {
        projected = undefined;
        flip(original);
      }
    }
  };
  const clearIndicator = () => {
    for (const pane of panelElements.values()) delete pane.dataset.dock;
  };
  const startGhost = () => {
    finishJoystickGestures(canvas);
    document.body.classList.add("docking-panel");
    canvas.dataset.dragging = "true";
    ghost = createPanelDragPreview(card, bounds);
    transition(() => {
      rails = attachRails(
        canvas,
        viewport,
        panelElements,
        base,
        id,
        compact,
        maxWidth,
        maxHeight,
        view,
        () => animations.size > 0,
      );
      rails.frame(original);
    });
  };
  const positionGhost = (x: number, y: number) => {
    if (!ghost) return;
    // Keep the whole thumbnail readable near the edge of the app.
    ghost.style.transform = asDockTransform(
      Math.min(
        window.innerWidth - bounds.width * scale - 4,
        Math.max(4, x - offsetX),
      ),
      Math.min(
        window.innerHeight - bounds.height * scale - 4,
        Math.max(4, y - offsetY),
      ),
      scale,
    );
  };
  const cleanup = () => {
    if (cancelDockDrag === abort) cancelDockDrag = undefined;
    document.removeEventListener("keydown", keydown, true);
    window.removeEventListener("blur", abort);
    window.removeEventListener("resize", abort);
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", finish);
    canvas.removeEventListener("pointercancel", cancel);
    canvas.removeEventListener("lostpointercapture", cancel);
    if (canvas.hasPointerCapture(pointer))
      canvas.releasePointerCapture(pointer);
    rails?.dispose();
    clearIndicator();
    document.body.classList.remove("docking-panel");
    delete canvas.dataset.dragging;
  };
  const abort = () => {
    if (!ghost) return cleanup();
    ghost.remove();
    transition(() => {
      cleanup();
      if (projected) {
        mountDockLayout(original, compact);
        restoreSourceScroll();
      }
    });
  };
  const keydown = (key: KeyboardEvent) => {
    if (key.key === "Escape") {
      key.preventDefault();
      abort();
    }
  };
  let lastX = start.clientX;
  let lastY = start.clientY;
  const move = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    const x = event.clientX;
    const y = event.clientY;
    if (!ghost) {
      if (Math.hypot(x - start.clientX, y - start.clientY) < 5) return;
      startGhost();
    }
    positionGhost(x, y);
    if (outside(x, y)) shift();
    else {
      const plan = rails?.crossed(lastX, lastY, x, y);
      if (plan) shift(plan);
    }
    rails?.focus(x, y);
    lastX = x;
    lastY = y;
  };
  const cancel = (event: PointerEvent) => {
    if (event.pointerId === pointer) abort();
  };
  const finish = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    if (!ghost || !projected || outside(event.clientX, event.clientY)) {
      abort();
      return;
    }
    const landing = ghost.getBoundingClientRect();
    // The projected grid is already mounted. Replace only the reserved
    // slot and return the guide space to the grid in the same frame.
    transition(() => {
      cleanup();
      slot.replaceWith(card);
      restoreSourceScroll();
    });
    workspace.active = projected.tree;
    delete workspace.compact;
    compactSource = compact ? workspace.active : null;
    compactTree = compact ? projected.visible : null;
    syncControls();
    persist("Панель перемещена");

    if (reduceDockMotion()) {
      ghost.remove();
      return;
    }
    const to = card.getBoundingClientRect();
    ghost.classList.replace("panel-drag-preview", "panel-dock-landing");
    const fly = ghost.animate(
      [
        {
          transform: asDockTransform(landing.x, landing.y, scale),
          opacity: 0.9,
        },
        {
          transform: asDockTransform(
            to.x,
            to.y,
            to.width / bounds.width,
            to.height / bounds.height,
          ),
          opacity: 0,
        },
      ],
      { duration: dockDuration, easing: dockEasing },
    );
    fly.onfinish = fly.oncancel = () => ghost?.remove();
    card.animate([{ opacity: 0.35 }, { opacity: 1 }], {
      duration: dockDuration,
    });
  };
  canvas.setPointerCapture(pointer);
  cancelDockDrag = abort;
  document.addEventListener("keydown", keydown, true);
  window.addEventListener("blur", abort);
  window.addEventListener("resize", abort);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", finish);
  canvas.addEventListener("pointercancel", cancel);
  canvas.addEventListener("lostpointercapture", cancel);
}

function renderPanel(id: Panel): HTMLElement {
  const existing = panelElements.get(id);
  if (existing) return existing;
  const { card, handle, close } = createPanelFrame(
    id,
    panels[id].title,
    panelContent(id, demo, statusTab, snapshot),
  );
  if (id === "camera") renderLiveCamera(card, snapshot);
  if (id === "k1control") {
    const update = bindK1Control(
      card.querySelector<HTMLElement>("[data-k1-control]")!,
      demo,
    );
    k1ControlViews.set(card, update);
    update(snapshot);
  }
  if (id === "motors")
    motorsView.set(
      card,
      bindMotors(card.querySelector<HTMLElement>(".mi")!, demo, snapshot),
    );
  bindJoystick(card, driveHead);
  if (id === "head") updateHeadControl();
  repaintHistory(id, card);
  handle.addEventListener("pointerdown", (event) =>
    beginDockDrag(event, id, card),
  );
  close.addEventListener("click", () => {
    if (!workspace.active) return;
    delete workspace.compact;
    workspace.active = remove(workspace.active, id);
    draw();
    persist("Панель закрыта");
  });
  for (const button of card.querySelectorAll<HTMLButtonElement>(
    "[data-status]",
  )) {
    button.addEventListener("click", () => {
      const next = button.dataset.status as StatusTab;
      if (next === statusTab) return;
      statusTab = next;
      panelElements.delete("joints");
      card.replaceWith(renderPanel("joints"));
      canvas
        .querySelector<HTMLButtonElement>('[data-status="' + statusTab + '"]')
        ?.focus();
    });
  }
  panelElements.set(id, card);
  return card;
}

type DockSlot = readonly [Panel, HTMLElement];

function renderSplit(node: Split, slot?: DockSlot): HTMLElement {
  const root = document.createElement("div");
  const horizontal = node.axis === "row";
  root.className = "split " + node.axis;
  const dim = horizontal ? 0 : 1;
  const [aMin, bMin] = [minimum(node.a)[dim], minimum(node.b)[dim]];
  const first = render(node.a, slot);
  const second = render(node.b, slot);
  const gutter = document.createElement("div");
  gutter.className = "gutter";
  gutter.tabIndex = 0;
  gutter.setAttribute("role", "separator");
  gutter.setAttribute(
    "aria-orientation",
    horizontal ? "vertical" : "horizontal",
  );
  gutter.setAttribute("aria-label", "Изменить размер панелей");
  const grid = () => {
    // Keep the requested ratio until a pane reaches its minimum. The
    // other pane must then consume all remaining space, not a fraction of it.
    const preferred = `calc(${node.ratio * 100}% - ${node.ratio * gap}px)`;
    const firstTrack = `clamp(${aMin}px, ${preferred}, calc(100% - ${gap + bMin}px))`;
    const value = `${firstTrack} ${gap}px minmax(${bMin}px, 1fr)`;
    if (horizontal) root.style.gridTemplateColumns = value;
    else root.style.gridTemplateRows = value;
    gutter.setAttribute("aria-valuenow", String(Math.round(node.ratio * 100)));
  };
  const measure = () => {
    const box = root.getBoundingClientRect();
    const child = root.firstElementChild!.getBoundingClientRect();
    return {
      available: (horizontal ? box.width : box.height) - gap,
      a: horizontal ? child.width : child.height,
    };
  };
  const change = (available: number, requested: number) => {
    if (available <= aMin + bMin) return;
    node.ratio = resizePosition(node, available, requested) / available;
    if (canvas.dataset.compact === "true" && compactTree)
      workspace.compact = compactRatios(compactTree);
    grid();
  };
  gutter.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const { available, a } = measure();
    const start = horizontal ? event.clientX : event.clientY;
    gutter.setPointerCapture(event.pointerId);
    root.classList.add("resizing");
    const move = (e: PointerEvent) =>
      change(available, a + (horizontal ? e.clientX : e.clientY) - start);
    gutter.addEventListener("pointermove", move);
    gutter.addEventListener(
      "lostpointercapture",
      () => {
        root.classList.remove("resizing");
        gutter.removeEventListener("pointermove", move);
        persist();
      },
      { once: true },
    );
    event.preventDefault();
  });
  gutter.addEventListener("keydown", (event) => {
    const plus = horizontal ? "ArrowRight" : "ArrowDown";
    const minus = horizontal ? "ArrowLeft" : "ArrowUp";
    if (event.key !== plus && event.key !== minus) return;
    const { available, a } = measure();
    change(available, a + (event.key === plus ? 16 : -16));
    persist();
    event.preventDefault();
  });
  grid();
  root.append(first, gutter, second);
  return root;
}

function render(node: Layout, slot?: DockSlot): HTMLElement {
  if (node.kind === "split") return renderSplit(node, slot);
  return slot?.[0] === node.id ? slot[1] : renderPanel(node.id);
}
function draw(): void {
  cancelDockDrag?.();
  finishJoystickGestures(canvas);
  delete canvas.dataset.dragging;
  syncControls();
  const compact = shouldCompact();
  canvas.dataset.compact = String(compact);
  canvas.classList.toggle("empty", !workspace.active);
  if (!workspace.active) {
    panelElements.clear();
    canvas.style.minWidth = "";
    canvas.style.minHeight = "";
    canvas.textContent =
      "Нет открытых панелей. Добавь панель или выбери готовую раскладку.";
    return;
  }
  if (compact && compactSource !== workspace.active) {
    compactSource = workspace.active;
    compactTree = compactLayout(workspace.active, workspace.compact);
  }
  const visible = compact && compactTree ? compactTree : workspace.active;
  mountDockLayout(visible, compact);
  for (const [id, card] of panelElements)
    if (!canvas.contains(card)) panelElements.delete(id);
}

function mountDockLayout(
  visible: Layout,
  compact: boolean,
  slot?: DockSlot,
): void {
  const [width, height] = minimum(visible);
  canvas.style.minWidth = width + "px";
  canvas.style.minHeight = height + (compact ? 180 : 0) + "px";
  const focused = document.activeElement;
  // Reparent only the panel shells. Preserve transient DOM state across the
  // detach/attach step (WebKit may reset both focus and inner scroll offsets).
  const scrollers = snapshotDockScroll(canvas);
  canvas.replaceChildren(render(visible, slot));
  restoreDockScroll(scrollers);
  if (
    focused instanceof HTMLElement &&
    canvas.contains(focused) &&
    focused !== document.activeElement
  )
    focused.focus({ preventScroll: true });
}

function snapshotDockScroll(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>(".table-scroll")].map(
    (el) => [el, el.scrollTop, el.scrollLeft] as const,
  );
}
function restoreDockScroll(scrollers: ReturnType<typeof snapshotDockScroll>) {
  for (const [el, top, left] of scrollers)
    if (el.isConnected) el.scrollTo(left, top);
}

function selectLayout(value: string): void {
  const [kind, index] = value.split(":");
  if (!kind) {
    selection = "";
    delete workspace.selectedName;
    syncControls();
    persist();
    return;
  }
  const source =
    kind === "p" ? presets[Number(index)] : workspace.saved[Number(index)];
  if (source) {
    selection = value;
    workspace.selectedName =
      kind === "s" ? workspace.saved[Number(index)].name : undefined;
    workspace.active = structuredClone(source.tree);
    workspace.compact =
      kind === "s"
        ? workspace.saved[Number(index)]?.compact?.slice()
        : undefined;
    draw();
    persist("Раскладка открыта");
  }
}
picker.addEventListener("change", () => selectLayout(picker.value));
function addPanel(id: Panel): void {
  if (contains(workspace.active, id)) return;
  const next = panel(id);
  delete workspace.compact;
  workspace.active = workspace.active
    ? split("column", 0.7, workspace.active, next)
    : next;
  draw();
  persist("Панель добавлена");
}
adder.addEventListener("change", () => {
  if (isPanel(adder.value)) addPanel(adder.value);
});

const dialog = element<HTMLDialogElement>("save-dialog");
const name = element<HTMLInputElement>("name");
element("save").addEventListener("click", () => {
  name.value = "";
  element("save-error").textContent = "";
  dialog.showModal();
  name.focus();
});
element("cancel").addEventListener("click", () => dialog.close());
dialog.querySelector("form")!.addEventListener("submit", (event) => {
  event.preventDefault();
  const label = name.value.trim();
  if (
    !label ||
    workspace.saved.some((s) => s.name === label) ||
    workspace.saved.length >= 50
  ) {
    element("save-error").textContent =
      "Нужно уникальное имя. Можно хранить до 50 раскладок.";
    return;
  }
  workspace.saved.push({
    name: label,
    tree: structuredClone(workspace.active),
    compact: workspace.compact?.slice(),
  });
  workspace.selectedName = label;
  selection = "s:" + (workspace.saved.length - 1);
  dialog.close();
  draw();
  persist("Раскладка «" + label + "» сохранена");
});
element("update").addEventListener("click", () => {
  const saved = workspace.saved[Number(selection.slice(2))];
  if (!selection.startsWith("s:") || !saved) return;
  saved.tree = structuredClone(workspace.active);
  saved.compact = workspace.compact?.slice();
  persist("Раскладка «" + saved.name + "» обновлена");
});
element("delete").addEventListener("click", async () => {
  if (!selection.startsWith("s:")) return;
  if (
    !(await confirmChange(
      "Удалить сохранённую раскладку? Текущая сетка останется открытой.",
    ))
  )
    return;
  workspace.saved.splice(Number(selection.slice(2)), 1);
  delete workspace.selectedName;
  selection = "";
  draw();
  persist("Раскладка удалена");
});
async function writeExport(contents: string, recovery = false): Promise<void> {
  try {
    notice(await exportLayout(contents, recovery));
  } catch {
    notice(
      "Не удалось сохранить файл. Проверь папку загрузок и свободное место.",
    );
  }
}
element("export").addEventListener("click", () =>
  writeExport(serialize(workspace)),
);
const input = element<HTMLInputElement>("file");
element("import").addEventListener("click", () => input.click());
element("choose-import").addEventListener("click", () => {
  element<HTMLDialogElement>("import-dialog").close();
  input.click();
});
input.addEventListener("change", async () => {
  const entry = input.files?.[0];
  input.value = "";
  if (!entry || entry.size > 200_000) {
    if (entry) notice("Файл раскладок слишком большой.");
    return;
  }
  try {
    const imported = parseWorkspace(await entry.text());
    if (
      !(await confirmChange(
        "Заменить текущую сетку и сохранённые раскладки из файла?",
      ))
    )
      return;
    if (!workspacePersistence.save(imported, storageBlocked)) {
      showStorageConflict();
      return;
    }
    storageBlocked = storageConflict = false;
    syncRecovery();
    workspace = imported;
    restoreSelection();
    draw();
    notice("Раскладки импортированы");
  } catch {
    notice("Не удалось прочитать файл раскладок.");
  }
});
for (const tab of document.querySelectorAll<HTMLButtonElement>("[data-page]"))
  tab.addEventListener("click", () => switchPage(tab.dataset.page!));
element("robot").addEventListener("click", () => switchPage("dashboard"));
demoButton.addEventListener("click", () => setDemo(!demo));
element("preview").addEventListener("click", () => {
  switchPage("dashboard");
  setDemo(true);
});

switchPage("dashboard");
draw();
void nativeLayouts.start();
startAppUpdates(notice);

new ResizeObserver(() => {
  if (
    viewport.clientWidth > 0 &&
    canvas.dataset.compact !== String(shouldCompact())
  )
    draw();
}).observe(viewport);
