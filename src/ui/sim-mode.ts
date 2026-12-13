import { invoke } from "@tauri-apps/api/core";
import { switchFixture } from "../k1-client";
import {
  mountSimField,
  type SimFieldHandle,
  type WorldSnapshot,
} from "../sim-field";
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

  let phase: "idle" | "starting" | "running" | "stopping" | "unconfirmed" =
    "idle";
  let generation = 0;
  let timer: number | undefined;
  let firstSample: number | undefined;
  let starting: Promise<Status> | undefined;
  let reader: Promise<void> | undefined;
  let field: SimFieldHandle | undefined;
  let needsBuild = false;
  let fresh = false;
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
        return invoke<WorldSnapshot>("k1_sim_request", { request });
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
    dialog.querySelector<HTMLElement>("#simulator-busy")!.hidden = idle;
    dialog.querySelector<HTMLElement>("#simulator-intro")!.hidden =
      !idle || needsBuild;
    dialog.querySelector<HTMLElement>("#simulator-build")!.hidden =
      !idle || !needsBuild;
    button("simulator-start").hidden = !idle || needsBuild;
    button("simulator-prepare").hidden = !idle || !needsBuild;
    dialog.returnValue = "cancel";
    dialog.showModal();
  }

  async function shutdown(reason?: string) {
    if (phase === "idle" || phase === "stopping") return;
    ++generation;
    clearTimeout(timer);
    clearTimeout(firstSample);
    setPhase("stopping");
    session.clear();
    session.status("Выключаем симулятор…");
    // A native start/connect may still be in flight. Never let a late reader
    // attach after shutdown, even when cancelling from the first status poll.
    await starting?.catch(() => undefined);
    await reader?.catch(() => undefined);
    let problem = "";
    if (reader) {
      try {
        await switchFixture(false);
        reader = undefined;
      } catch {
        problem = "Отключение телеметрии не подтверждено.";
      }
    }
    try {
      const result = await invoke<Status>("k1_sim_stop");
      if (result.phase !== "stopped")
        problem = result.message || "Выключение симулятора не подтверждено.";
    } catch (error) {
      problem = errorText(error);
    }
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
    starting = invoke<Status>("k1_sim_start", prepare ? { prepare } : {});
    void observe(++generation, starting);
  });
  stop.addEventListener("click", () => void shutdown());
  narrow.addEventListener("change", refreshField);
  dashboardTab.addEventListener("click", () => {
    if (narrow.matches) expanded = false;
  });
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
    get managed() {
      return phase !== "idle";
    },
    lost(message: string) {
      if (phase === "running") void shutdown(message);
    },
  };
}
