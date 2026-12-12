import "./live-camera.css";
import type { K1Snapshot } from "./k1-client";

// Match the native CompressedImage limit; the bridge never supplies a URL.
const maxBase64Length = 4 * Math.ceil((512 * 1024) / 3);

export function renderLiveCamera(
  panel: HTMLElement | undefined,
  snapshot: K1Snapshot | null,
): void {
  const fallback = panel?.querySelector(".panel-content > .offline");
  if (!fallback) return; // Panel closed or showing its separate demo illustration.
  const current = panel?.querySelector<HTMLImageElement>(".live-camera");
  const camera = snapshot?.camera;
  const jpeg =
    snapshot?.connection.status === "connected" &&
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
    return;
  }
  const src = "data:image/jpeg;base64," + jpeg;
  if (current?.getAttribute("src") === src) return;
  const image = current ?? new Image();
  if (!current) {
    image.className = "live-camera";
    image.alt = "Кадр с камеры K1";
    image.draggable = false;
    image.hidden = true;
    fallback.before(image);
  }
  image.onload = () => (image.hidden = false);
  image.onerror = () => image.remove();
  image.src = src;
}
