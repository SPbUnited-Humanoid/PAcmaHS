import { invoke } from "@tauri-apps/api/core";
import { switchFixture } from "../k1-client";
import {
  mountSimField,
  type SimFieldHandle,
  type WorldSnapshot,
} from "../sim-field";
import type { DemoTarget } from "./demo-panel";
import type { MatchConfig, SimulatorPlayer } from "../sim-match";
import "./sim-mode.css";

const buildStages = {
  docker: "Проверяем Docker…",
  baseImage: "Скачиваем базовый образ",
  systemPackages: "Готовим системные пакеты",
  buildPackages: "Готовим зависимости сборки",
  engine: "Скачиваем MuJoCo",
  model: "Скачиваем модель K1",
  weights: "Скачиваем веса контроллера",
  compiling: "Собираем симулятор…",
  saving: "Сохраняем образ Docker…",
  launching: "Запускаем симулятор…",
} as const;

type BuildProgress = {
  stage: keyof typeof buildStages;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  percent?: number | null;
  overallDownloadedBytes?: number;
  overallTotalBytes?: number;
};

// A weighted estimate of preparation, not a byte total or a time estimate.
// A cached or unmetered stage may move straight to the next range.
const overallRanges = {
  docker: [0, 2],
  baseImage: [2, 20],
  systemPackages: [20, 39],
  buildPackages: [39, 67],
  engine: [67, 76],
  model: [76, 82],
  weights: [82, 85],
  compiling: [85, 95],
  saving: [95, 99],
  launching: [99, 99],
} as const satisfies Record<BuildProgress["stage"], readonly [number, number]>;

const mb = new Intl.NumberFormat("ru", { maximumFractionDigits: 1 });
function downloadSize(bytes: number) {
  return `${mb.format(bytes / 1_000_000)} МБ`;
}

type Status = {
  phase: "stopped" | "starting" | "running" | "stopping" | "error";
  message?: string | null;
  needsBuild?: boolean;
  buildProgress?: BuildProgress | null;
  sessionId?: string | null;
};

type Session = {
  available: boolean;
  busy(): boolean;
  idle(): boolean;
  demo(): boolean;
  exitDemo(): Promise<void>;
  connect(): Promise<void>;
  clear(): void;
  refreshTelemetry(): void;
  demoSourceChanged(): void;
  status(message: string): void;
  palette(active: boolean): void;
  dashboard(): void;
  workspace(active: boolean, editable: boolean): void;
};

function errorText(error: unknown) {
  return typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "Нет ответа от службы симулятора.";
}

async function waitFor<T>(work: Promise<T>, timeout: number): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () =>
            reject(new Error("Телеметрия не подтвердила отключение вовремя.")),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const formats = [
  { title: "Один", total: 1, choices: [{ format: "solo", working: "one" }] },
  {
    title: "1 на 1",
    total: 2,
    choices: [
      { format: "duel", working: "one" },
      { format: "duel", working: "all" },
    ],
  },
  {
    title: "3 на 3",
    total: 6,
    choices: [
      { format: "teams", working: "one" },
      { format: "teams", working: "team" },
      { format: "teams", working: "all" },
    ],
  },
] as const satisfies readonly {
  title: string;
  total: number;
  choices: readonly MatchConfig[];
}[];

function bindMatchPicker(dialog: HTMLDialogElement) {
  const formatGroup = dialog.querySelector<HTMLElement>("#sim-formats")!;
  const workerGroup = dialog.querySelector<HTMLElement>("#sim-workers")!;
  const count = dialog.querySelector<HTMLOutputElement>("#sim-worker-count")!;
  let selected: MatchConfig = formats[0].choices[0];

  function buttons<T>(
    group: HTMLElement,
    values: readonly T[],
    label: (value: T) => string,
    select: (value: T) => void,
  ) {
    const choices = values.map((value, i) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label(value);
      button.setAttribute("aria-pressed", String(i === 0));
      button.addEventListener("click", () => {
        if (button.getAttribute("aria-pressed") === "true") return;
        for (const other of choices)
          other.setAttribute("aria-pressed", String(other === button));
        select(value);
      });
      return button;
    });
    group.replaceChildren(...choices);
    select(values[0]);
  }

  // Changing format always begins with one controller. A retry or the image
  // preparation prompt reuses the visible choice, never a second default.
  buttons(
    formatGroup,
    formats,
    ({ title }) => title,
    ({ total, choices }) => {
      buttons<MatchConfig>(
        workerGroup,
        choices,
        ({ working }) =>
          working === "one"
            ? "Синий №1"
            : working === "team"
              ? "Все синие"
              : total === 2
                ? "Оба"
                : "Все шесть",
        (match) => {
          selected = match;
          const active =
            match.working === "one" ? 1 : match.working === "team" ? 3 : total;
          count.value = active + " из " + total;
          const lineup = dialog.querySelector("#sim-lineup")!;
          lineup.replaceChildren(
            ...Array.from({ length: total }, (_, index) => {
              const marker = document.createElement("i");
              marker.dataset.team = index < total / 2 ? "blue" : "red";
              marker.toggleAttribute("data-active", index < active);
              return marker;
            }),
          );
          dialog.querySelector("small")!.hidden = active === total;
        },
      );
    },
  );
  return () => selected;
}

// The external loopback reader is deliberately separate: its process is never
// ours to stop, and receiving telemetry alone never grants field write access.
export function bindSimulator(session: Session) {
  const button = (id: string) =>
    document.querySelector<HTMLButtonElement>("#" + id)!;
  const launch = button("k1-simulator");
  const stop = button("simulator-stop");
  const panel = document.createElement("div");
  panel.id = "simulator-panel";
  panel.setAttribute("aria-label", "Управление симулятором K1");
  const dialog =
    document.querySelector<HTMLDialogElement>("#simulator-dialog")!;
  let model: "light" | "snapshot" = "light";
  const lightModel = button("sim-model-light");
  const snapshotModel = button("sim-model-snapshot");
  const lightMatch = document.getElementById("sim-light-match")!;
  const modelNote = document.getElementById("sim-model-note")!;
  for (const [choice, control] of [
    ["light", lightModel],
    ["snapshot", snapshotModel],
  ] as const) {
    control.addEventListener("click", () => {
      model = choice;
      const snapshot = model === "snapshot";
      lightModel.setAttribute("aria-pressed", String(!snapshot));
      snapshotModel.setAttribute("aria-pressed", String(snapshot));
      lightMatch.hidden = snapshot;
      modelNote.hidden = !snapshot;
    });
  }
  const downloadDialog = document.querySelector<HTMLDialogElement>(
    "#simulator-download-dialog",
  )!;
  const downloadStage = document.getElementById("simulator-download-stage")!;
  const downloadBar = document.querySelector<HTMLProgressElement>(
    "#simulator-download-progress",
  )!;
  const downloadDetail = document.getElementById("simulator-download-detail")!;
  const overallBar = document.querySelector<HTMLProgressElement>(
    "#simulator-download-overall",
  )!;
  const overallPercent = document.getElementById("simulator-download-percent")!;
  const overallDetail = document.getElementById(
    "simulator-download-overall-detail",
  )!;

  function setOverallDownload(
    downloaded: number,
    total: number,
    estimated: boolean,
  ) {
    // Don't show the forecast with false decimal precision, or round below
    // the already received payload.
    const expected = estimated
      ? Math.max(downloaded, Math.round(total / 5_000_000) * 5_000_000)
      : total;
    const label = `Скачано: ${downloadSize(downloaded)} из ${estimated ? "≈ " : ""}${downloadSize(expected)}`;
    if (overallDetail.textContent !== label) overallDetail.textContent = label;
  }
  const cancelBuild = button("simulator-download-cancel");
  let completionTimer: number | undefined;

  function setOverall(value: number) {
    overallBar.value = value;
    const label = `${value}%`;
    if (overallPercent.textContent !== label)
      overallPercent.textContent = label;
  }

  function showBuildProgress({
    stage,
    downloadedBytes,
    totalBytes,
    percent,
    overallDownloadedBytes,
    overallTotalBytes,
  }: BuildProgress) {
    const title = buildStages[stage];
    if (downloadStage.textContent !== title) downloadStage.textContent = title;
    const value =
      downloadedBytes != null && totalBytes != null && totalBytes > 0
        ? (100 * downloadedBytes) / totalBytes
        : percent;
    const knownValue =
      value != null && Number.isFinite(value)
        ? Math.max(0, Math.min(100, value))
        : undefined;
    if (knownValue !== undefined) {
      downloadBar.max = 100;
      downloadBar.value = knownValue;
    } else {
      downloadBar.removeAttribute("value");
    }
    const [from, to] = overallRanges[stage];
    const estimated = Math.floor(
      from + ((to - from) * (knownValue ?? 0)) / 100,
    );
    // APT starts multiple transfers; BuildKit may discover more layers.
    // Those counters can go down, but the overall estimate must not.
    setOverall(Math.max(overallBar.value, estimated));
    if (
      overallDownloadedBytes !== undefined &&
      overallTotalBytes !== undefined
    ) {
      setOverallDownload(
        overallDownloadedBytes,
        overallTotalBytes,
        stage !== "launching" && stage !== "saving" && stage !== "compiling",
      );
    }
    const detail =
      downloadedBytes == null
        ? percent == null
          ? "Прогресс текущего этапа"
          : `${Math.round(percent)}% текущего этапа`
        : totalBytes != null
          ? `${downloadSize(downloadedBytes)} из ${downloadSize(totalBytes)} на этом этапе`
          : `${downloadSize(downloadedBytes)} скачано на этом этапе`;
    if (downloadDetail.textContent !== detail)
      downloadDetail.textContent = detail;
  }

  function closeBuildProgress() {
    clearTimeout(completionTimer);
    if (downloadDialog.open) downloadDialog.close("finished");
  }

  const matchPicker = dialog.querySelector<HTMLElement>("#simulator-match")!;
  const selectedMatch = bindMatchPicker(dialog);

  let phase: "idle" | "starting" | "running" | "stopping" | "unconfirmed" =
    "idle";
  let generation = 0;
  let timer: number | undefined;
  let firstSample: number | undefined;
  let starting: Promise<Status> | undefined;
  let reader: Promise<void> | undefined;
  let detach: Promise<void> | undefined;
  let field: SimFieldHandle | undefined;
  let sceneSession: string | null = null;
  let needsBuild = false;
  let fresh = false;
  let expectedPlayer: SimulatorPlayer | undefined;
  let demoWorld: { value: WorldSnapshot; received: number } | undefined;
  const dashboard = document.getElementById("dashboard")!;

  function noteWorld(world: WorldSnapshot) {
    if (!Array.isArray(world?.robots)) return world;
    const before = demoWorld?.value;
    if (
      (before?.matchEpoch ?? -1) > (world.matchEpoch ?? -1) ||
      (expectedPlayer?.epoch ?? -1) > (world.telemetrySource?.epoch ?? -1)
    )
      return world;
    demoWorld = { value: world, received: performance.now() };
    const previous = before?.robots.find((robot) => robot.active);
    const active = world.robots.find((robot) => robot.active);
    if (
      previous?.id !== active?.id ||
      previous?.generation !== active?.generation ||
      before?.matchEpoch !== world.matchEpoch
    )
      session.demoSourceChanged();
    const source = world.telemetrySource;
    if (source && (!expectedPlayer || source.epoch > expectedPlayer.epoch)) {
      expectedPlayer = source;
      session.refreshTelemetry();
    }
    return world;
  }

  function refreshField() {
    const active = phase === "running" && fresh && model === "light";
    const visible = active && panel.isConnected && !dashboard.hidden;
    // Hiding the panel pauses polling but drains any already-accepted edit.
    if (!active) {
      field?.dispose();
      field = undefined;
    } else if (field) {
      field.setPaused(!visible);
    } else if (visible) {
      const current = generation;
      field = mountSimField(
        panel,
        (request) => {
          if (
            phase !== "running" ||
            current !== generation ||
            !fresh ||
            ((!panel.isConnected || dashboard.hidden) &&
              request.type === "snapshot")
          )
            return Promise.reject(new Error("Стенд отключён."));
          return invoke<WorldSnapshot>("k1_sim_request", {
            request,
            ...(sceneSession ? { sessionId: sceneSession } : {}),
          }).then((world) =>
            current === generation ? noteWorld(world) : world,
          );
        },
        async () => {
          if (
            phase !== "running" ||
            current !== generation ||
            !fresh ||
            !sceneSession
          )
            throw new Error("Стенд отключён.");
          await invoke("k1_open_simulator_3d", { sessionId: sceneSession });
        },
      );
    }
    field?.setSceneAvailable(visible && !!sceneSession);
  }

  function telemetry(verified: boolean) {
    if (verified === fresh) return;
    fresh = verified;
    if (verified) clearTimeout(firstSample);
    session.palette(verified);

    session.workspace(
      verified,
      phase === "running" && verified && model === "light",
    );
    refreshField();
  }

  function setPhase(next: typeof phase) {
    phase = next;
    if (next !== "running") sceneSession = null;
    if (next !== "running") demoWorld = undefined;
    if (next === "idle" || next === "starting") expectedPlayer = undefined;
    session.demoSourceChanged();
    if (next === "idle") delete document.body.dataset.simSession;
    else document.body.dataset.simSession = next;
    launch.hidden = !session.available || next !== "idle";
    stop.hidden = next === "idle";
    stop.disabled = next === "stopping";
    stop.title =
      next === "starting"
        ? "Отменить запуск"
        : next === "stopping"
          ? "Выключаю…"
          : next === "unconfirmed"
            ? "Повторить выключение"
            : "Выключить стенд";
    stop.setAttribute("aria-label", stop.title);
    stop.textContent = stop.title;
  }

  function open() {
    if (
      phase !== "idle" ||
      session.busy() ||
      document.querySelector("dialog[open]")
    )
      return;
    const idle = session.idle();
    const demo = session.demo();
    button("simulator-configure").hidden = !demo;
    dialog.querySelector<HTMLElement>("#simulator-demo")!.hidden = !demo;
    button("simulator-connect").closest("section")!.hidden = demo;
    matchPicker.hidden = !idle;
    dialog.querySelector<HTMLElement>("#simulator-busy")!.hidden = idle || demo;
    dialog.querySelector<HTMLElement>("#simulator-intro")!.hidden =
      !idle || needsBuild;
    dialog.querySelector<HTMLElement>("#simulator-build")!.hidden =
      !idle || !needsBuild;
    button("simulator-start").hidden = !idle || needsBuild;
    button("simulator-prepare").hidden = !idle || !needsBuild;
    dialog.returnValue = "cancel";
    dialog.showModal();
    // The usual launch button is hidden in the build prompt. Keep keyboard
    // focus off a different format, and require explicit consent to download.
    if (demo || (idle && needsBuild)) button("simulator-cancel").focus();
  }

  async function shutdown(reason?: string) {
    if (phase === "idle" || phase === "stopping") return;
    ++generation;
    closeBuildProgress();
    clearTimeout(timer);
    clearTimeout(firstSample);
    setPhase("stopping");
    session.clear();
    session.status("Выключаем симулятор…");
    // A native start may still be registering the process, but the
    // telemetry reader must never delay stopping that owned process.
    const stopOwned = async () => {
      await starting?.catch(() => undefined);
      const result = await invoke<Status>("k1_sim_stop");
      if (result.phase !== "stopped")
        throw new Error(
          result.message || "Выключение симулятора не подтверждено.",
        );
      starting = undefined;
    };
    const stopReader = async () => {
      if (!reader) return;
      // Do not start a second disconnect if a late one is still pending.
      // Keep other sources blocked until this exact attempt has settled.
      detach ??= reader
        .catch(() => undefined)
        .then(async () => {
          await switchFixture(false);
          reader = undefined;
        })
        .finally(() => (detach = undefined));
      await waitFor(detach, 4_000);
    };
    const [stand, telemetry] = await Promise.allSettled([
      stopOwned(),
      stopReader(),
    ]);
    const problem =
      stand.status === "rejected"
        ? errorText(stand.reason)
        : telemetry.status === "rejected"
          ? "Отключение телеметрии не подтверждено."
          : "";
    if (problem) {
      setPhase("unconfirmed");
      session.status(problem);
      return;
    }
    setPhase("idle");
    session.status(reason || "Симулятор выключен.");
    if (needsBuild) open();
  }

  async function observe(current: number, reply: Promise<Status>) {
    try {
      const state = await reply;
      if (current !== generation) return;
      if (state.phase === "starting" && phase === "starting") {
        if (state.buildProgress) showBuildProgress(state.buildProgress);
        session.status(
          state.buildProgress
            ? buildStages[state.buildProgress.stage]
            : state.message || "Запускаем симулятор…",
        );
      } else if (state.phase === "running") {
        const nextScene = state.sessionId ?? null;
        if (sceneSession !== nextScene) {
          sceneSession = nextScene;
          demoWorld = undefined;
          if (phase === "running") session.demoSourceChanged();
        }
        refreshField();
        if (phase === "starting") {
          if (downloadDialog.open) {
            setOverall(100);
            downloadStage.textContent = "Симулятор готов";
            downloadBar.value = 100;
            downloadDetail.textContent = "";
            cancelBuild.disabled = true;
            completionTimer = window.setTimeout(closeBuildProgress, 350);
          }
          setPhase("running");
          firstSample = window.setTimeout(
            () => void shutdown("Симулятор не прислал телеметрию."),
            15_000,
          );
          reader = session.connect();
        }
      } else {
        needsBuild = state.needsBuild === true;
        await shutdown(state.message || "Симулятор завершил работу.");
        return;
      }
      timer = window.setTimeout(
        () => void observe(current, invoke<Status>("k1_sim_status")),
        phase === "starting" ? 350 : 1000,
      );
    } catch (error) {
      if (current === generation) await shutdown(errorText(error));
    }
  }

  setPhase("idle");
  launch.addEventListener("click", open);
  dialog.addEventListener("close", () => {
    if (phase !== "idle" || session.busy()) return;
    const action = dialog.returnValue;
    if (action === "configure" && session.demo()) {
      void session.exitDemo().then(() => {
        if (session.idle()) open();
      });
      return;
    }
    if (action === "connect") {
      void session.connect();
      return;
    }
    if ((action !== "start" && action !== "prepare") || !session.idle()) return;
    const prepare = action === "prepare";
    if (prepare !== needsBuild) return;
    needsBuild = false;
    session.dashboard();
    setPhase("starting");
    if (prepare) {
      cancelBuild.disabled = false;
      setOverall(0);
      setOverallDownload(0, 210_000_000, true);
      showBuildProgress({ stage: "docker" });
      downloadDialog.showModal();
    }
    session.status(
      prepare ? "Готовим образ симулятора…" : "Запускаем симулятор…",
    );
    starting = invoke<Status>("k1_sim_start", {
      matchConfig:
        model === "snapshot"
          ? { format: "solo", working: "one" }
          : selectedMatch(),
      ...(model === "snapshot" ? { controllerModel: model } : {}),
      ...(prepare ? { prepare } : {}),
    });
    void observe(++generation, starting);
  });
  downloadDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (phase === "starting") void shutdown("Подготовка симулятора отменена.");
  });
  downloadDialog.addEventListener("close", () => {
    if (phase === "starting" && downloadDialog.returnValue === "cancel")
      void shutdown("Подготовка симулятора отменена.");
  });
  stop.addEventListener("click", () => void shutdown());
  window.addEventListener("pagehide", () => {
    ++generation;
    clearTimeout(completionTimer);
    clearTimeout(timer);
    clearTimeout(firstSample);
    // Native window teardown owns process cleanup. Discard delayed telemetry.
    if (fresh || phase !== "idle") session.clear();
  });
  return {
    panel,
    telemetry,
    refreshField,
    bodyModeSession() {
      return phase === "running" && fresh && !dashboard.hidden
        ? sceneSession
        : null;
    },
    acceptsTelemetry(source: SimulatorPlayer | undefined) {
      return (
        !expectedPlayer ||
        (!!source &&
          (source.epoch > expectedPlayer.epoch ||
            (source.epoch === expectedPlayer.epoch &&
              source.id === expectedPlayer.id)))
      );
    },
    get demoSession() {
      return phase === "running" && fresh && model === "light"
        ? sceneSession
        : null;
    },
    get demoPlayer() {
      return expectedPlayer?.id;
    },
    get demoWorldIdentity() {
      const current = demoWorld?.value;
      const active = current?.robots.find((robot) => robot.active);
      return {
        generation: active?.generation,
        matchEpoch: current?.matchEpoch,
      };
    },
    async demoTarget(): Promise<DemoTarget | null> {
      const sessionId = this.demoSession;
      if (!sessionId) return null;
      const current = generation;
      const cached = demoWorld;
      const world =
        cached && performance.now() - cached.received < 500
          ? cached.value
          : await invoke<WorldSnapshot>("k1_sim_request", {
              request: { type: "snapshot" },
              sessionId,
            });
      if (current !== generation || this.demoSession !== sessionId) return null;
      if (!Array.isArray(world?.robots)) return null;
      if (world !== cached?.value) noteWorld(world);
      if (demoWorld?.value !== world) return null;
      const active = world.robots.find((robot) => robot.active);
      const matchEpoch = world.matchEpoch;
      if (
        !active ||
        matchEpoch === undefined ||
        !Number.isSafeInteger(matchEpoch) ||
        active.generation === undefined ||
        !Number.isSafeInteger(active.generation) ||
        (world.telemetrySource && active.id !== world.telemetrySource.id)
      )
        return null;
      return {
        sessionId,
        matchEpoch,
        playerId: active.id,
        generation: active.generation,
      };
    },
    get managed() {
      return phase !== "idle";
    },
    lost(message: string) {
      if (phase === "running") void shutdown(message);
    },
  };
}
