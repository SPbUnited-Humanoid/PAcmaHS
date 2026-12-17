import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the native K1 IPC exposes only the session-bound path for physical commands", () => {
  const main = readFileSync(
    new URL("../src-tauri/src/main.rs", import.meta.url),
    "utf8",
  );
  const handlers = main.match(/tauri::generate_handler!\[([\s\S]*?)\]/)?.[1];
  assert.ok(handlers);
  assert.match(handlers, /\bk1_read_agents\b/);
  for (const command of [
    "k1_motion_open",
    "k1_motion_exchange",
    "k1_motion_close",
  ])
    assert.ok(handlers.includes(command));
  const motionCommands =
    /\b(?:k1_set_mode|k1_robot_action|k1_turn_head|k1_send_velocity)\b/;
  assert.doesNotMatch(handlers, motionCommands);
  const client = readFileSync(
    new URL("../src/k1-client.ts", import.meta.url),
    "utf8",
  );
  const panel = readFileSync(
    new URL("../src/k1-control.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(client, motionCommands);
  assert.doesNotMatch(panel, /\b(?:canSetRobotMode|canRunRobotActions)\b/);
});
