import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contains,
  decode,
  dock,
  gap,
  minimum,
  panel,
  presets,
  remove,
  resizePosition,
  split,
} from "../src/layout.ts";

test("the Studio preset contains six unique panels and a stable minimum", () => {
  const tree = presets[0].tree;
  for (const id of [
    "joints",
    "camera",
    "motion",
    "head",
    "battery",
    "temperatures",
  ]) {
    assert.equal(contains(tree, id), true);
  }
  assert.deepEqual(decode(JSON.parse(JSON.stringify(tree))), tree);
  assert.deepEqual(minimum(tree), [
    306 + 228 + 204 + gap * 2,
    236 + 176 + 156 + gap * 2,
  ]);
});

test("docking nests a new split without duplicates and closing collapses its parent", () => {
  const original = split(
    "row",
    0.6,
    panel("camera"),
    split("column", 0.5, panel("motion"), panel("head")),
  );
  const moved = dock(original, "head", "camera", "left");
  assert.deepEqual(
    moved,
    split(
      "row",
      0.6,
      split("row", 0.5, panel("head"), panel("camera")),
      panel("motion"),
    ),
  );
  assert.equal(contains(remove(moved, "head"), "head"), false);
  assert.deepEqual(
    remove(moved, "head"),
    split("row", 0.6, panel("camera"), panel("motion")),
  );
  assert.equal(dock(original, "head", "head", "right"), original);
});

test("only compact docking ignores a drop in the current stack position", () => {
  const tree = presets[0].tree;
  assert.equal(dock(tree, "camera", "joints", "bottom", true), tree);
  assert.equal(dock(tree, "joints", "camera", "top", true), tree);
  assert.notEqual(dock(tree, "camera", "joints", "top", true), tree);
  assert.notEqual(dock(tree, "camera", "joints", "bottom"), tree);
});

test("sash movement cannot squeeze either side below its minimum", () => {
  const row = split("row", 0.5, panel("camera"), panel("motion"));
  assert.equal(resizePosition(row, 1000, -100), 390);
  assert.equal(resizePosition(row, 1000, 10000), 772);
  assert.equal(resizePosition(row, 1000, 550), 550);
  const column = split("column", 0.5, panel("battery"), panel("head"));
  assert.equal(resizePosition(column, 520, -200), 156);
  assert.equal(resizePosition(column, 520, 800), 344);
  assert.equal(resizePosition(column, 100, 10), 156);
});

test("reject malformed or duplicate panel definitions from backups", () => {
  assert.throws(() =>
    decode(split("row", 0.5, panel("joints"), panel("joints"))),
  );
  assert.throws(() => decode({ kind: "panel", id: "invalid" }));
  assert.throws(() => decode(split("row", 2, panel("head"), panel("camera"))));
  assert.equal(decode(null), null);
});
