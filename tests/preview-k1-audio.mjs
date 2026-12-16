import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

function fakeK1() {
  localStorage.setItem(
    "pacmahs.appearance",
    JSON.stringify({ version: 1, themeId: "modern", accentId: null }),
  );
  let version = new URLSearchParams(location.search).has("v1") ? 1 : 0;
  let volume = 25,
    startedAt = 0;
  const progressListeners = new Set();
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function emitProgress(robotId, operationId, total) {
    if (!operationId) return;
    for (const [stage, received] of [
      ["starting", 0],
      ["uploading", Math.floor(total / 2)],
      ["finishing", total],
    ]) {
      for (const listener of progressListeners)
        listener({ payload: { robotId, operationId, stage, received, total } });
      await pause(450);
    }
  }
  const profile = { id: "audio-preview", label: "Тестовый K1 · без робота" };
  const tracks = new Map([
    ["beep", { id: "beep", name: "Тестовый сигнал", durationMs: 1200 }],
    [
      "long",
      {
        id: "long",
        name: "Длинное название композиции для проверки прокрутки в узкой панели",
        durationMs: 2200,
      },
    ],
  ]);
  let connected = false,
    playing = null,
    player = null;
  let audioContext = null,
    timer;
  const callbacks = [];
  const missing = { status: "unavailable", reason: "no_sample" };
  const snapshot = () =>
    connected
      ? {
          connection: { status: "connected", source: "stock_sdk" },
          profile,
          stockPreviewAtMs: Date.now(),
          joints: missing,
          battery: missing,
          imu: missing,
          odometry: missing,
          temperatures: missing,
          head: { feedback: missing },
        }
      : { connection: { status: "disconnected" } };
  const state = (list = true) => ({
    version,
    volume,
    playback: playing
      ? {
          id: playing,
          positionMs: Math.round(performance.now() - startedAt),
          durationMs: tracks.get(playing).durationMs,
        }
      : null,
    ...(list
      ? { tracks: [...tracks.values()].map(({ url, ...track }) => track) }
      : {}),
    playingId: playing,
  });
  const stop = () => {
    clearTimeout(timer);
    player?.pause();
    player = null;
    playing = null;
    if (audioContext) {
      void audioContext.close();
      audioContext = null;
    }
  };
  // The fake profile is selected through the ordinary source picker, never a
  // native shortcut. The backend remains unavailable until explicit install.
  function openFakeProfile(tries = 100) {
    if (!tries || connected) return;
    if (!document.querySelector("[data-audio-overlay]"))
      return setTimeout(() => openFakeProfile(tries - 1), 50);
    const option = document.querySelector(
      '[data-k1-profile-id="audio-preview"]',
    );
    if (!option) return setTimeout(() => openFakeProfile(tries - 1), 50);
    if (!option.getClientRects().length)
      document.querySelector("#source-toggle")?.click();
    option.click();
    document.querySelector('#k1-profile-form button[type="submit"]')?.click();
  }
  window.addEventListener("load", () => openFakeProfile(), { once: true });
  window.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, id) {
      if (event === "k1-audio-progress")
        progressListeners.delete(callbacks[id]);
    },
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => callbacks.push(f) - 1,
    invoke: async (method, args) => {
      if (method === "plugin:event|listen") {
        if (args.event === "k1-audio-progress")
          progressListeners.add(callbacks[args.handler]);
        if (args.event === "workspace-layout-action") {
          requestAnimationFrame(() =>
            callbacks[args.handler]?.({ payload: "add:audio" }),
          );
        }
        return args.handler;
      }
      if (method === "k1_list_profiles")
        return { readerAvailable: true, profiles: [profile] };
      if (method === "k1_get_snapshot") return snapshot();
      if (method === "k1_connect_pinned" && args.robotId === profile.id) {
        connected = true;
        return snapshot();
      }
      if (method === "k1_disconnect") {
        connected = false;
        stop();
        return snapshot();
      }
      if (method !== "k1_audio") return null;
      if (args.robotId !== profile.id || !connected)
        throw { kind: "connection", message: "Тестовый K1 отключён" };
      const { action } = args;
      if (action.type === "install" || action.type === "update") {
        await emitProgress(args.robotId, args.operationId, 21824);
        version = 2;
      }
      if (!version && action.type === "connect")
        throw { kind: "not_installed", message: "Модуль не установлен" };
      if (!version) throw { kind: "connection", message: "Нет связи" };
      if (version === 1)
        throw { kind: "version_mismatch", message: "Нужно обновить модуль" };
      if (action.type === "volume") {
        volume = action.volume;
        if (player) player.volume = volume / 100;
      }
      if (action.type === "stop") stop();
      if (action.type === "delete") {
        if (playing === action.id) stop();
        const deleted = tracks.get(action.id);
        if (deleted?.url) URL.revokeObjectURL(deleted.url);
        tracks.delete(action.id);
      }
      if (action.type === "upload") {
        const ext = action.name.split(".").at(-1)?.toLowerCase();
        const mime = {
          wav: "audio/wav",
          mp3: "audio/mpeg",
          flac: "audio/flac",
          ogg: "audio/ogg",
        }[ext];
        if (!mime) throw { kind: "request", message: "Неподдерживаемый тип" };
        const content = Uint8Array.from(atob(action.data), (char) =>
          char.charCodeAt(0),
        );
        await emitProgress(args.robotId, args.operationId, content.length);
        const url = URL.createObjectURL(new Blob([content], { type: mime }));
        const probe = new Audio();
        probe.preload = "metadata";
        try {
          const durationMs = await new Promise((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error("Не удалось прочитать длительность")),
              2500,
            );
            probe.addEventListener(
              "loadedmetadata",
              () => {
                clearTimeout(timeout);
                resolve(Math.round(probe.duration * 1000));
              },
              { once: true },
            );
            probe.addEventListener(
              "error",
              () => {
                clearTimeout(timeout);
                reject(new Error("Файл не читается в этом браузере"));
              },
              { once: true },
            );
            probe.src = url;
          });
          if (!Number.isFinite(durationMs) || durationMs <= 0)
            throw new Error("Длительность не определена");
          const id = crypto.randomUUID();
          tracks.set(id, { id, name: action.name, durationMs, url });
        } catch (error) {
          URL.revokeObjectURL(url);
          throw { kind: "request", message: error.message };
        }
      }
      if (action.type === "play") {
        const track = tracks.get(action.id);
        if (!track) throw { kind: "request", message: "Композиция не найдена" };
        stop();
        playing = track.id;
        startedAt = performance.now();
        try {
          if (track.url) {
            player = new Audio(track.url);
            player.volume = volume / 100;
            await player.play();
            player.addEventListener("ended", stop, { once: true });
          } else {
            audioContext = new AudioContext();
            await audioContext.resume();
            const tone = audioContext.createOscillator(),
              gain = audioContext.createGain();
            tone.frequency.value = track.id === "beep" ? 440 : 330;
            gain.gain.value = (0.15 * volume) / 100;
            tone.connect(gain).connect(audioContext.destination);
            tone.start();
            timer = setTimeout(stop, track.durationMs);
          }
        } catch {
          stop();
          throw {
            kind: "request",
            message: "Браузер заблокировал проигрывание",
          };
        }
      }
      return state(action.type !== "status");
    },
  };
}

const cacheDir = await mkdtemp(join(tmpdir(), "pacmahs-audio-preview-"));
const server = await createServer({
  configFile: false,
  cacheDir,
  server: {
    host: "127.0.0.1",
    port: Number(process.env.PACMAHS_AUDIO_PREVIEW_PORT || 0),
  },
  plugins: [
    {
      name: "fake-k1-preview",
      transformIndexHtml(html) {
        return {
          html: html.replace(
            "<title>PAcmaHS</title>",
            "<title>Тестовый K1 · без робота</title>",
          ),
          tags: [
            {
              tag: "script",
              children: `(${fakeK1.toString()})();`,
              injectTo: "head-prepend",
            },
            {
              tag: "aside",
              attrs: {
                style:
                  "position:fixed;bottom:26px;right:16px;z-index:10000;pointer-events:none;background:#252633;color:#fafafa;font:13px system-ui;padding:7px 11px;border:1px solid #6f7491;border-radius:6px",
              },
              children: "Тестовый K1 · без робота",
              injectTo: "body",
            },
          ],
        };
      },
    },
  ],
});
await server.listen();
console.log("PREVIEW_URL=http://127.0.0.1:" + server.httpServer.address().port);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
    process.exit(0);
  });
