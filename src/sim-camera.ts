import {
  nextSimulatorCamera,
  type SimulatorCameraFrame,
  type SimulatorCameraPoll,
} from "./k1-client";
import type { SimulatorPlayer } from "./sim-match";

const MAX_BASE64 = 4 * Math.ceil((512 * 1024) / 3);
const FRAME_TTL = 3000;

export type SimulatorCameraView = {
  frame: SimulatorCameraFrame;
  displayedFps: number | null;
  gaps: number;
};

type CameraOptions = {
  visible: () => boolean;
  accepts: (source: SimulatorPlayer | undefined) => boolean;
  render: (view: SimulatorCameraView | null) => void;
  poll?: (
    sessionId: number,
    after: number | null,
  ) => Promise<SimulatorCameraPoll>;
};

function samePlayer(
  a: SimulatorPlayer | undefined,
  b: SimulatorPlayer | undefined,
) {
  return a?.id === b?.id && a?.epoch === b?.epoch;
}

export class SimulatorCameraFeed {
  private session: number | undefined;
  private ended: number | undefined;
  private minimumPlayer: SimulatorPlayer | undefined;
  private epoch = 0;
  private busy = false;
  private shown: SimulatorCameraView | null = null;
  private expiry: number | undefined;

  constructor(private readonly options: CameraOptions) {}

  update(session: number | undefined, player?: SimulatorPlayer): void {
    if (session !== this.session) {
      this.session = session;
      this.minimumPlayer = player;
      ++this.epoch;
      this.clear();
    } else {
      if (player && player.epoch >= (this.minimumPlayer?.epoch ?? 0)) {
        this.minimumPlayer = player;
      }
      if (this.shown && !this.accepts(this.shown.frame.player ?? undefined)) {
        this.clear();
      }
    }
    this.refresh();
  }

  get view(): SimulatorCameraView | null {
    return this.shown;
  }

  refresh = (): void => {
    if (!this.options.visible()) {
      if (this.busy) ++this.epoch;
      this.clear();
      return;
    }
    if (!this.session || this.ended === this.session || this.busy) return;
    this.busy = true;
    const generation = this.epoch;
    const session = this.session;
    void this.run(session, generation).finally(() => {
      this.busy = false;
      this.refresh();
    });
  };

  private clear() {
    window.clearTimeout(this.expiry);
    if (!this.shown) return;
    this.shown = null;
    this.options.render(null);
  }

  private accepts(player: SimulatorPlayer | undefined) {
    return (
      this.options.accepts(player) &&
      (!this.minimumPlayer ||
        (!!player &&
          (player.epoch > this.minimumPlayer.epoch ||
            samePlayer(player, this.minimumPlayer))))
    );
  }

  private isCurrent(session: number, epoch: number) {
    return (
      this.session === session && this.epoch === epoch && this.options.visible()
    );
  }

  private async run(session: number, epoch: number) {
    let after: number | null = null;
    let previousPlayer: SimulatorPlayer | undefined;
    let samples: number[] = [];
    let gaps = 0;
    let retryDelay = 100;
    while (this.isCurrent(session, epoch)) {
      let result: SimulatorCameraPoll;
      try {
        result = await (this.options.poll ?? nextSimulatorCamera)(
          session,
          after,
        );
        retryDelay = 100;
      } catch {
        // The native session can outlive an intermittent IPC error. Keep its
        // cursor and retry without hammering the bridge or replaying frames.
        if (!this.isCurrent(session, epoch)) return;
        await new Promise((resolve) => window.setTimeout(resolve, retryDelay));
        retryDelay = Math.min(1000, retryDelay * 2);
        continue;
      }
      if (!this.isCurrent(session, epoch)) return;
      if (!result.active) {
        this.ended = session;
        this.clear();
        return;
      }
      const frame = result.frame;
      if (
        !frame ||
        !Number.isSafeInteger(frame.sequence) ||
        frame.sequence <= (after ?? 0)
      )
        continue;
      const player = frame.player ?? undefined;
      if (!samePlayer(player, previousPlayer)) {
        this.clear();
        samples = [];
        gaps = 0;
      } else if (after !== null) gaps += frame.sequence - after - 1;
      previousPlayer = player;
      after = frame.sequence;
      if (!this.accepts(player)) continue;
      if (
        typeof frame.jpegBase64 !== "string" ||
        frame.jpegBase64.length > MAX_BASE64 ||
        frame.jpegBase64.length % 4 !== 0 ||
        !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(frame.jpegBase64)
      ) {
        ++gaps;
        continue;
      }
      // Yield to the decoder and paint, not the general telemetry timer. A
      // consumer that falls behind can report a gap instead of silently
      // jumping over intervening captured images.
      try {
        const image = new Image();
        image.src = "data:image/jpeg;base64," + frame.jpegBase64;
        await image.decode();
      } catch {
        ++gaps;
        continue;
      }
      if (!this.isCurrent(session, epoch)) return;
      if (!this.accepts(player)) continue;
      const now = performance.now();
      samples = samples.filter((t) => now - t <= 2000).slice(-255);
      samples.push(now);
      const span = now - samples[0];
      this.shown = {
        frame,
        displayedFps: span >= 350 ? (1000 * (samples.length - 1)) / span : null,
        gaps,
      };
      this.options.render(this.shown);
      window.clearTimeout(this.expiry);
      this.expiry = window.setTimeout(() => this.clear(), FRAME_TTL);
      // Do not feed two decoded frames into one visual refresh. A timeout
      // bounds cleanup if the WebView stops dispatching animation frames.
      await nextPaint();
    }
  }
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    const raf = window.requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
    const timer = window.setTimeout(() => {
      window.cancelAnimationFrame(raf);
      resolve();
    }, 250);
  });
}
