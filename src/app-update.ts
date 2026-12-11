import "./app-update.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Version = { current: string; version: string };
type Progress = { received: number; total: number | null };
type Phase = "available" | "downloading" | "ready" | "installing";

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
    <div class="app-update-feedback">
      <progress class="app-update-progress" aria-label="Загрузка обновления" max="100" data-inactive></progress>
      <p class="app-update-status" role="status"></p>
    </div>`;
  document.body.append(card);

  const get = <T extends HTMLElement>(name: string) =>
    card.querySelector<T>(`.app-update-${name}`)!;
  const status = get("status");
  const button = get<HTMLButtonElement>("install");
  const bar = get<HTMLProgressElement>("progress");
  let release: Version | null = null;
  let dismissed: string | null = null;
  let phase: Phase = "available";
  let checking = false;

  function message(value: string) {
    status.textContent = value;
  }
  function progress(received: number, total: number | null) {
    if (phase !== "downloading") return;
    if (total && received >= 0) {
      const percent = Math.min(100, Math.floor((100 * received) / total));
      bar.value = percent;
      message(`Скачиваем обновление… ${percent}%`);
    } else {
      bar.removeAttribute("value");
      message("Скачиваем обновление…");
    }
  }
  previewDownload = async () => {
    for (let percent = 0; percent <= 100; percent += 5) {
      progress(percent, 100);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  };

  function show(next: Version) {
    if (release?.version !== next.version) {
      phase = "available";
      button.textContent = "Обновить";
      message("");
    }
    release = next;
    get("versions").textContent = `${next.current} → ${next.version}`;
    card.hidden = false;
  }
  async function check(manual: boolean) {
    if (checking) return;
    if (phase !== "available" && release) {
      if (manual) card.hidden = false;
      return;
    }
    checking = true;
    try {
      const next = await call<Version | null>("check_app_update");
      if (next && (manual || dismissed !== next.version)) show(next);
      else if (!next && manual) report("Новых обновлений нет.");
    } catch (error) {
      if (manual) report(errorText(error, "Не удалось проверить обновления."));
    } finally {
      checking = false;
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
      message("Не удалось открыть список изменений."),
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
      progress(0, null);
      try {
        await call("download_app_update");
        phase = "ready";
        button.textContent = "Установить и перезапустить";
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

  if (preview) {
    void check(false);
    return;
  }
  void listen("app-update-check", () => void check(true)).catch(() => {});
  void listen<Progress>("app-update-progress", ({ payload }) => {
    progress(payload.received, payload.total);
  }).catch(() => {});
  void check(false);
}
