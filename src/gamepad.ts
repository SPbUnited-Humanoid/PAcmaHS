import { invoke, isTauri } from "@tauri-apps/api/core";

export type GamepadSample =
  | { status: "waiting" | "unavailable" }
  | {
      status: "connected";
      name: string;
      leftX: number;
      leftY: number;
      rightX: number;
      rightY: number;
      rotation: number;
    };

export function watchGamepad(
  dashboard: HTMLElement,
  update: (sample: GamepadSample | null) => void,
): void {
  if (!isTauri()) return;

  let focused = document.hasFocus();
  let interrupted = 0;
  const isActive = () => focused && !document.hidden && !dashboard.hidden;
  const pause = () => {
    interrupted++;
    update(null);
  };
  window.addEventListener("blur", () => {
    focused = false;
    pause();
  });
  window.addEventListener("focus", () => {
    focused = true;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pause();
  });
  new MutationObserver(() => {
    if (dashboard.hidden) pause();
  }).observe(dashboard, { attributeFilter: ["hidden"] });

  const poll = async () => {
    let delay = 250;
    if (isActive()) {
      const request = interrupted;
      const sample = await invoke<GamepadSample>("gamepad_sample").catch(
        (): GamepadSample => ({ status: "unavailable" }),
      );
      if (request === interrupted && isActive()) {
        update(sample);
        if (sample.status === "connected") delay = 16;
      }
    }
    window.setTimeout(poll, delay);
  };
  void poll();
}
