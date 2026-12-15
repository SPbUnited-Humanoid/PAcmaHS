import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import { bridge } from "../sim/k1/bridge.mjs";
import { channels, encode } from "../sim/k1/cdr.mjs";

const sample = {
  ns: 1_020_000_000,
  q: Array.from({ length: 22 }, (_, i) => i * 0.125),
  dq: Array(22).fill(-0.25),
  rpy: [1, 2, 3],
  gyro: [4, 5, 6],
  acc: [7, 8, 9],
  odom: [1, 2, -0.5],
};

test("K1 CDR carries simulated time, SI units, pitch/roll ankles and no thermal or charge samples", () => {
  const data = encode(sample);
  const [joints, low, odom, video] = channels.map((c) => data.get(c.id));
  assert.equal(video, undefined);
  assert.deepEqual([...joints.subarray(0, 4)], [0, 1, 0, 0]);
  assert.equal(joints.readUInt32LE(4), 1);
  assert.equal(joints.readUInt32LE(8), 20_000_000);
  assert.match(joints.toString("ascii"), /left_ankle_pitch_joint\0/);
  assert.equal(low.length, 1632);
  assert.equal(low.readFloatLE(16), 4);
  assert.equal(low.readFloatLE(36), 9);
  assert.equal(low.readUInt32LE(40), 22);
  assert.equal(low.readUInt32LE(836), 22);
  assert.equal(low.readFloatLE(840 + 21 * 36 + 4), 2.625);
  assert.equal(low.readFloatLE(840 + 8), -0.25);
  for (let i = 0; i < 22; i++) {
    for (const offset of [44, 840]) assert.equal(low[offset + 36 * i + 20], 0);
  }
  assert.equal(odom.readFloatLE(12), -0.5);
  assert.equal(
    channels.some(({ topic }) => topic.includes("battery")),
    false,
  );
  assert.throws(() => encode({ ...sample, q: sample.q.slice(1) }));
  assert.throws(() => encode({ ...sample, gyro: [0, NaN, 0] }));
  assert.throws(() => encode({ ...sample, jpeg: "junk" }));
});

test(
  "loopback reader subscribes by channel, rejects writes, drops duplicate time and isolates peers",
  { timeout: 5000 },
  async (t) => {
    const server = await bridge({ port: 0, camera: false });
    t.after(() => server.close());
    assert.equal(server.address().address, "127.0.0.1");
    const url = "ws://127.0.0.1:" + server.address().port;
    const connect = async () => {
      const client = new WebSocket(url, "ros.websocket.v1");
      const [frame] = await once(client, "message");
      const advert = JSON.parse(frame);
      assert.deepEqual(advert, {
        op: "advertise",
        channels: channels.slice(0, 3),
      });
      return client;
    };
    const good = await connect();
    const sub = { id: 37, channelId: channels[2].id };
    good.send(JSON.stringify({ op: "subscribe", subscriptions: [sub] }));
    for (const req of [
      { op: "publish", topic: "/joint_ctrl" },
      { op: "subscribe", subscriptions: [sub, sub] },
      {
        op: "subscribe",
        subscriptions: [{ id: 1, channelId: channels[3].id }],
      },
    ]) {
      const bad = await connect();
      bad.send(JSON.stringify(req));
      const [code] = await once(bad, "close");
      assert.equal(code, 1008);
    }
    const receive = once(good, "message");
    server.publish(sample);
    const [payload, binary] = await receive;
    assert.equal(binary, true);
    assert.equal(payload[0], 1);
    assert.equal(payload.readUInt32LE(1), 37);
    assert.equal(payload.readBigUInt64LE(5), BigInt(sample.ns));
    assert.equal(payload.readFloatLE(25), -0.5);
    const next = once(good, "message");
    server.publish(sample);
    server.publish({ ...sample, paused: true });
    server.publish({ ...sample, ns: sample.ns + 20_000_000 });
    assert.equal((await next)[0].readBigUInt64LE(5), 1_040_000_000n);
    good.close();
  },
);

test(
  "managed pause publishes fresh samples at the same model clock without allowing time reversal",
  { timeout: 5000 },
  async (t) => {
    const server = await bridge({ port: 0, camera: false, managed: true });
    t.after(() => server.close());
    const client = new WebSocket(
      "ws://127.0.0.1:" + server.address().port,
      "ros.websocket.v1",
    );
    await once(client, "message");
    client.send(
      JSON.stringify({
        op: "subscribe",
        subscriptions: [{ id: 8, channelId: channels[2].id }],
      }),
    );
    // A deliberately invalid request on a second socket provides an event-loop
    // barrier after the first socket's subscription.
    const barrier = new WebSocket(
      "ws://127.0.0.1:" + server.address().port,
      "ros.websocket.v1",
    );
    await once(barrier, "message");
    barrier.close();
    await once(barrier, "close");

    const receive = once(client, "message");
    server.publish(sample);
    assert.equal((await receive)[0].readBigUInt64LE(5), BigInt(sample.ns));

    const next = once(client, "message");
    server.publish({ ...sample, ns: sample.ns - 1, paused: true });
    server.publish({ ...sample, paused: true, odom: [3, 5, 0] });
    const [pose] = await next;
    assert.equal(pose.readBigUInt64LE(5), BigInt(sample.ns));
    assert.equal(pose.readFloatLE(17), 3);
    client.close();
  },
);
