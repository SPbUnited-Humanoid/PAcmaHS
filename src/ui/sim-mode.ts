import { invoke } from "@tauri-apps/api/core";
import { switchFixture } from "../k1-client";
import {
  mountSimField,
  type SimFieldHandle,
  type WorldSnapshot,
} from "../sim-field";
import type { MatchConfig, SimulatorPlayer } from "../sim-match";
import "./sim-mode.css";

type Status = {
  phase: "stopped" | "starting" | "running" | "stopping" | "error";
  message?: string | null;
  needsBuild?: boolean;
};

type Session = {
  available: boolean;
  busy(): boolean;
  idle(): boolean;
  connect(): Promise<void>;
  clear(): void;
  refreshTelemetry(): void;
  status(message: string): void;
  palette(active: boolean): void;
  dashboard(): void;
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
      button.disabled = values.length === 1;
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
  const toggle = button("simulator-field-toggle");
  const panel = document.querySelector<HTMLElement>("#simulator-panel")!;
  const dialog =
    document.querySelector<HTMLDialogElement>("#simulator-dialog")!;
  const label = document.querySelector<HTMLElement>(".sidebar .side-label")!;
  const defaultLabel = label.textContent;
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
  let needsBuild = false;
  let fresh = false;
  let expectedPlayer: SimulatorPlayer | undefined;
  let expanded = false;
  const dashboard = document.getElementById("dashboard")!;
  const dashboardTab = document.querySelector<HTMLButtonElement>(
    '[data-page="dashboard"]',
  )!;
  const narrow = matchMedia("(width < 800px)");

  function refreshField() {
    const active = phase === "running" && fresh;
    const visible = active && expanded && !dashboard.hidden;
    const tabbed = active && narrow.matches;
    panel.hidden = !visible;
    dashboard.toggleAttribute("data-field-page", tabbed && visible);
    toggle.hidden = !active;
    if (active) stop.textContent = tabbed ? "Стоп" : stop.title;
    if (tabbed) {
      // With no room for both panels, put the switch beside the live-data tab.
      if (toggle.parentElement !== dashboardTab.parentElement)
        dashboardTab.after(toggle);
      toggle.textContent = "Поле";
      toggle.setAttribute("aria-current", visible ? "page" : "false");
      toggle.removeAttribute("aria-expanded");
    } else {
      if (toggle.parentElement !== stop.parentElement) stop.before(toggle);
      toggle.textContent = visible ? "Скрыть поле" : "Показать поле";
      toggle.setAttribute("aria-expanded", String(visible));
      toggle.removeAttribute("aria-current");
    }
    dashboardTab.setAttribute(
      "aria-current",
      dashboard.hidden || (tabbed && visible) ? "false" : "page",
    );
    // A tab switch pauses snapshots, not the editor's session. An edit
    // accepted behind an in-flight snapshot must still drain exactly once.
    if (!active) {
      field?.dispose();
      field = undefined;
    } else if (field) {
      field.setPaused(!visible);
    } else if (visible) {
      const current = generation;
      field = mountSimField(panel, (request) => {
        if (
          phase !== "running" ||
          current !== generation ||
          !fresh ||
          (panel.hidden && request.type === "snapshot")
        )
          return Promise.reject(new Error("Стенд отключён."));
        return invoke<WorldSnapshot>("k1_sim_request", { request }).then(
          (world) => {
            const source = world.telemetrySource;
            if (
              current === generation &&
              source &&
              (!expectedPlayer || source.epoch > expectedPlayer.epoch)
            ) {
              expectedPlayer = source;
              session.refreshTelemetry();
            }
            return world;
          },
        );
      });
    }
  }

  function telemetry(verified: boolean) {
    if (verified === fresh) return;
    fresh = verified;
    if (verified) clearTimeout(firstSample);
    session.palette(verified);
    label.textContent = verified ? "K1 · SIM" : defaultLabel;
    expanded = phase === "running" && verified;
    refreshField();
  }

  function setPhase(next: typeof phase) {
    phase = next;
    if (next === "idle" || next === "starting") expectedPlayer = undefined;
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
    matchPicker.hidden = !idle;
    dialog.querySelector<HTMLElement>("#simulator-busy")!.hidden = idle;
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
    if (idle && needsBuild) button("simulator-cancel").focus();
  }

  async function shutdown(reason?: string) {
    if (phase === "idle" || phase === "stopping") return;
    ++generation;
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
        session.status(state.message || "Запускаем симулятор…");
      } else if (state.phase === "running") {
        if (phase === "starting") {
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
    if (action === "connect") {
      void session.connect();
      return;
    }
    if ((action !== "start" && action !== "prepare") || !session.idle()) return;
    const prepare = action === "prepare";
    needsBuild = false;
    session.dashboard();
    setPhase("starting");
    session.status(
      prepare ? "Готовим образ симулятора…" : "Запускаем симулятор…",
    );
    starting = invoke<Status>("k1_sim_start", {
      matchConfig: selectedMatch(),
      ...(prepare ? { prepare } : {}),
    });
    void observe(++generation, starting);
  });
  stop.addEventListener("click", () => void shutdown());
  narrow.addEventListener("change", refreshField);
  toggle.addEventListener("click", () => {
    if (phase !== "running" || !fresh) return;
    expanded = narrow.matches || Boolean(panel.hidden);
    session.dashboard();
  });
  window.addEventListener("pagehide", () => {
    ++generation;
    clearTimeout(timer);
    clearTimeout(firstSample);
    // Native window teardown owns process cleanup. Discard delayed telemetry.
    if (fresh || phase !== "idle") session.clear();
  });
  return {
    telemetry,
    refreshField,
    acceptsTelemetry(source: SimulatorPlayer | undefined) {
      return (
        !expectedPlayer ||
        (!!source &&
          (source.epoch > expectedPlayer.epoch ||
            (source.epoch === expectedPlayer.epoch &&
              source.id === expectedPlayer.id)))
      );
    },
    showWorkspace() {
      if (narrow.matches) expanded = false;
    },
    get managed() {
      return phase !== "idle";
    },
    lost(message: string) {
      if (phase === "running") void shutdown(message);
    },
  };
}
