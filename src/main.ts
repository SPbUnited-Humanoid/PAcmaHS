import { bindK1Control } from "./k1-control";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  mountAudioPanel,
  type AudioAction,
  type AudioProgress,
  type AudioState,
} from "./ui/audio-panel";
import { initializeAppearance } from "./ui/appearance";
import { shellMarkup } from "./ui/shell";
import { createPanelFrame } from "./ui/panel-frame";
import "./workspace.css";
import { bindDemoPanel } from "./ui/demo-panel";
import { bindSimulator } from "./ui/sim-mode";
import { dockAutoScroll } from "./dock-auto-scroll";
import "./dock-rails.css";
import { attachRails, landingSize, type SlotPlan } from "./dock-rails";
import { bindBehaviorMap } from "./behavior-map";
import { BatteryHistory, renderLiveBattery } from "./battery-history";
import {
  TemperatureHistory,
  renderLiveTemperatures,
} from "./temperature-history";
import { renderLiveCamera } from "./live-camera";
import { SimulatorCameraFeed, type SimulatorCameraView } from "./sim-camera";
import { startAppUpdates } from "./app-update";
import { watchDualSense } from "./dualsense";
import { createLiveK1Control } from "./k1-live-control";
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
} from "./joystick";
import { bindMotors } from "./motors/panel";
import { createLayoutMenu } from "./layout-menu";
import {
  availableK1Profiles,
  addK1Profile,
  renameK1Profile,
  removeK1Profile,
  readK1Serial,
  type K1Profile,
  connectK1Profile,
  currentK1Snapshot,
  canUseSimulator,
  connectSimulator,
  switchFixture,
  valueOf,
  type K1Snapshot,
  type K1SshRequest,
} from "./k1-client";
import {
  compactLayout,
  compactRatios,
  contains,
  gap,
  hiddenInSimulator,
  isPanel,
  minimum,
  panel,
  panels,
  presets,
  remove,
  resizePosition,
  split,
  simulatorLayout,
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
const { open: showAppearance, setSimulator } = bindAppearance();

const element = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
watchDualSense(element("dualsense"));
const canvas = element("dock");
const viewport = element("canvas");
const picker = element<HTMLSelectElement>("layouts");
const adder = element<HTMLSelectElement>("add");
const demoButton = element<HTMLButtonElement>("demo");
const sources = element("connection");
const statusDetails = element("session-details");
statusDetails.textContent = element("state").textContent;
sources.addEventListener(
  "click",
  (event) => {
    if (
      (event.target as Element).closest(
        "#robot, #demo, #k1-simulator, #k1-ssh-connect",
      )
    ) {
      sources.hidePopover();
      element("source-toggle").focus();
    }
  },
  true,
);
for (const popover of [sources, statusDetails]) {
  popover.addEventListener("focusout", (event) => {
    if (
      event.relatedTarget instanceof Node &&
      !popover.contains(event.relatedTarget)
    )
      popover.hidePopover();
  });
  window.addEventListener("blur", () => popover.hidePopover());
}
const backup = element<HTMLDetailsElement>("backup");
document.addEventListener("pointerdown", (event) => {
  if (!backup.contains(event.target as Node)) backup.open = false;
});
backup.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    backup.open = false;
    backup.querySelector("summary")!.focus();
  }
});
backup.addEventListener("focusout", (event) => {
  if (
    event.relatedTarget instanceof Node &&
    !backup.contains(event.relatedTarget)
  )
    backup.open = false;
});
const freshWorkspace = (): Workspace => ({
  active: structuredClone(presets[0].tree),
  saved: [],
});
const workspacePersistence = createWorkspacePersistence();
let workspace = freshWorkspace();
let selection = "";
let outsideSimulator: { workspace: Workspace; selection: string } | undefined;
let editableField = false;
function setSimulatorWorkspace(active: boolean, editable: boolean) {
  if (active && !outsideSimulator) {
    outsideSimulator = { workspace, selection };
    editableField = editable;
    workspace = {
      ...workspace,
      active: simulatorLayout(structuredClone(workspace.active), editable),
    };
    delete workspace.compact;
    draw();
  } else if (!active && outsideSimulator) {
    ({ workspace, selection } = outsideSimulator);
    outsideSimulator = undefined;
    editableField = false;
    draw();
  }
}

function panelUnavailable(id: Panel): boolean {
  if (id === "simulator") return !editableField;
  return !!outsideSimulator && hiddenInSimulator.includes(id);
}
let demo = false;
let snapshot: K1Snapshot | null = null;
const liveBatteryHistory = new BatteryHistory();
const liveTemperatureHistory = new TemperatureHistory();
let liveLabel: string | null = null;
let liveEpoch = 0;
let liveTimer: number | undefined;
let sampleExpiry: number | undefined;
let sessionMessage = "";
const k1ControlViews = new WeakMap<
  HTMLElement,
  (snapshot: K1Snapshot | null) => void
>();
const liveK1Control = createLiveK1Control({
  target: () =>
    !demo &&
    snapshot?.connection.source === "stock_sdk" &&
    snapshot.connection.status === "connected" &&
    snapshot.profile?.canPrepareBridges
      ? snapshot.profile
      : undefined,
  panel: () => panelElements.get("k1control"),
  joystick: (kind) => panelElements.get(kind),
  cancelGestures: () => finishJoystickGestures(canvas),
  render: () => {
    const panel = panelElements.get("k1control");
    if (panel) k1ControlViews.get(panel)?.(snapshot);
  },
  confirm: confirmChange,
  credentials: askForMotionSsh,
});
const motorsView = new WeakMap<
  HTMLElement,
  (snapshot: K1Snapshot | null) => void
>();
let statusTab: StatusTab = "Joints";
let compactSource: Layout | null = null;
let compactTree: Layout | null = null;
function shouldCompact() {
  // Retain the original breakpoints for saved layouts. Give the space
  // formerly occupied by the rail to the panels only after choosing the grid.
  const rail =
    window.innerWidth > 940
      ? 152
      : Math.max(46, Math.min(116, window.innerWidth - 434));
  return (
    workspace.active !== null &&
    viewport.clientWidth > 0 &&
    minimum(workspace.active)[0] > viewport.clientWidth - rail - 15
  );
}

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
    outsideSimulator ||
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
    outsideSimulator ||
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
  if (outsideSimulator) {
    if (message) notice(message);
    return;
  }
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
    if (!isPanel(id) || panelUnavailable(id)) return;
    switchPage("dashboard");
    addPanel(id);
  } else if (action === "import" && !outsideSimulator) {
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

function offeredPanels(): Panel[] {
  return (Object.keys(panels) as Panel[]).filter(
    (id) => id !== "simulator" || editableField,
  );
}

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
      transient: !!outsideSimulator,
      panels: offeredPanels().map((id) => ({
        id,
        label: panels[id].title,
        opened: contains(workspace.active, id),
        unavailable: panelUnavailable(id),
      })),
      demo,
    },
    forceMenu,
  );
  for (const id of ["update", "delete"])
    element(id).hidden = !selection.startsWith("s:");
  for (const id of [
    "save",
    "update",
    "delete",
    "import",
    "repair-storage",
    "reload-workspace",
  ])
    element<HTMLButtonElement>(id).disabled = !!outsideSimulator;
  const missing = offeredPanels().filter(
    (id) => !contains(workspace.active, id),
  );
  adder.replaceChildren(
    new Option(missing.length ? "+ Добавить панель" : "Все панели открыты", ""),
  );
  adder.disabled = !missing.length;
  for (const id of missing) {
    const unavailable = panelUnavailable(id);
    const option = new Option((unavailable ? "× " : "") + panels[id].title, id);
    option.disabled = unavailable;
    adder.add(option);
  }
}

const profile = element<HTMLSelectElement>("k1-profile");
const profileForm = element<HTMLFormElement>("k1-profile-form");
const disconnect = element<HTMLButtonElement>("k1-stop");
let listedLabels = new Map<string, string>();
let bridgeProfiles = new Set<string>();
const sshConnect = element<HTMLButtonElement>("k1-ssh-connect");
const robotButton = element<HTMLButtonElement>("robot");
const sshDialog = element<HTMLDialogElement>("k1-ssh-dialog");
const sshForm = element<HTMLFormElement>("k1-ssh-form");
const sshUser = element<HTMLInputElement>("k1-ssh-user");
const sshPassword = element<HTMLInputElement>("k1-ssh-password");
const sshError = element("k1-ssh-error");
const sshWorking = element("k1-ssh-working");
const sshSubmit = element<HTMLButtonElement>("k1-ssh-submit");
const sshCancel = element<HTMLButtonElement>("k1-ssh-cancel");
let sshTarget: string | undefined;
let sshSwitchEpoch: number | undefined;
let motionSshResult: ((request?: K1SshRequest) => void) | undefined;
const robotList = element("k1-robots");
const newDialog = element<HTMLDialogElement>("k1-new-dialog");
const newForm = element<HTMLFormElement>("k1-new-form");
const newName = element<HTMLInputElement>("k1-new-name");
const newAddress = element<HTMLInputElement>("k1-new-address");
const newError = element("k1-new-error");
const newSubmit = element<HTMLButtonElement>("k1-new-submit");
const newCancel = element<HTMLButtonElement>("k1-new-cancel");
const newTab = element<HTMLButtonElement>("k1-tab-new");
const savedTab = element<HTMLButtonElement>("k1-tab-saved");
const savedForm = element<HTMLFormElement>("k1-saved-form");
const savedPicker = element<HTMLSelectElement>("k1-saved-profile");
const savedName = element<HTMLInputElement>("k1-saved-name");
const savedStatus = element("k1-saved-status");
const savedSave = element<HTMLButtonElement>("k1-saved-save");
const savedDelete = element<HTMLButtonElement>("k1-saved-delete");
const deleteWarning = element("k1-delete-warning");
let serialRead:
  | {
      id: string;
      epoch: number;
      pending: boolean;
      verified: boolean;
      retryAt: number;
    }
  | undefined;
let savedBusy = false;
let savedRobots: K1Profile[] = [];
let newTarget: string | undefined;
let newBusy = false;
function updateBridgeForm() {
  const id = profile.value;
  const connected =
    snapshot?.connection.status === "connected" && snapshot.profile?.id === id;
  sshConnect.hidden = !(
    connected &&
    snapshot?.stockPreviewAtMs !== undefined &&
    bridgeProfiles.has(id)
  );
  for (const button of robotList.querySelectorAll<HTMLButtonElement>(
    "[data-k1-profile-id]",
  )) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.k1ProfileId === id),
    );
    button.classList.toggle(
      "live",
      snapshot?.connection.status === "connected" &&
        snapshot.profile?.id === button.dataset.k1ProfileId,
    );
  }
}
function setProfileList(profiles: K1Profile[], selected: string) {
  const list = [
    ...new Map(profiles.map((profile) => [profile.id, profile])).values(),
  ];
  savedRobots = list;
  listedLabels = new Map(list.map(({ id, label }) => [id, label]));
  bridgeProfiles = new Set(
    list.filter((p) => p.canPrepareBridges).map(({ id }) => id),
  );
  const options = list.map(({ id, label }) => {
    const duplicate = list.some((p) => p.id !== id && p.label === label);
    return new Option(duplicate ? `${id} · ${label}` : label, id);
  });
  profile.replaceChildren(...options);
  if (list.some(({ id }) => id === selected)) profile.value = selected;
  robotList.replaceChildren(
    ...options.map((option) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.k1ProfileId = option.value;
      const robot = list.find(({ id }) => id === option.value)!;
      const number = document.createElement("span");
      number.className = "k1-robot-serial";
      number.textContent = robot.serialNumber ?? "Номер не прочитан";
      const name = document.createElement("small");
      name.textContent = option.text;
      button.title = robot.serialNumber
        ? `${robot.serialNumber} · ${option.text}`
        : option.text;
      button.append(number, name);
      return button;
    }),
  );
  updateBridgeForm();
}
robotList.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>(
    "[data-k1-profile-id]",
  );
  if (!button?.dataset.k1ProfileId || demoButton.disabled) return;
  profile.value = button.dataset.k1ProfileId;
  updateBridgeForm();
});
profile.addEventListener("change", updateBridgeForm);

function refreshSavedForm(prefer = savedPicker.value || profile.value) {
  savedPicker.replaceChildren(
    ...savedRobots.map(
      (p) =>
        new Option(
          p.serialNumber ? `${p.serialNumber} · ${p.label}` : p.label,
          p.id,
        ),
    ),
  );
  if (savedRobots.some((p) => p.id === prefer)) savedPicker.value = prefer;
  savedName.value =
    savedRobots.find((p) => p.id === savedPicker.value)?.label ?? "";
  savedPicker.disabled =
    savedName.disabled =
    savedSave.disabled =
    savedDelete.disabled =
      savedBusy || !savedPicker.value;
  deleteWarning.hidden = true;
}
function showRobotForm(saved: boolean) {
  if (newBusy || savedBusy) return;
  newForm.hidden = saved;
  savedForm.hidden = !saved;
  newTab.setAttribute("aria-pressed", String(!saved));
  savedTab.setAttribute("aria-pressed", String(saved));
  if (saved) {
    savedStatus.textContent = savedRobots.length
      ? ""
      : "Пока нет сохранённых роботов.";
    refreshSavedForm();
  }
}
newTab.addEventListener("click", () => showRobotForm(false));
savedTab.addEventListener("click", () => showRobotForm(true));
savedPicker.addEventListener("change", () => refreshSavedForm());
element("k1-saved-close").addEventListener("click", () => {
  if (!savedBusy) newDialog.close();
});
savedDelete.addEventListener("click", () => {
  deleteWarning.hidden = false;
});
element("k1-delete-no").addEventListener("click", () => {
  deleteWarning.hidden = true;
});
element("k1-delete-yes").addEventListener("click", async () => {
  const id = savedPicker.value;
  if (!id || savedBusy) return;
  savedBusy = true;
  refreshSavedForm(id);
  savedStatus.textContent = "Удаляю…";
  try {
    await removeK1Profile(id);
    if (snapshot?.profile?.id === id) {
      leaveDisplayedSource();
      sessionStatus("Нет подключения.");
    }
    setProfileList(
      savedRobots.filter((robot) => robot.id !== id),
      profile.value,
    );
    profileForm.hidden = !savedRobots.length;
    refreshSavedForm();
    savedStatus.textContent = "Робот удалён из списка.";
  } catch (error) {
    savedStatus.textContent = k1ErrorText(error);
  } finally {
    savedBusy = false;
    refreshSavedForm();
  }
});
savedForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = savedPicker.value;
  const label = savedName.value;
  if (!id || savedBusy) return;
  savedBusy = true;
  refreshSavedForm(id);
  savedStatus.textContent = "Сохраняю…";
  try {
    const next = await renameK1Profile(id, label);
    setProfileList(
      savedRobots.map((robot) => (robot.id === id ? next : robot)),
      profile.value,
    );
    savedStatus.textContent = "Имя сохранено.";
  } catch (error) {
    savedStatus.textContent = k1ErrorText(error);
  } finally {
    savedBusy = false;
    refreshSavedForm(id);
  }
});
const serialMismatchMessage =
  "По этому адресу отвечает K1 с другим серийным номером. Подключение прекращено.";
function loadSerial(id: string) {
  if (!savedRobots.some((p) => p.id === id && p.canPrepareBridges)) return;
  if (serialRead?.id !== id || serialRead.epoch !== liveEpoch)
    serialRead = {
      id,
      epoch: liveEpoch,
      pending: false,
      verified: false,
      retryAt: 0,
    };
  const attempt = serialRead;
  if (
    attempt.pending ||
    attempt.verified ||
    attempt.retryAt > performance.now()
  )
    return;
  attempt.pending = true;
  const stillCurrent = () =>
    serialRead === attempt &&
    attempt.epoch === liveEpoch &&
    snapshot?.profile?.id === id &&
    savedRobots.some((p) => p.id === id);
  void readK1Serial(id)
    .then((result) => {
      if (!stillCurrent()) return;
      if (result?.status === "deferred") return; // Retry during the next live poll.
      if (result?.status === "mismatch") {
        // The native side disconnected only the matching generation.
        leaveDisplayedSource();
        sessionStatus(serialMismatchMessage);
        settleNewRobot(id, false, serialMismatchMessage);
        notice(serialMismatchMessage);
        return;
      }
      if (result?.status !== "verified") {
        attempt.retryAt = performance.now() + 5_000;
        return;
      }
      attempt.verified = true;
      setProfileList(
        savedRobots.map((p) =>
          p.id === id ? { ...p, serialNumber: result.serial } : p,
        ),
        profile.value,
      );
    })
    .catch((error) => {
      if (!stillCurrent()) return;
      attempt.retryAt = performance.now() + 5_000;
      if (typeof error === "string") notice(error);
    })
    .finally(() => {
      attempt.pending = false;
    });
}
function setNewBusy(busy: boolean) {
  newBusy = busy;
  newForm.setAttribute("aria-busy", String(busy));
  newTab.disabled = savedTab.disabled = busy;
  newSubmit.disabled = newCancel.disabled = busy;
  newName.disabled = newAddress.disabled = busy || !!newTarget;
  newSubmit.textContent = busy
    ? "Подключаюсь…"
    : newTarget
      ? "Повторить подключение"
      : "Добавить и подключить";
}
function settleNewRobot(
  id: string,
  success: boolean,
  message = "K1 не ответил. Профиль сохранён.",
) {
  if (!newDialog.open || newTarget !== id) return;
  setNewBusy(false);
  if (success) newDialog.close();
  else newError.textContent = message;
}
function showNewRobotDialog() {
  if (demoButton.disabled || newDialog.open || simulator.managed) return;
  newTarget = undefined;
  showRobotForm(false);
  newError.textContent = "";
  newName.value = "Booster K1";
  newAddress.value = "";
  setNewBusy(false);
  newDialog.showModal();
  newAddress.focus();
}
robotButton.addEventListener("click", showNewRobotDialog);
newDialog.addEventListener("cancel", (event) => {
  if (newBusy || savedBusy) event.preventDefault();
});
newCancel.addEventListener("click", () => {
  if (!newBusy) newDialog.close();
});
newDialog.addEventListener("close", () => {
  newTarget = undefined;
});
newForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (newBusy) return;
  newError.textContent = "";
  const label = newName.value;
  const address = newAddress.value;
  setNewBusy(true);
  try {
    if (!newTarget) {
      const added = await addK1Profile(label, address);
      newTarget = added.id;
      setProfileList([...savedRobots, added], added.id);
      profileForm.hidden = false;
    }
    await startK1(newTarget);
  } catch (error) {
    setNewBusy(false);
    newError.textContent = k1ErrorText(error);
  }
});
function updateConnectBusy(busy: boolean) {
  demoButton.disabled =
    profile.disabled =
    sshConnect.disabled =
    robotButton.disabled =
      busy;
  const direct = profileForm.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )!;
  direct.disabled = busy;
  sshForm.setAttribute("aria-busy", String(busy));
  sshWorking.hidden = !busy;
  sshUser.disabled =
    sshPassword.disabled =
    sshSubmit.disabled =
    sshCancel.disabled =
      busy;
  sshConnect.textContent = busy ? "Подключаюсь…" : "Подключиться по SSH";
}
function askForSsh(id: string, username: string, message: string) {
  sshTarget = id;
  sshUser.value = username;
  sshPassword.value = "";
  sshError.textContent = message;
  element("k1-ssh-target").textContent = listedLabels.get(id) ?? id;
  if (!sshDialog.open) sshDialog.showModal();
}
function askForMotionSsh(id: string, username: string, message: string) {
  if (sshDialog.open || demoButton.disabled) return Promise.resolve(undefined);
  return new Promise<K1SshRequest | undefined>((resolve) => {
    motionSshResult = resolve;
    askForSsh(id, username, message);
  });
}
sshDialog.addEventListener("cancel", (event) => {
  if (demoButton.disabled) event.preventDefault();
});
sshDialog.addEventListener("close", () => {
  sshTarget = undefined;
  sshPassword.value = "";
  const resolve = motionSshResult;
  motionSshResult = undefined;
  resolve?.();
});
sshCancel.addEventListener("click", () => {
  if (!demoButton.disabled) sshDialog.close();
});

async function loadK1Profiles(): Promise<void> {
  if (liveLabel) return;
  const hint = element("k1-profile-message");
  const previously = profile.value;
  const epoch = liveEpoch;
  try {
    const list = await availableK1Profiles();
    if (epoch !== liveEpoch) return;
    setProfileList(list?.profiles ?? [], previously);
    profileForm.hidden = !list?.readerAvailable || !list.profiles.length;
    if (
      sessionMessage &&
      (demoButton.disabled || !disconnect.hidden || demo || simulator.managed)
    )
      return;
    hint.textContent = !list
      ? "Подключение доступно только в настольном приложении."
      : !list.readerAvailable
        ? "В этой сборке нет подписчика K1."
        : !list.profiles.length
          ? "Пока нет сохранённых роботов."
          : "";
  } catch (error) {
    if (epoch !== liveEpoch) return;
    profileForm.hidden = true;
    if (
      sessionMessage &&
      (demoButton.disabled || !disconnect.hidden || demo || simulator.managed)
    )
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

const simCamera = new SimulatorCameraFeed({
  visible: () =>
    !document.hidden &&
    !element("dashboard").hidden &&
    canvas.contains(panelElements.get("camera") ?? null),
  accepts: (player) => simulator.acceptsTelemetry(player),
  render: paintLiveCamera,
});
document.addEventListener("visibilitychange", simCamera.refresh);
window.addEventListener("pagehide", () => simCamera.update(undefined));

function paintLiveCamera(view: SimulatorCameraView | null): void {
  renderLiveCamera(panelElements.get("camera"), snapshot, view);
  for (const preview of document.querySelectorAll<HTMLElement>(
    "[data-camera-preview]",
  ))
    renderLiveCamera(preview, snapshot, view);
}

function cancelLivePoll(): void {
  liveBatteryHistory.reset();
  liveTemperatureHistory.reset();
  repaintHistory("battery");
  repaintHistory("temperatures");
  liveEpoch++;
  simCamera.update(undefined);
  serialRead = undefined;
  clearTimeout(liveTimer);
  clearTimeout(sampleExpiry);
  liveLabel = null;
  disconnect.hidden = true;
}

function applyLive(next: K1Snapshot | null): void {
  const simulated =
    next?.connection.source === "simulator" && next.profile === undefined;
  if (next && simulated && !simulator.acceptsTelemetry(next.simulatorPlayer)) {
    const unavailable = {
      status: "unavailable",
      reason: "waiting_for_simulator_player",
    } as const;
    next = {
      ...next,
      camera: unavailable,
      joints: unavailable,
      head: { feedback: unavailable },
      imu: unavailable,
      odometry: unavailable,
      battery: unavailable,
      temperatures: unavailable,
    };
  }
  snapshot = next;
  liveK1Control.update();
  const control = panelElements.get("k1control");
  if (control) k1ControlViews.get(control)?.(next);
  syncAudioPanel();
  simCamera.update(next?.simulatorCameraSession, next?.simulatorPlayer);
  simulator.telemetry(
    !!next &&
      simulated &&
      (next.connection.status === "connected" ||
        (next.connection.status === "connecting" && !!next.simulatorPlayer)),
  );
  updateBridgeForm();
  updateDemoSource();
  const now = Date.now();
  liveBatteryHistory.update(next, now);
  liveTemperatureHistory.update(next, now);
  repaintHistory("battery");
  repaintHistory("temperatures");
  paintLiveCamera(simCamera.view);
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
  const state = element("state");
  state.title = message;
  state.dataset.mode = demo
    ? "demo"
    : (snapshot?.connection.status ?? "offline");
  statusDetails.textContent = demo
    ? (snapshot ? "Демо Rust" : "Веб-превью") +
      " · команды отключены" +
      (valueOf(snapshot?.battery)
        ? " · заряд " + valueOf(snapshot?.battery)?.percent + "%"
        : "")
    : message;
  demoButton.hidden = demo;
  disconnect.textContent = demo ? "Выйти из демо" : "Отключиться";
}

function leaveDisplayedSource(): void {
  cancelLivePoll();
  const wasDemo = demo;
  demo = false;
  demoButton.setAttribute("aria-pressed", "false");
  if (wasDemo) {
    disposeAudioPanel();
    panelElements.clear();
    snapshot = null;
    draw();
  } else applyLive(null);
}

function uncertain(message: string): void {
  clearTimeout(sampleExpiry);
  applyLive(null);
  sessionStatus(message);
  element("state").dataset.mode = "error";
  if (newTarget) settleNewRobot(newTarget, false, message);
  // Only external readers can be disconnected independently. A managed
  // simulator owns both Docker and its reader, including failed stops.
  disconnect.hidden = simulator.managed;
  simulator.lost(message);
}

function showLiveStatus(next: K1Snapshot): void {
  const status = next.connection.status;
  if (next.connection.source === "simulator") {
    const reason = next.connection.reason;
    sessionStatus(
      status === "connected"
        ? simulator.managed
          ? "Симулятор K1 · локальный стенд"
          : "Симулятор K1 · только чтение"
        : status === "connecting"
          ? "Ожидаем данные симулятора…"
          : reason === "target_identity_unverified"
            ? "Симулятор не подтверждён: проверь источник на порту 8765."
            : reason === "sdk_reader_start_failed"
              ? simulator.managed
                ? "Симулятор не передаёт данные."
                : "Симулятор недоступен. Запусти make sim-camera и подключись снова."
              : "Поток симулятора прерван. Подключись снова.",
    );
    return;
  }
  const charge = valueOf(next.battery)?.percent;
  const reasons: Record<string, string> = {
    target_identity_unverified: "Источник K1 не подтверждён",
    serial_mismatch: serialMismatchMessage,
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
        (charge === undefined ? "" : ` · заряд ${charge}%`) +
        (next.profile &&
        bridgeProfiles.has(next.profile.id) &&
        !(serialRead?.id === next.profile.id && serialRead.verified)
          ? " · серийный номер не подтверждён"
          : "")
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

// A simulator has no hardware ID, including when a saved robot happens
// to be named “Симулятор”. Never infer the source from a display label.
function publishLive(
  next: K1Snapshot,
  epoch: number,
  id: string | null,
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
      if (id !== null) settleNewRobot(id, false);
      else simulator.lost(sessionMessage);
    }
    return false;
  }
  if (id === null) {
    if (next.connection.source !== "simulator" || next.profile !== undefined) {
      uncertain("Источник симулятора не подтверждён. Показания скрыты.");
      return false;
    }
    liveLabel = label;
  } else {
    if (next.connection.source !== "stock_sdk" || next.profile?.id !== id) {
      uncertain("Источник K1 не подтверждён. Показания скрыты.");
      return false;
    }
    // Prefer the authority actually used to start the reader, not an old profile list.
    liveLabel =
      next.profile.label === listedLabels.get(id)
        ? label
        : id + " · " + next.profile.label;
  }
  disconnect.hidden = simulator.managed;
  if (next.connection.status === "connecting") {
    applyLive(id === null && next.simulatorPlayer ? next : null);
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
  if (snapshot?.profile?.id === id) {
    settleNewRobot(id, true);
    loadSerial(id);
  }
  return true;
}

async function pollLive(
  epoch: number,
  id: string | null,
  label: string,
): Promise<void> {
  if (epoch !== liveEpoch) return;
  try {
    const next = await currentK1Snapshot();
    if (epoch !== liveEpoch) return;
    // While SSH prepares/replaces the reader, do not call a transient
    // change of source an outage of the previous profile.
    if (
      (sshSwitchEpoch === epoch &&
        (next.profile?.id !== id ||
          !["connecting", "connected"].includes(next.connection.status))) ||
      publishLive(next, epoch, id, label)
    ) {
      liveTimer = window.setTimeout(
        () => void pollLive(epoch, id, label),
        pollIntervalMs,
      );
    }
  } catch {
    if (epoch !== liveEpoch) return;
    if (sshSwitchEpoch === epoch) {
      liveTimer = window.setTimeout(
        () => void pollLive(epoch, id, label),
        pollIntervalMs,
      );
      return;
    }
    uncertain("Нет свежих данных K1");
    notice("Не удалось получить состояние K1. Отключись перед новой попыткой.");
  }
}

function k1ErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  )
    return error.message;
  return "Не удалось подключиться к K1.";
}

async function startK1(id: string | null, ssh?: K1SshRequest) {
  if (
    id === "" ||
    demoButton.disabled ||
    (id === null && ssh) ||
    (id !== null && simulator.managed)
  )
    return;
  const label =
    id === null ? "Симулятор K1" : (profile.selectedOptions[0]?.text ?? id);
  const previous = ssh && liveLabel && snapshot?.profile;
  if (!previous) leaveDisplayedSource();
  let epoch = liveEpoch;
  if (previous) sshSwitchEpoch = epoch;
  else
    sessionStatus(
      id === null
        ? "Ожидаем данные симулятора…"
        : ssh
          ? "Подключаюсь к K1 по SSH…"
          : "Ожидаем данные выбранного K1…",
    );
  if (sshDialog.open) sshError.textContent = "";
  if (newTarget === id) setNewBusy(true);
  updateConnectBusy(true);
  try {
    const next =
      id === null ? await connectSimulator() : await connectK1Profile(id, ssh);
    if (epoch !== liveEpoch) return;
    if (
      ssh &&
      (next.connection.status !== "connected" ||
        next.stockPreviewAtMs !== undefined)
    )
      throw new Error("Свежая телеметрия от ROS-моста ещё не поступила.");
    if (previous) {
      leaveDisplayedSource();
      epoch = liveEpoch;
    }
    if (publishLive(next, epoch, id, label)) {
      if (sshDialog.open) sshDialog.close();
      if (next.credentialWarning) notice(next.credentialWarning);
      liveTimer = window.setTimeout(
        () => void pollLive(epoch, id, label),
        pollIntervalMs,
      );
    }
  } catch (error) {
    if (epoch !== liveEpoch) return;
    if (id === null) {
      uncertain("Не удалось подключиться к симулятору.");
      return;
    }
    const message = k1ErrorText(error);
    let unchanged = false;
    if (previous) {
      // Authentication errors happen before replacement, but an error waiting
      // for fresh bridge data can happen after it. Use the actual reader state.
      try {
        const current = await currentK1Snapshot();
        if (epoch !== liveEpoch) return;
        unchanged =
          current.profile?.id === previous.id &&
          current.connection.source === "stock_sdk" &&
          ["connected", "connecting"].includes(current.connection.status);
        if (!unchanged) {
          leaveDisplayedSource();
          if (current.connection.status === "disconnected")
            showLiveStatus(current);
          else uncertain("Не удалось подтвердить подключение K1");
        }
      } catch {
        if (epoch !== liveEpoch) return;
        leaveDisplayedSource();
        uncertain("Не удалось подтвердить состояние K1");
      }
    }
    if (
      ssh &&
      error &&
      typeof error === "object" &&
      "kind" in error &&
      error.kind === "credentials"
    ) {
      const username =
        "username" in error && typeof error.username === "string"
          ? error.username
          : "booster";
      askForSsh(id, username, message);
      if (!previous) sessionStatus("Нужны данные входа SSH");
    } else if (sshDialog.open) {
      sshError.textContent = message;
      if (!previous) sessionStatus("Нет подключения по SSH");
    } else if (unchanged) {
      notice(message);
    } else {
      uncertain("Подключение K1 не подтверждено. Проверь адрес и сеть.");
      statusDetails.append(document.createElement("hr"), message);
      notice("Подробности ошибки доступны в строке источника.");
    }
  } finally {
    sshSwitchEpoch = undefined;
    updateConnectBusy(false);
    if (sshDialog.open) sshPassword.focus();
    if (!newBusy) updateBridgeForm();
  }
}

profileForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sources.hidePopover();
  element("source-toggle").focus();
  void startK1(profile.value);
});
sshConnect.addEventListener(
  "click",
  () => void startK1(profile.value, { kind: "saved" }),
);
sshForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!sshTarget || demoButton.disabled || !sshPassword.value) return;
  const request: K1SshRequest = {
    kind: "password",
    username: sshUser.value.trim(),
    password: sshPassword.value,
  };
  sshPassword.value = "";
  if (motionSshResult) {
    const resolve = motionSshResult;
    motionSshResult = undefined;
    sshDialog.close();
    resolve(request);
    return;
  }
  void startK1(sshTarget, request);
});

const simulator = bindSimulator({
  available: canUseSimulator(),
  busy: () => demoButton.disabled,
  demo: () => demo,
  exitDemo: () => setDemo(false),
  idle: () => !demo && disconnect.hidden && !liveLabel,
  connect: () => startK1(null),
  clear: leaveDisplayedSource,
  refreshTelemetry: () => applyLive(snapshot),
  demoSourceChanged: () => queueMicrotask(updateDemoSource),
  status: sessionStatus,
  palette: setSimulator,
  dashboard: () => switchPage("dashboard"),
  workspace: setSimulatorWorkspace,
});

const demoRepository = bindDemoPanel(() => simulator.demoTarget());
function updateDemoSource() {
  const simulated =
    snapshot?.connection.source === "simulator" && !snapshot.profile;
  if (simulated || simulator.demoSession !== null) {
    demoRepository.setSource({
      kind: "sim",
      session: simulator.demoSession,
      playerId: simulator.demoPlayer ?? snapshot?.simulatorPlayer?.id,
      ...simulator.demoWorldIdentity,
    });
  } else if (
    snapshot?.profile &&
    ["connected", "connecting"].includes(snapshot.connection.status)
  ) {
    demoRepository.setSource({ kind: "robot", ...snapshot.profile });
  } else {
    demoRepository.setSource({ kind: "offline" });
  }
}

disconnect.addEventListener("click", () => void setDemo(false));

function switchPage(page: string): void {
  cancelDockDrag?.();
  if (page === "connection") {
    showNewRobotDialog();
    return;
  }
  if (page === "behavior-map") bindBehaviorMap(element(page));
  for (const id of ["dashboard", "behavior-map"])
    element(id).hidden = id !== page;
  liveK1Control.update();
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-page]",
  )) {
    button.setAttribute(
      "aria-current",
      button.dataset.page === page ? "page" : "false",
    );
  }
  simulator.refreshField();
  simCamera.refresh();
}

async function setDemo(on: boolean): Promise<void> {
  if (demoButton.disabled || simulator.managed) return;
  demoButton.disabled = true;
  leaveDisplayedSource();
  sessionStatus(on ? "Открываем демо…" : "Отключаемся…");
  try {
    const next = await switchFixture(on);
    cancelDockDrag?.();
    snapshot = on ? next : null;
    demo = on;
    disconnect.hidden = !on;
    disposeAudioPanel();
    panelElements.clear();
    updateDemoSource();
    demoButton.setAttribute("aria-pressed", String(on));
    const charge = valueOf(snapshot?.battery)?.percent;
    sessionStatus(
      on
        ? snapshot
          ? "Демо · " +
            (charge === undefined
              ? "нет данных заряда"
              : "заряд " + charge + "%")
          : "Демо · веб-превью"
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
  const autoScroll = dockAutoScroll(viewport, view);
  let trackedScrollTop = viewport.scrollTop;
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
    autoScroll.stop();
    viewport.removeEventListener("scroll", syncDockScroll);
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
  const syncDockScroll = () => {
    const top = viewport.scrollTop;
    const delta = top - trackedScrollTop;
    trackedScrollTop = top;
    if (!delta || !ghost || outside(lastX, lastY)) return;
    // The pointer is stationary, but visible panel boundaries pass under it.
    // Reuse the same painted-rail hit test as an equivalent pointer movement.
    const from = Math.max(view.top, Math.min(view.bottom - 1, lastY - delta));
    const plan = rails?.crossed(lastX, from, lastX, lastY);
    if (plan) shift(plan);
  };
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
    autoScroll.move(x, y);
  };
  const cancel = (event: PointerEvent) => {
    if (event.pointerId === pointer) abort();
  };
  const finish = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    syncDockScroll();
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
  viewport.addEventListener("scroll", syncDockScroll, { passive: true });
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", finish);
  canvas.addEventListener("pointercancel", cancel);
  canvas.addEventListener("lostpointercapture", cancel);
}

function currentAudioRobot() {
  const target = snapshot?.profile;
  if (
    demo ||
    snapshot?.connection.source !== "stock_sdk" ||
    snapshot.connection.status !== "connected" ||
    !target
  )
    return null;
  return { id: target.id, label: target.label, epoch: liveEpoch };
}

type AudioRobot = NonNullable<ReturnType<typeof currentAudioRobot>>;
let audioView: ReturnType<typeof mountAudioPanel> | undefined;
let audioCredentials:
  | { dialog: HTMLDialogElement; target: AudioRobot; operationId?: string }
  | undefined;

function sameAudioRobot(target: AudioRobot): boolean {
  const next = currentAudioRobot();
  return next?.id === target.id && next.epoch === target.epoch;
}
function syncAudioPanel() {
  const target = currentAudioRobot();
  if (audioCredentials && !sameAudioRobot(audioCredentials.target))
    audioCredentials.dialog.close();
  audioView?.setConnected(
    !!target,
    target ? target.id + ":" + target.epoch : undefined,
  );
}

async function invokeAudio(action: AudioAction, operationId?: string) {
  const target = currentAudioRobot();
  if (!target)
    throw { kind: "connection", message: "Подключи физического Booster K1." };
  const state = await invoke<AudioState>("k1_audio", {
    robotId: target.id,
    action,
    ...(operationId ? { operationId } : {}),
  });
  if (!sameAudioRobot(target))
    throw { kind: "connection", message: "Подключение K1 изменилось." };
  return state;
}

function requestAudioCredentials(
  action: AudioAction,
  cause: unknown,
  operationId?: string,
): Promise<AudioState> {
  const target = currentAudioRobot();
  if (
    (action.type !== "install" &&
      action.type !== "connect" &&
      action.type !== "update") ||
    !target ||
    document.querySelector("dialog[open]")
  )
    return Promise.reject(cause);
  const credentials = cause as { username?: string; message?: string };
  return new Promise((resolve, reject) => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "SSH для модуля звуков");
    const install = action.type === "install" || action.type === "update";
    const submitLabel =
      action.type === "update"
        ? "Обновить"
        : install
          ? "Установить"
          : "Подключиться";
    dialog.innerHTML = `<form>
      <h2>SSH для модуля звуков</h2><p data-target></p>
      <label>Имя пользователя <input name="username" autocomplete="username" required maxlength="32"></label>
      <label>Пароль <input type="password" name="password" autocomplete="current-password" maxlength="256" required></label>
      <p role="alert"></p>
      <p data-audio-ssh-progress role="status" hidden></p>
      <div><button type="button" data-cancel>Отмена</button><button type="submit" class="primary">${submitLabel}</button></div>
    </form>`;
    const form = dialog.querySelector("form")!;
    const user = form.querySelector<HTMLInputElement>('[name="username"]')!;
    const password = form.querySelector<HTMLInputElement>('[name="password"]')!;
    const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    const cancel = form.querySelector<HTMLButtonElement>("[data-cancel]")!;
    const error = form.querySelector<HTMLElement>('[role="alert"]')!;
    dialog.querySelector("[data-target]")!.textContent = target.label;
    user.value = credentials.username || "booster";
    error.textContent = credentials.message ?? "";
    let accepted = false;
    audioCredentials = { dialog, target, operationId };
    dialog.addEventListener(
      "close",
      () => {
        password.value = "";
        if (audioCredentials?.dialog === dialog) audioCredentials = undefined;
        dialog.remove();
        if (!accepted) reject(new Error("Установка отменена."));
      },
      { once: true },
    );
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", (event) => {
      if (submit.disabled) event.preventDefault();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submit.disabled || !sameAudioRobot(target)) return;
      const ssh = {
        kind: "password",
        username: user.value.trim(),
        password: password.value,
      };
      password.value = "";
      submit.disabled =
        cancel.disabled =
        user.disabled =
        password.disabled =
          true;
      submit.textContent = install ? "Устанавливаю…" : "Подключаюсь…";
      error.textContent = "";
      const progress = dialog.querySelector<HTMLElement>(
        "[data-audio-ssh-progress]",
      )!;
      progress.hidden = !operationId;
      progress.textContent = operationId ? "Подготовка…" : "";
      void invoke<AudioState>("k1_audio", {
        robotId: target.id,
        action,
        ssh,
        ...(operationId ? { operationId } : {}),
      })
        .then((state) => {
          if (!dialog.open || !sameAudioRobot(target)) return;
          accepted = true;
          resolve(state);
          dialog.close();
        })
        .catch((failure: unknown) => {
          if (!dialog.open || !sameAudioRobot(target)) return;
          if (
            !install &&
            typeof failure === "object" &&
            failure &&
            "kind" in failure &&
            (failure.kind === "not_installed" ||
              failure.kind === "version_mismatch")
          ) {
            accepted = true;
            reject(failure);
            dialog.close();
            return;
          }
          error.textContent =
            typeof failure === "object" && failure && "message" in failure
              ? String(failure.message)
              : "Не удалось подключиться к аудиомодулю.";
          progress.hidden = true;
          password.focus();
        })
        .finally(() => {
          submit.disabled =
            cancel.disabled =
            user.disabled =
            password.disabled =
              false;
          submit.textContent = submitLabel;
          if (dialog.open) password.focus();
        });
    });
    document.body.append(dialog);
    dialog.showModal();
    password.focus();
  });
}

let audioProgressUnlisten: (() => void) | undefined;
function disposeAudioPanel() {
  audioProgressUnlisten?.();
  audioProgressUnlisten = undefined;
  audioCredentials?.dialog.close();
  audioView?.dispose();
  audioView = undefined;
}

function renderPanel(id: Panel): HTMLElement {
  const existing = panelElements.get(id);
  if (existing) return existing;
  const { card, handle, close } = createPanelFrame(
    id,
    panels[id].title,
    panelContent(id, demo, statusTab, snapshot),
  );
  if (id === "simulator")
    card.querySelector(".panel-content")!.append(simulator.panel);
  if (id === "robocup")
    card.querySelector(".panel-content")!.append(demoRepository.view);
  if (id === "audio") {
    disposeAudioPanel();
    audioView = mountAudioPanel(
      card.querySelector<HTMLElement>(".panel-content")!,
      {
        invoke: invokeAudio,
        requestCredentials: requestAudioCredentials,
      },
    );
    const mounted = audioView;
    void listen<AudioProgress & { robotId: string }>(
      "k1-audio-progress",
      ({ payload }) => {
        if (
          audioView === mounted &&
          currentAudioRobot()?.id === payload.robotId
        )
          mounted.setProgress(payload);
        const prompt = audioCredentials;
        if (
          prompt?.dialog.open &&
          prompt.operationId === payload.operationId &&
          prompt.target.id === payload.robotId &&
          sameAudioRobot(prompt.target)
        ) {
          const label = prompt.dialog.querySelector<HTMLElement>(
            "[data-audio-ssh-progress]",
          );
          if (label) {
            label.hidden = false;
            const stage =
              payload.stage === "finishing"
                ? "Проверка и сохранение…"
                : payload.stage === "uploading"
                  ? "Передача…"
                  : "Подготовка…";
            label.textContent =
              payload.total > 0
                ? `${stage} ${payload.received.toLocaleString("ru-RU")} / ${payload.total.toLocaleString("ru-RU")} байт`
                : stage;
          }
        }
      },
    )
      .then((unlisten) => {
        if (audioView !== mounted) unlisten();
        else audioProgressUnlisten = unlisten;
      })
      .catch(() => undefined);
    syncAudioPanel();
  }
  if (id === "camera") renderLiveCamera(card, snapshot, simCamera.view);
  if (id === "k1control") {
    const update = bindK1Control(
      card.querySelector<HTMLElement>("[data-k1-control]")!,
      demo,
      () => simulator.bodyModeSession(),
      liveK1Control,
    );
    k1ControlViews.set(card, update);
    update(snapshot);
  }
  if (id === "motors")
    motorsView.set(
      card,
      bindMotors(card.querySelector<HTMLElement>(".mi")!, demo, snapshot),
    );
  bindJoystick(card, () => {
    if (liveK1Control.active()) {
      const state = liveK1Control.status();
      if (id === "motion" && !state?.walk)
        notice("Ходьба недоступна в текущем состоянии K1.");
      if (id === "head" && !state?.head)
        notice("Управление головой недоступно в текущем состоянии K1.");
      return;
    }
    if (
      !demo &&
      snapshot?.connection.status === "connected" &&
      snapshot.profile
    )
      notice("Джойстик работает только на экране. Команда K1 не отправлена.");
  });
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
    disposeAudioPanel();
    panelElements.clear();
    liveK1Control.update();
    canvas.style.minWidth = "";
    canvas.style.minHeight = "";
    canvas.textContent =
      "Нет открытых панелей. Добавь панель или выбери готовую раскладку.";
    simulator.refreshField();
    simCamera.refresh();
    return;
  }
  if (compact && compactSource !== workspace.active) {
    compactSource = workspace.active;
    compactTree = compactLayout(workspace.active, workspace.compact);
  }
  const visible = compact && compactTree ? compactTree : workspace.active;
  mountDockLayout(visible, compact);
  updateDemoSource();
  for (const [id, card] of panelElements) {
    if (!canvas.contains(card)) {
      if (id === "audio") disposeAudioPanel();
      panelElements.delete(id);
    }
  }
  liveK1Control.update();
  simulator.refreshField();
  simCamera.refresh();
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
  return [
    ...root.querySelectorAll<HTMLElement>(
      ".table-scroll, .robocup-panel, .robocup-commits",
    ),
  ].map((el) => [el, el.scrollTop, el.scrollLeft] as const);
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
    const selectedTree = structuredClone(source.tree);
    workspace.active = outsideSimulator
      ? simulatorLayout(selectedTree, contains(workspace.active, "simulator"))
      : selectedTree;
    workspace.compact =
      kind === "s" && !outsideSimulator
        ? workspace.saved[Number(index)]?.compact?.slice()
        : undefined;
    draw();
    persist("Раскладка открыта");
  }
}
picker.addEventListener("change", () => selectLayout(picker.value));
function addPanel(id: Panel): void {
  if (panelUnavailable(id) || contains(workspace.active, id)) return;
  const next = panel(id);
  delete workspace.compact;
  workspace.active = workspace.active
    ? split(id === "simulator" ? "row" : "column", 0.7, workspace.active, next)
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
  writeExport(serialize(outsideSimulator?.workspace ?? workspace)),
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
  if (outsideSimulator) return;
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
    if (outsideSimulator) return;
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
void loadK1Profiles();
demoButton.addEventListener("click", () => {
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
