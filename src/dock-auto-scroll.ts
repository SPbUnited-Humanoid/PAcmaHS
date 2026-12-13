const edgeSize = 52;
const maxSpeed = 720;

// Scroll the dock viewport, never the nested tables or charts under the cursor.
export function dockAutoScroll(viewport: HTMLElement, bounds: DOMRect) {
  let frame = 0;
  let previousTime: number | undefined;
  let remainder = 0;
  let speed = 0;

  function stop() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    previousTime = undefined;
    remainder = 0;
    speed = 0;
  }

  function tick(now: number) {
    frame = 0;
    const dt = Math.min(now - (previousTime ?? now - 16), 40);
    previousTime = now;
    const current = viewport.scrollTop;
    const max = viewport.scrollHeight - viewport.clientHeight;
    if (max <= 0 || (speed < 0 ? current <= 0 : current >= max)) {
      stop();
      return;
    }
    const distance = (speed * dt) / 1000 + remainder;
    const next = Math.max(0, Math.min(max, current + Math.trunc(distance)));
    if (next !== current) viewport.scrollTop = next;
    remainder = distance - Math.trunc(distance);
    frame = requestAnimationFrame(tick);
  }

  return {
    move(x: number, y: number) {
      if (
        x < bounds.left ||
        x >= bounds.right ||
        y < bounds.top ||
        y >= bounds.bottom
      ) {
        stop();
        return;
      }
      const zone = Math.min(edgeSize, bounds.height / 4);
      const above = Math.max(0, 1 - (y - bounds.top) / zone);
      const below = Math.max(0, 1 - (bounds.bottom - y) / zone);
      const next = maxSpeed * (below * below - above * above);
      if (!next) {
        stop();
        return;
      }
      if (Math.sign(next) !== Math.sign(speed)) remainder = 0;
      speed = next;
      if (!frame) frame = requestAnimationFrame(tick);
    },
    stop,
  };
}
