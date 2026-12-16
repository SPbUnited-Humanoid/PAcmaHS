import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contains,
  hiddenInSimulator,
  panel,
  simulatorLayout,
  split,
} from "../src/layout.ts";
import { icon } from "../src/ui/icons.ts";

test("the audio panel is unavailable in both simulator layouts without altering the real layout", () => {
  const hardware = split("row", 0.6, panel("camera"), panel("audio"));
  assert.ok(hiddenInSimulator.includes("audio"));
  assert.deepEqual(simulatorLayout(hardware, false), panel("camera"));
  assert.equal(contains(simulatorLayout(hardware, true), "audio"), false);
  assert.equal(contains(simulatorLayout(hardware, true), "simulator"), true);
  assert.equal(contains(hardware, "audio"), true);
  assert.equal(simulatorLayout(panel("audio"), false), null);
});

test("the sounds panel renders a single valid path rather than embedding markup in its path data", () => {
  const markup = icon("audio");
  assert.match(markup, /viewBox="0 0 20 20"/);
  assert.match(markup, /<path d="[^"<>]+"><\/path>|<path d="[^"<>]+"\/>/);
  assert.equal((markup.match(/<path/g) ?? []).length, 1);
});
