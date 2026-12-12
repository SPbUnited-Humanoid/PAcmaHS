import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { channels, encode } from "./cdr.mjs";

const protocol = "ros.websocket.v1";

function subscribe(bytes, offered, subscriptions) {
  const request = JSON.parse(bytes.toString());
  if (
    request?.op !== "subscribe" ||
    !Array.isArray(request.subscriptions) ||
    !request.subscriptions.length
  )
    throw new Error("Expected subscribe");
  for (const { id, channelId } of request.subscriptions) {
    if (
      !Number.isInteger(id) ||
      id < 0 ||
      id > 0xffffffff ||
      subscriptions.has(id) ||
      !offered.some((c) => c.id === channelId) ||
      [...subscriptions.values()].includes(channelId)
    ) {
      throw new Error("Invalid subscription");
    }
    subscriptions.set(id, channelId);
  }
}

export async function bridge({ port = 8765, camera }) {
  const offered = camera ? channels : channels.slice(0, 3);
  const peers = new Map();
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port,
    path: "/",
    maxPayload: 4096,
    perMessageDeflate: false,
    verifyClient: ({ req }) =>
      !req.headers.origin && req.headers["sec-websocket-protocol"] === protocol,
  });
  server.on("headers", (headers) =>
    headers.push("X-PAcmaHS-Source: k1-simulator-v1"),
  );
  server.on("connection", (socket) => {
    const subscriptions = new Map();
    peers.set(socket, subscriptions);
    socket.on("close", () => peers.delete(socket));
    socket.on("error", () => socket.terminate());
    socket.on("message", (bytes, binary) => {
      try {
        if (binary) throw new Error("Read only");
        subscribe(bytes, offered, subscriptions);
      } catch {
        socket.close(1008, "Read-only K1 simulator");
      }
    });
    socket.send(JSON.stringify({ op: "advertise", channels: offered }));
  });
  await once(server, "listening");
  let previous = -1;
  return {
    address: () => server.address(),
    publish(sample) {
      // A repeated snapshot during pause must never refresh the desktop's TTL.
      if (sample.ns <= previous) return;
      const data = encode(sample);
      previous = sample.ns;
      for (const [client, subscriptions] of peers) {
        if (client.readyState !== WebSocket.OPEN) continue;
        if (client.bufferedAmount > 512 * 1024) {
          client.terminate();
          continue;
        }
        for (const [id, channel] of subscriptions) {
          const body = data.get(channel);
          if (!body) continue;
          const header = Buffer.alloc(13);
          header[0] = 1;
          header.writeUInt32LE(id, 1);
          header.writeBigUInt64LE(BigInt(sample.ns), 5);
          client.send(Buffer.concat([header, body]));
        }
      }
    },
    close() {
      for (const socket of peers.keys()) socket.terminate();
      server.close();
    },
  };
}
