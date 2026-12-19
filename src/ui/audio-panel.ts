import "./audio-panel.css";

export type AudioAction =
  | { type: "list" | "status" | "stop" | "install" | "connect" | "update" }
  | { type: "upload"; name: string; data: string }
  | { type: "play" | "delete"; id: string }
  | { type: "volume"; volume: number };

export type AudioState = {
  version?: number;
  tracks?: { id: string; name: string; durationMs: number }[];
  volume?: number;
  playback?: { id: string; positionMs: number; durationMs: number } | null;
  playingId: string | null;
};

export type AudioProgress = {
  operationId: string;
  stage: "starting" | "uploading" | "finishing";
  received: number;
  total: number;
};

const MAX_BYTES = 12 * 1024 * 1024;
const duration = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
const toBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const encoded = String(reader.result).split(",")[1];
      encoded
        ? resolve(encoded)
        : reject(new Error("Не удалось прочитать файл."));
    });
    reader.addEventListener("error", () =>
      reject(new Error("Не удалось прочитать файл.")),
    );
    reader.readAsDataURL(file);
  });

export function mountAudioPanel(
  host: HTMLElement,
  callbacks: {
    invoke(action: AudioAction, operationId?: string): Promise<AudioState>;
    requestCredentials?(
      action: AudioAction,
      error: unknown,
      operationId?: string,
    ): Promise<AudioState>;
  },
) {
  const root = document.createElement("section");
  root.className = "k1-audio";
  root.innerHTML = `
    <div class="k1-audio-content" data-audio-content>
    <div class="k1-audio-toolbar" data-audio-toolbar>
      <span data-audio-status role="status"></span>
      <button type="button" data-audio-refresh aria-label="Обновить список" title="Обновить список"><span aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 11a7 7 0 0 0-12-5L4 9m0-5v5h5m-4 4a7 7 0 0 0 12 5l3-3m0 5v-5h-5"/></svg></span></button>
      <button type="button" data-audio-add>Добавить</button>
      <input type="file" data-audio-file accept=".mp3,.wav,.ogg,.flac" hidden>
    </div>
    <p data-audio-error role="alert" hidden></p>
    <div class="k1-audio-list" data-audio-list role="list" aria-label="Библиотека звуков"></div>
    <p data-audio-empty hidden>В библиотеке пока нет звуков.</p>
    <footer class="k1-audio-footer" data-audio-footer>
      <div class="k1-audio-tile" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 13v-3"/><path d="M8 13V7"/><path d="M13 13V3"/></svg></div>
      <div class="k1-audio-track">
        <span data-audio-now-title>Ничего не играет</span>
        <div class="k1-audio-times"><span data-audio-elapsed>0:00</span><span aria-hidden="true">/</span><span data-audio-total>0:00</span></div>
      </div>
      <progress data-audio-position aria-label="Положение воспроизведения" max="1" value="0"></progress>
      <button type="button" data-audio-stop aria-label="Остановить звук" title="Остановить звук">■</button>
      <label class="k1-audio-volume"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h3l4-3v10l-4-3H3z M13 8a3 3 0 0 1 0 4 M15 5.5a6 6 0 0 1 0 9"/></svg><input type="range" min="0" max="100" step="1" value="50" data-audio-volume aria-label="Громкость музыки"><output data-audio-volume-value>50%</output></label>
    </footer>
    </div>
    <div class="k1-audio-overlay" data-audio-overlay>
      <div class="k1-audio-offline-card" data-audio-card>
        <button type="button" data-audio-connect>Подключиться</button>
        <div data-audio-missing hidden><p>Модуль не установлен</p><button type="button" data-audio-install>Установить</button></div>
        <div data-audio-mismatch hidden><p>Модуль несовместимой версии</p><button type="button" data-audio-update>Обновить</button></div>
      </div>
    </div>
    <div class="k1-audio-transfer" data-audio-transfer hidden><span data-audio-progress-label role="status"></span><progress data-audio-progress aria-label="Прогресс передачи"></progress></div>
    <dialog data-audio-confirm aria-label="Подтверждение удаления звука">
      <form method="dialog">
        <p data-audio-delete-label></p>
        <div><button value="cancel" autofocus>Отмена</button><button value="delete">Удалить</button></div>
      </form>
    </dialog>`;
  host.replaceChildren(root);
  const el = <T extends HTMLElement = HTMLElement>(key: string) =>
    root.querySelector<T>(`[data-audio-${key}]`)!;
  const refresh = el<HTMLButtonElement>("refresh");
  const add = el<HTMLButtonElement>("add");
  const stop = el<HTMLButtonElement>("stop");
  const connect = el<HTMLButtonElement>("connect");
  const update = el<HTMLButtonElement>("update");
  const volume = el<HTMLInputElement>("volume");
  const install = el<HTMLButtonElement>("install");
  const file = el<HTMLInputElement>("file");
  const list = el("list");
  const dialog = el<HTMLDialogElement>("confirm");

  let connected = false,
    disposed = false,
    reachable = false;
  let identity: string | undefined;
  let generation = 0;
  let mismatch = false;
  let operationId: string | undefined;
  let transfer: AudioProgress | undefined;
  let pollFlight: Promise<void> | undefined;
  let queuedVolume: number | undefined;
  let volumeTimer: number | undefined;
  let renderedTracks = "";
  let notInstalled = false;
  let pending: AudioAction["type"] | undefined;
  let state: AudioState | undefined;
  let remove: { id: string; generation: number } | undefined;

  function report(message = "") {
    el("error").textContent = message;
    el("error").hidden = !message;
  }

  function render() {
    root.dataset.offline = String(!reachable);
    const content = el("content"),
      overlay = el("overlay"),
      card = el("card");
    content.inert = !reachable;
    overlay.hidden = reachable;
    const toolbar = el("toolbar"),
      status = el("status"),
      error = el("error");
    const statusParent = reachable ? toolbar : card;
    if (status.parentElement !== statusParent) statusParent.prepend(status);
    const errorParent = reachable ? content : card;
    if (error.parentElement !== errorParent) {
      if (reachable) toolbar.after(error);
      else card.append(error);
    }
    root.setAttribute("aria-busy", String(!!pending));
    refresh.classList.toggle("spinning", pending === "list");
    refresh.disabled = !reachable || !!pending;
    add.disabled = !reachable || !!pending;
    stop.disabled = !reachable || !state?.playingId || !!pending;
    connect.hidden = reachable || mismatch;
    el("mismatch").hidden = !connected || !mismatch;
    update.disabled = !connected || !!pending;
    connect.disabled = !connected || !!pending || notInstalled;
    el("missing").hidden = !connected || !notInstalled;
    install.disabled = !connected || !!pending;
    el("status").textContent =
      pending === "install"
        ? "Установка…"
        : pending === "update"
          ? "Обновление…"
          : pending === "upload"
            ? "Загрузка…"
            : (pending === "connect" || pending === "list") && !reachable
              ? "Подключение…"
              : !reachable
                ? "Нет связи"
                : state?.playingId
                  ? "Воспроизведение"
                  : "Библиотека";
    el("empty").hidden = !reachable || !!state?.tracks?.length;
    const playback = state?.playback;
    const track = state?.tracks?.find(
      (row) => row.id === (playback?.id ?? state?.playingId),
    );
    const title = el("now-title");
    title.textContent = track?.name ?? "Ничего не играет";
    title.title = track?.name ?? "";
    el("elapsed").textContent = duration(playback?.positionMs ?? 0);
    el("total").textContent = duration(
      playback?.durationMs ?? track?.durationMs ?? 0,
    );
    const position = el<HTMLProgressElement>("position");
    position.max = Math.max(1, playback?.durationMs ?? track?.durationMs ?? 0);
    position.value = playback?.positionMs ?? 0;
    volume.disabled = !reachable || (!!pending && pending !== "volume");
    const displayVolume = queuedVolume ?? Number(state?.volume ?? 50);
    volume.value = String(displayVolume);
    el("volume-value").textContent = `${displayVolume}%`;
    const transferBox = el("transfer");
    const transferParent = reachable ? content : card;
    if (transferBox.parentElement !== transferParent) {
      if (reachable) el("footer").before(transferBox);
      else card.append(transferBox);
    }
    transferBox.hidden = !operationId;
    const gauge = el<HTMLProgressElement>("progress");
    const stage = transfer?.stage;
    const label =
      stage === "finishing"
        ? "Проверка и сохранение…"
        : stage === "uploading"
          ? "Передача…"
          : "Подготовка…";
    el("progress-label").textContent =
      transfer && transfer.total > 0
        ? `${label} ${transfer.received.toLocaleString("ru-RU")} / ${transfer.total.toLocaleString("ru-RU")} байт`
        : label;
    if (transfer && transfer.total > 0) {
      gauge.max = transfer.total;
      gauge.value = Math.min(transfer.received, transfer.total);
    } else gauge.removeAttribute("value");
    const tracks = reachable ? (state?.tracks ?? []) : [];
    const key = JSON.stringify([
      tracks,
      state?.playingId,
      pending ? true : false,
    ]);
    if (renderedTracks === key) return;
    renderedTracks = key;
    const scroll = list.scrollTop;
    list.replaceChildren(
      ...tracks.map((track) => {
        const row = document.createElement("div");
        row.className = "k1-audio-row";
        row.setAttribute("role", "listitem");
        row.dataset.playing = String(track.id === state?.playingId);
        const name = document.createElement("span");
        name.className = "k1-audio-name";
        name.tabIndex = 0;
        name.title = track.name;
        const label = document.createElement("span");
        label.textContent = track.name;
        name.append(label);
        function measureOverflow() {
          name.style.setProperty(
            "--audio-title-shift",
            `${Math.min(0, name.clientWidth - label.scrollWidth)}px`,
          );
        }
        name.addEventListener("pointerenter", measureOverflow);
        name.addEventListener("focus", measureOverflow);
        const length = document.createElement("span");
        length.className = "k1-audio-duration";
        length.textContent = duration(track.durationMs);
        const action = (label: string, icon: string, run: () => void) => {
          const button = document.createElement("button");
          button.type = "button";
          button.title = label;
          button.setAttribute("aria-label", `${label}: ${track.name}`);
          button.textContent = icon;
          button.disabled = !reachable || !!pending;
          button.addEventListener("click", run);
          return button;
        };
        row.append(
          name,
          length,
          action(
            "Играть",
            "▶",
            () => void perform({ type: "play", id: track.id }),
          ),
          action("Удалить", "×", () => {
            remove = { id: track.id, generation };
            el("delete-label").textContent =
              `Удалить «${track.name}» из библиотеки робота?`;
            dialog.returnValue = "cancel";
            dialog.showModal();
          }),
        );
        return row;
      }),
    );
    list.scrollTop = scroll;
  }

  async function perform(action: AudioAction, sourceGeneration = generation) {
    if (pollFlight) await pollFlight;
    if (!connected || pending || disposed || sourceGeneration !== generation)
      return;
    pending = action.type;
    if (["install", "update", "upload"].includes(action.type)) {
      operationId = crypto.randomUUID();
      transfer = undefined;
    }
    report();
    render();
    const current = () => !disposed && sourceGeneration === generation;
    try {
      let next: AudioState;
      try {
        next = await callbacks.invoke(action, operationId);
      } catch (error) {
        if (
          !current() ||
          ["install", "connect", "update"].every(
            (type) => type !== action.type,
          ) ||
          (error as { kind?: string } | null)?.kind !== "credentials" ||
          !callbacks.requestCredentials
        )
          throw error;
        next = await callbacks.requestCredentials(action, error, operationId);
      }
      if (!current()) return;
      state = { ...next, tracks: next.tracks ?? state?.tracks };
      mismatch = false;
      notInstalled = false;
      reachable = true;
    } catch (error) {
      if (!current()) return;
      const details = error as {
        kind?: string;
        message?: string;
        error?: string;
      } | null;
      if (
        action.type === "list" ||
        details?.kind === "transport" ||
        details?.kind === "connection" ||
        details?.kind === "credentials"
      ) {
        reachable = false;
        state = undefined;
      }
      if (details?.kind === "version_mismatch") {
        mismatch = true;
        notInstalled = false;
        reachable = false;
        state = undefined;
      } else if (
        action.type === "connect" &&
        details?.kind === "not_installed"
      ) {
        notInstalled = true;
        reachable = false;
        state = undefined;
      } else if (action.type !== "list")
        report(
          typeof error === "string"
            ? error
            : details?.message ||
                details?.error ||
                "Не удалось выполнить команду.",
        );
    } finally {
      if (current()) {
        pending = undefined;
        operationId = undefined;
        transfer = undefined;
        if (action.type === "volume" && queuedVolume === action.volume)
          queuedVolume = undefined;
        render();
        if (queuedVolume !== undefined) scheduleVolume();
      }
    }
  }

  refresh.addEventListener("click", () => void perform({ type: "list" }));
  stop.addEventListener("click", () => void perform({ type: "stop" }));
  connect.addEventListener("click", () => void perform({ type: "connect" }));
  install.addEventListener("click", () => void perform({ type: "install" }));
  update.addEventListener("click", () => void perform({ type: "update" }));
  function scheduleVolume() {
    window.clearTimeout(volumeTimer);
    const selected = generation;
    volumeTimer = window.setTimeout(() => {
      if (
        selected === generation &&
        queuedVolume !== undefined &&
        !pending &&
        reachable
      )
        void perform({ type: "volume", volume: queuedVolume }, selected);
    }, 140);
  }
  volume.addEventListener("input", () => {
    queuedVolume = Number(volume.value);
    el("volume-value").textContent = `${queuedVolume}%`;
    scheduleVolume();
  });
  add.addEventListener("click", () => file.click());
  file.addEventListener("change", async () => {
    const audio = file.files?.[0];
    file.value = "";
    if (!audio || !reachable || pending) return;
    if (audio.size === 0 || audio.size > MAX_BYTES) {
      report("Выбери непустой аудиофайл до 12 МиБ.");
      return;
    }
    const selected = generation;
    try {
      await perform(
        { type: "upload", name: audio.name, data: await toBase64(audio) },
        selected,
      );
    } catch (error) {
      if (!disposed && selected === generation)
        report((error as Error).message);
    }
  });
  dialog.addEventListener("close", () => {
    const picked = remove;
    remove = undefined;
    if (dialog.returnValue === "delete" && picked)
      void perform({ type: "delete", id: picked.id }, picked.generation);
  });
  const poll = window.setInterval(() => {
    if (
      document.hidden ||
      !root.isConnected ||
      !connected ||
      !reachable ||
      pending ||
      pollFlight
    )
      return;
    const selected = generation;
    const current = () => !disposed && selected === generation;
    const request = callbacks
      .invoke({ type: "status" })
      .then((next) => {
        if (!current()) return;
        state = { ...state, ...next, tracks: next.tracks ?? state?.tracks };
        render();
      })
      .catch((failure: unknown) => {
        if (!current()) return;
        const kind = (failure as { kind?: string } | null)?.kind;
        if (kind === "version_mismatch") mismatch = true;
        if (
          kind === "version_mismatch" ||
          kind === "connection" ||
          kind === "transport" ||
          kind === "credentials"
        ) {
          reachable = false;
          state = undefined;
          render();
        }
      })
      .finally(() => {
        if (pollFlight === request) pollFlight = undefined;
      });
    pollFlight = request;
  }, 1000);
  render();
  return {
    setProgress(next: AudioProgress) {
      if (
        disposed ||
        !operationId ||
        next.operationId !== operationId ||
        !Number.isSafeInteger(next.received) ||
        !Number.isSafeInteger(next.total) ||
        next.received < (transfer?.received ?? 0) ||
        next.received > next.total
      )
        return;
      transfer = next;
      render();
    },
    setConnected(value: boolean, nextIdentity?: string) {
      if (disposed || (connected === value && identity === nextIdentity))
        return;
      generation++;
      connected = value;
      notInstalled = false;
      mismatch = false;
      operationId = undefined;
      transfer = undefined;
      queuedVolume = undefined;
      window.clearTimeout(volumeTimer);
      identity = nextIdentity;
      reachable = false;
      pending = undefined;
      state = undefined;
      remove = undefined;
      if (dialog.open) dialog.close("cancel");
      report();
      render();
      if (connected) void perform({ type: "list" });
    },
    dispose() {
      disposed = true;
      window.clearInterval(poll);
      window.clearTimeout(volumeTimer);
      generation++;
      if (dialog.open) dialog.close("cancel");
      root.remove();
    },
  };
}
