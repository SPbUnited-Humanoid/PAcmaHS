import { invoke, isTauri } from "@tauri-apps/api/core";
import { publishDualSenseInput, type DualSenseInput } from "./dualsense-input";

type Sample = Omit<DualSenseInput, "turn"> & {
  session: number;
  leftTrigger: number;
  rightTrigger: number;
};

export const dualSenseIndicator = `
  <span id="dualsense" role="status" data-connected="false"
    aria-label="DualSense не подключён" title="DualSense не подключён">
    <svg viewBox="0 0 32 23" aria-hidden="true" fill="none" stroke="currentColor"
      stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10 4h12l2.8 1C28 5.5 29.3 9 30 13l1 4.3c.9 4-2.6 5.5-5.1 2.5L22 16.5H10l-3.9 3.3c-2.5 3-6 1.5-5.1-2.5L2 13c.7-4 2-7.5 5.2-8L10 4Z"/>
      <path d="M11.5 5.9h9l-.9 4.4h-7.2l-.9-4.4ZM5.7 9.2h4.2M7.8 7.1v4.2"/>
      <circle cx="12" cy="13.1" r="1.6"/><circle cx="20" cy="13.1" r="1.6"/>
      <path d="M24.8 7.6h.1m2 1.6h.1m-2.2 1.6h.1m-2.3-1.6h.1"/>
      <path class="dualsense-slash" d="M4 2l24 19"/>
    </svg>
  </span>`;

const deadzone = 0.12;
const axis = (value: number) => {
  if (!Number.isFinite(value) || Math.abs(value) <= deadzone) return 0;
  return (
    (Math.sign(value) * (Math.min(Math.abs(value), 1) - deadzone)) /
    (1 - deadzone)
  );
};

const trigger = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

export function watchDualSense(indicator: HTMLElement): void {
  if (!isTauri()) return;
  let session: number | undefined;
  let ready = false;
  let focusEpoch = 0;
  const reset = () => {
    ready = false;
    focusEpoch++;
    publishDualSenseInput(null);
  };
  window.addEventListener("blur", reset);
  document.addEventListener("visibilitychange", reset);

  async function poll(): Promise<void> {
    const epoch = focusEpoch;
    let sample: Sample | null = null;
    try {
      sample = await invoke<Sample | null>("dualsense_snapshot");
    } catch {
      // Backend startup or IPC failure must not retain the previous input.
    }
    const connected = sample !== null;
    if (indicator.dataset.connected !== String(connected)) {
      indicator.dataset.connected = String(connected);
      const label = connected
        ? "DualSense подключён: левый стик — ходьба, правый — голова, L2 и R2 — поворот. Команды роботу отключены."
        : "DualSense не подключён";
      indicator.setAttribute("aria-label", label);
      indicator.title = label;
    }
    if (session !== sample?.session) ready = false;
    session = sample?.session;
    if (
      sample &&
      epoch === focusEpoch &&
      document.hasFocus() &&
      !document.hidden
    ) {
      const left = trigger(sample.leftTrigger);
      const right = trigger(sample.rightTrigger);
      const values = {
        walkX: axis(sample.walkX),
        walkY: axis(sample.walkY),
        turn: right - left,
        headX: axis(sample.headX),
        headY: axis(sample.headY),
      };
      if (
        left === 0 &&
        right === 0 &&
        Object.values(values).every((value) => value === 0)
      )
        ready = true;
      publishDualSenseInput(ready ? values : null);
    } else {
      ready = false;
      publishDualSenseInput(null);
    }
    window.setTimeout(poll, connected ? 24 : 200);
  }
  void poll();
}
