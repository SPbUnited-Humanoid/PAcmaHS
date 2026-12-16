import "./audio-panel.css";

export type AudioAction =
  | { type: "list" | "stop" | "install" | "connect" }
  | { type: "upload"; name: string; data: string }
  | { type: "play" | "delete"; id: string };

export type AudioState = {
  tracks: { id: string; name: string; durationMs: number }[];
  playingId: string | null;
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
    invoke(action: AudioAction): Promise<AudioState>;
    requestCredentials?(
      action: AudioAction,
      error: unknown,
    ): Promise<AudioState>;
  },
) {
  const root = document.createElement("section");
  root.className = "k1-audio";
  root.innerHTML = `
    <div class="k1-audio-content" data-audio-content>
    <div class="k1-audio-toolbar" data-audio-toolbar>
      <span data-audio-status role="status"></span>
      <button type="button" data-audio-refresh aria-label="Обновить список" title="Обновить список"><span aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 7v5h-5M4 17v-5h5M4.6 9a8 8 0 0 1 13-3L20 9M4 15l2.4 3a8 8 0 0 0 13-3"/></svg></span></button>
      <button type="button" data-audio-add>Добавить</button>
      <button type="button" data-audio-stop>Стоп</button>
      <input type="file" data-audio-file accept=".mp3,.wav,.ogg,.flac" hidden>
    </div>
    <p data-audio-error role="alert" hidden></p>
    <div class="k1-audio-list" data-audio-list role="list" aria-label="Библиотека звуков"></div>
    <p data-audio-empty hidden>В библиотеке пока нет звуков.</p>
    </div>
    <div class="k1-audio-overlay" data-audio-overlay>
      <div class="k1-audio-offline-card" data-audio-card>
        <button type="button" data-audio-connect>Подключиться</button>
        <div data-audio-missing hidden><p>Модуль не установлен</p><button type="button" data-audio-install>Установить</button></div>
      </div>
    </div>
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
  const install = el<HTMLButtonElement>("install");
  const file = el<HTMLInputElement>("file");
  const list = el("list");
  const dialog = el<HTMLDialogElement>("confirm");

  let connected = false,
    disposed = false,
    reachable = false;
  let identity: string | undefined;
  let generation = 0;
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
    connect.hidden = reachable;
    connect.disabled = !connected || !!pending || notInstalled;
    el("missing").hidden = !connected || !notInstalled;
    install.disabled = !connected || !!pending;
    el("status").textContent =
      pending === "install"
        ? "Установка…"
        : (pending === "connect" || pending === "list") && !reachable
          ? "Подключение…"
          : !reachable
            ? "Нет связи"
            : state?.playingId
              ? "Воспроизведение"
              : "Библиотека";
    el("empty").hidden = !reachable || !!state?.tracks.length;
    const scroll = list.scrollTop;
    list.replaceChildren(
      ...(state?.tracks ?? []).map((track) => {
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
    if (!connected || pending || disposed || sourceGeneration !== generation)
      return;
    pending = action.type;
    report();
    render();
    const current = () => !disposed && sourceGeneration === generation;
    try {
      let next: AudioState;
      try {
        next = await callbacks.invoke(action);
      } catch (error) {
        if (
          !current() ||
          (action.type !== "install" && action.type !== "connect") ||
          (error as { kind?: string } | null)?.kind !== "credentials" ||
          !callbacks.requestCredentials
        )
          throw error;
        next = await callbacks.requestCredentials(action, error);
      }
      if (!current()) return;
      state = next;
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
      if (action.type === "connect" && details?.kind === "not_installed") {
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
        render();
      }
    }
  }

  refresh.addEventListener("click", () => void perform({ type: "list" }));
  stop.addEventListener("click", () => void perform({ type: "stop" }));
  connect.addEventListener("click", () => void perform({ type: "connect" }));
  install.addEventListener("click", () => void perform({ type: "install" }));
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
    if (!document.hidden && connected && reachable && !pending && !dialog.open)
      void perform({ type: "list" });
  }, 10_000);
  render();
  return {
    setConnected(value: boolean, nextIdentity?: string) {
      if (disposed || (connected === value && identity === nextIdentity))
        return;
      generation++;
      connected = value;
      notInstalled = false;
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
      generation++;
      if (dialog.open) dialog.close("cancel");
      root.remove();
    },
  };
}
