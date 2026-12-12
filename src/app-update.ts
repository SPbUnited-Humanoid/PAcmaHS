import "./app-update.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Version = { current: string; version: string };
type Progress = {
  received: number;
  total: number | null;
  bytesPerSecond: number | null;
};
type Phase = "available" | "downloading" | "ready" | "installing";

const SIZE_FORMAT = new Intl.NumberFormat("ru-RU", {
  maximumFractionDigits: 1,
});
function formatBytes(bytes: number, scale = bytes): string {
  const size = [
    [1_000_000_000, "ГБ"],
    [1_000_000, "МБ"],
    [1_000, "КБ"],
    [1, "Б"],
  ] as const;
  const [divisor, unit] = size.find(([minimum]) => scale >= minimum) ?? size[3];
  return `${SIZE_FORMAT.format(bytes / divisor)} ${unit}`;
}

export function startAppUpdates(report: (message: string) => void): void {
  const preview =
    import.meta.env.DEV &&
    new URLSearchParams(location.search).has("update-preview");
  if (!isTauri() && !preview) return;
  let previewDownload: (() => Promise<void>) | undefined;
  const call = <T>(name: string): Promise<T> => {
    if (!preview) return invoke<T>(name);
    if (name === "check_app_update")
      return Promise.resolve({ current: "0.2.0", version: "0.3.0" } as T);
    if (name === "download_app_update") return previewDownload!() as Promise<T>;
    if (name === "install_app_update")
      return Promise.reject("Это предпросмотр. Приложение не будет обновлено.");
    return Promise.resolve(undefined as T);
  };

  const card = document.createElement("section");
  card.className = "app-update";
  card.id = "app-update";
  card.hidden = true;
  card.setAttribute("aria-label", "Обновление PAcmaHS");
  card.innerHTML = `
    <div class="app-update-heading">
      <strong>Доступно обновление</strong>
      <button type="button" class="app-update-close" aria-label="Закрыть уведомление">×</button>
    </div>
    <p class="app-update-versions"></p>
    <div class="app-update-actions">
      <button type="button" class="primary app-update-install">Обновить</button>
      <button type="button" class="app-update-link" role="link">Что нового</button>
    </div>
    <div class="app-update-feedback" hidden>
      <progress class="app-update-progress" aria-label="Загрузка обновления" max="100" data-inactive></progress>
      <div class="app-update-readout"><p class="app-update-status" role="status"></p><p class="app-update-speed"></p></div>
    </div>`;
  document.body.append(card);

  const get = <T extends HTMLElement>(name: string) =>
    card.querySelector<T>(`.app-update-${name}`)!;
  const feedback = get("feedback");
  const status = get("status");
  const speed = get("speed");
  const button = get<HTMLButtonElement>("install");
  const bar = get<HTMLProgressElement>("progress");
  let release: Version | null = null;
  let dismissed: string | null = null;
  let phase: Phase = "available";
  let checking: "startup" | "manual" | null = null;

  function message(value: string, rate = "") {
    status.textContent = value;
    speed.textContent = rate;
  }
  function progress(
    received: number,
    total: number | null,
    bytesPerSecond: number | null,
  ) {
    if (phase !== "downloading") return;
    if (total && total > 0) bar.value = Math.min(100, (100 * received) / total);
    else bar.removeAttribute("value");
    const amount =
      total && total > 0
        ? `${formatBytes(received, total)} из ${formatBytes(total)}`
        : `${formatBytes(received)} скачано`;
    const rate =
      bytesPerSecond === null
        ? "Измеряем скорость…"
        : `${formatBytes(bytesPerSecond)}/с`;
    message(amount, rate);
  }
  previewDownload = async () => {
    const total = 72_000_000;
    for (let step = 0; step <= 20; step++) {
      progress(
        (total * step) / 20,
        total,
        step ? 15_000_000 + 900_000 * (step % 5) : null,
      );
      await new Promise((resolve) => setTimeout(resolve, 210));
    }
  };

  function show(next: Version) {
    if (release?.version !== next.version) {
      phase = "available";
      button.textContent = "Обновить";
      feedback.hidden = true;
      message("");
    }
    release = next;
    get("versions").textContent = `${next.current} → ${next.version}`;
    card.hidden = false;
  }
  async function check(manual: boolean) {
    if (phase !== "available" && release) {
      if (manual) card.hidden = false;
      return;
    }
    if (manual && checking !== "manual") report("Проверяем обновления…");
    if (checking) {
      // A menu click during startup needs the result, not a second request.
      if (manual) checking = "manual";
      return;
    }
    checking = manual ? "manual" : "startup";
    try {
      const next = await call<Version | null>("check_app_update");
      if (next && (checking === "manual" || dismissed !== next.version)) {
        show(next);
        if (checking === "manual") report("");
      } else if (!next && checking === "manual")
        report("Новых обновлений нет.");
    } catch (error) {
      if (checking === "manual")
        report(errorText(error, "Не удалось проверить обновления."));
    } finally {
      checking = null;
    }
  }
  function errorText(error: unknown, fallback: string) {
    return typeof error === "string" && error.trim() ? error : fallback;
  }

  get("close").addEventListener("click", () => {
    dismissed = release?.version ?? null;
    card.hidden = true;
  });
  get("link").addEventListener("click", () => {
    void call("open_update_notes").catch(() =>
      report("Не удалось открыть список изменений."),
    );
  });
  button.addEventListener("click", async () => {
    if (
      checking ||
      !release ||
      phase === "downloading" ||
      phase === "installing"
    )
      return;
    if (phase === "available") {
      phase = "downloading";
      button.disabled = true;
      bar.removeAttribute("data-inactive");
      feedback.hidden = false;
      progress(0, null, null);
      try {
        await call("download_app_update");
        phase = "ready";
        button.textContent = "Установить";
        message("Обновление скачано и проверено.");
      } catch (error) {
        phase = "available";
        message(errorText(error, "Не удалось скачать обновление."));
      } finally {
        bar.setAttribute("data-inactive", "");
        button.disabled = false;
      }
    } else {
      phase = "installing";
      button.disabled = true;
      message("Устанавливаем обновление…");
      try {
        await call("install_app_update");
      } catch (error) {
        phase = "ready";
        button.disabled = false;
        message(errorText(error, "Не удалось установить обновление."));
      }
    }
  });

  if (isTauri())
    void listen("app-update-check", () => void check(true)).catch(() => {});
  if (preview) {
    void check(false);
    return;
  }
  void listen<Progress>("app-update-progress", ({ payload }) => {
    progress(payload.received, payload.total, payload.bytesPerSecond);
  }).catch(() => {});
  void check(false);
}
