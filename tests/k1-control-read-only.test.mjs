import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the native K1 IPC exposes agent inventory but no physical commands", () => {
  const main = readFileSync(
    new URL("../src-tauri/src/main.rs", import.meta.url),
    "utf8",
  );
  const handlers = main.match(/tauri::generate_handler!\[([\s\S]*?)\]/)?.[1];
  assert.ok(handlers);
  assert.match(handlers, /\bk1_read_agents\b/);
  assert.doesNotMatch(
    handlers,
    /\b(?:k1_set_mode|k1_robot_action|k1_turn_head|k1_send_velocity)\b/,
  );
});
