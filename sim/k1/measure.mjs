import assert from "node:assert/strict";
import { on } from "node:events";
import { WebSocket } from "ws";
import { channels } from "./cdr.mjs";

// Subscribe only after this process has opened the simulator on loopback.
export async function measure() {
  const socket = new WebSocket("ws://127.0.0.1:8765/", "ros.websocket.v1");
  const streams = new Map(
    channels.map(({ id, topic }) => [id, { topic, times: [], sizes: [] }]),
  );
  let from, started, elapsed;
  try {
    for await (const [packet, binary] of on(socket, "message", {
      signal: AbortSignal.timeout(30000),
      close: ["close"],
    })) {
      if (!binary) {
        assert.deepEqual(JSON.parse(packet), { op: "advertise", channels });
        socket.send(
          JSON.stringify({
            op: "subscribe",
            subscriptions: channels.map(({ id }) => ({ id, channelId: id })),
          }),
        );
        continue;
      }
      const now = performance.now();
      assert.equal(packet[0], 1);
      const ns = packet.readBigUInt64LE(5);
      from ??= ns;
      started ??= now;
      if (ns - from >= 10_000_000_000n) {
        elapsed = (now - started) / 1000;
        break;
      }
      const stream = streams.get(packet.readUInt32LE(1));
      const video = stream.topic === "/booster_video_stream";
      if (stream.times.length)
        assert.equal(ns - stream.last, video ? 200_000_000n : 20_000_000n);
      stream.times.push(now);
      stream.last = ns;
      if (video) {
        const offset = packet.indexOf(Buffer.from([0xff, 0xd8, 0xff]), 13);
        assert.ok(offset > 13);
        stream.sizes.push(packet.length - offset);
      }
    }
  } finally {
    socket.terminate();
  }
  assert.ok(elapsed, "stream ended before 10 s of simulation");
  console.log(`10 s simulated in ${elapsed.toFixed(3)} s on host`);
  for (const { topic, times, sizes } of streams.values()) {
    assert.equal(times.length, sizes.length ? 50 : 500);
    const gaps = times
      .slice(1)
      .map((t, i) => t - times[i])
      .sort((a, b) => a - b);
    const p95 = gaps[Math.ceil(gaps.length * 0.95) - 1];
    const jpeg = sizes.length
      ? `, JPEG ${Math.min(...sizes)}–${Math.max(...sizes)} B`
      : "";
    console.log(
      `${topic}: ${times.length} samples, ${(times.length / elapsed).toFixed(2)} Hz, p95 gap ${p95.toFixed(1)} ms${jpeg}`,
    );
  }
}
