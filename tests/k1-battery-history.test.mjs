import assert from "node:assert/strict";
import { test } from "node:test";
import { BatteryHistory } from "../src/battery-history.ts";

const packet = (at, percent, status = "available") => ({
  connection: { status: "connected" },
  battery: { status, sample: { receivedAtMs: at, value: { percent } } },
});
test("battery history deduplicates, preserves zero and starts a new segment after loss", () => {
  const history = new BatteryHistory();
  history.update(packet(1000, 0), 1005);
  history.update(packet(1000, 0), 1500);
  assert.deepEqual(
    history.view().points.map((p) => p.percent),
    [0],
  );
  history.update(null, 2200);
  assert.equal(history.view().fresh, false);
  history.update(packet(2250, 42), 2300);
  assert.deepEqual(
    history.view().points.map((p) => p.group),
    [1, 2],
  );
  history.update(packet(2300, 99, "demo"), 2350);
  assert.deepEqual(
    history.view().points.map((p) => p.percent),
    [0, 42],
  );
  history.update(packet(2400, 40), 13_000);
  assert.equal(history.view().fresh, false);
  history.update(null, 400_000);
  assert.deepEqual(history.view().points, []);
  history.reset();
  history.update(packet(50, 88), 60);
  assert.deepEqual(
    history.view().points.map((p) => p.percent),
    [88],
  );
});
