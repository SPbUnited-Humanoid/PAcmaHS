import "./live-camera.css";
import type { K1Snapshot } from "./k1-client";
import type { SimulatorCameraView } from "./sim-camera";
import { simulatorPlayerLabel } from "./sim-match";

// Match the native CompressedImage limit; the bridge never supplies a URL.
const maxBase64Length = 4 * Math.ceil((512 * 1024) / 3);

export function renderLiveCamera(
  panel: HTMLElement | undefined,
  snapshot: K1Snapshot | null,
  simulator?: SimulatorCameraView | null,
): void {
  const fallback = panel?.querySelector(".panel-content > .offline");
  if (!fallback) return; // Panel closed or showing its separate demo illustration.
  const current = panel?.querySelector<HTMLImageElement>(".live-camera");
  const badge = panel?.querySelector<HTMLElement>(".live-camera-fps");
  const camera = snapshot?.camera;
  const jpeg = snapshot?.simulatorCameraSession
    ? simulator?.frame.jpegBase64
    : snapshot?.connection.status === "connected" &&
        camera?.status === "available"
      ? camera.sample.value?.jpegBase64
      : undefined;
  if (
    typeof jpeg !== "string" ||
    jpeg.length > maxBase64Length ||
    jpeg.length % 4 !== 0 ||
    !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(jpeg)
  ) {
    current?.remove();
    badge?.remove();
    return;
  }
  const src = "data:image/jpeg;base64," + jpeg;
  const rate = snapshot?.simulatorCameraSession
    ? simulator?.displayedFps
    : camera?.status === "available"
      ? camera.sample.value.fps
      : null;
  let fps = badge;
  if (
    (typeof rate === "number" && Number.isFinite(rate) && rate > 0) ||
    simulator?.gaps
  ) {
    fps ??= document.createElement("span");
    fps.className = "live-camera-fps";
    const format = (n: number) => n.toFixed(1).replace(/\.0$/, "");
    fps.title = simulator
      ? [
          "Кадров в секунду в окне камеры",
          typeof simulator.frame.fps === "number"
            ? "Входящий поток: " + format(simulator.frame.fps) + " FPS"
            : "",
          simulator.gaps
            ? "Окно камеры не успевает обработать поток. Потеряно кадров: " +
              simulator.gaps
            : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "Кадров в секунду, полученных из видеопотока";
    fps.toggleAttribute("data-simulator-fps", !!simulator);
    fps.toggleAttribute("data-frame-gaps", !!simulator?.gaps);
    const label = (typeof rate === "number" ? format(rate) : "—") + " FPS";
    if (fps.textContent !== label) fps.textContent = label;
    if (!badge) (current ?? fallback).before(fps);
  } else {
    fps?.remove();
    fps = undefined;
  }
  const player = snapshot?.simulatorCameraSession
    ? simulator?.frame.player
    : snapshot?.simulatorPlayer;
  const alt = player
    ? "Камера: " + simulatorPlayerLabel(player.id)
    : "Кадр с камеры K1";
  if (current?.getAttribute("src") === src) {
    current.alt = alt;
    return;
  }
  const image = current ?? new Image();
  if (!current) {
    image.className = "live-camera";
    image.alt = alt;
    image.draggable = false;
    image.hidden = true;
    fallback.before(image);
  }
  if (image.alt !== alt) {
    image.alt = alt;
    image.hidden = true;
  }
  image.onload = () => (image.hidden = false);
  image.onerror = () => {
    image.remove();
    panel?.querySelector(".live-camera-fps")?.remove();
  };
  image.src = src;
}
