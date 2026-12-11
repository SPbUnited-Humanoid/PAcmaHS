import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

const axis = (root, name) =>
  root.locator(`[data-axis="${name}"]`).textContent();
const handle = (pad) => pad.locator("i").boundingBox();

async function drag(page, pad) {
  await pad.scrollIntoViewIfNeeded();
  const box = await pad.boundingBox();
  assert.ok(box.width > 70 && box.height > 15);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const center = await handle(pad);
  await page.mouse.move(box.x + box.width * 0.82, box.y + box.height * 0.24, {
    steps: 4,
  });
  const shifted = await handle(pad);
  assert.ok(shifted.x > center.x + 5);
  return { center, shifted };
}

test("motion pad tracks the pointer, springs back, and supports a fixed setting", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1100, height: 690 },
  });
  try {
    await page.goto(fixture.url);
    const root = page.locator('[data-controller="motion"]');
    const pad = root.locator('[data-joystick-pad="xy"]');
    const mode = root.locator("select");
    const { center } = await drag(page, pad);
    assert.ok(Number(await axis(root, "X")) > 0.5);
    assert.ok(Number(await axis(root, "Y")) > 0.4);
    await page.mouse.up();
    assert.equal(await axis(root, "X"), "0.00");
    assert.equal(await axis(root, "Y"), "0.00");
    await pad.locator("i").evaluate(async (point) => {
      await point.getAnimations()[0]?.finished;
    });
    assert.ok(Math.abs((await handle(pad)).x - center.x) <= 1);

    await mode.selectOption("fixed");
    await drag(page, pad);
    await page.mouse.up();
    assert.ok(Number(await axis(root, "X")) > 0.5);
    const rotation = root.locator('[data-joystick-pad="rotation"]');
    await drag(page, rotation);
    await page.mouse.up();
    assert.ok(Number(await axis(root, "THETA")) > 0.5);
    assert.equal(
      await page.locator('[data-controller="head"] select').inputValue(),
      "spring",
    );
    await mode.selectOption("spring");
    assert.equal(await axis(root, "X"), "0.00");
    assert.equal(await axis(root, "THETA"), "0.00");
  } finally {
    await page.close();
  }
});

test("head pad works in compact layout, with cancellation and keyboard input", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 690, height: 560 },
  });
  try {
    await page.goto(fixture.url);
    const root = page.locator('[data-controller="head"]');
    const pad = root.locator('[data-joystick-pad="xy"]');
    await pad.evaluate((element) => {
      element.addEventListener(
        "pointerdown",
        (event) => {
          element.dataset.testPointer = String(event.pointerId);
        },
        { once: true },
      );
    });
    await drag(page, pad);
    assert.ok(Number(await axis(root, "YAW")) > 0.5);
    assert.ok(Number(await axis(root, "PITCH")) > 0.4);
    // Browser automation does not inject native touch cancellation; dispatch it
    // with the pointer ID observed during the real drag.
    await pad.dispatchEvent("pointercancel", {
      pointerId: Number(await pad.getAttribute("data-test-pointer")),
    });
    assert.equal(await axis(root, "YAW"), "0.00");
    await page.mouse.up();
    await root.locator("select").selectOption("fixed");
    await pad.press("ArrowRight");
    await pad.press("ArrowUp");
    assert.equal(await axis(root, "YAW"), "0.10");
    assert.equal(await axis(root, "PITCH"), "0.10");
    await pad.press("Escape");
    assert.equal(await axis(root, "YAW"), "0.00");
  } finally {
    await page.close();
  }
});

test("Escape cancels a held fixed joystick without replay on release", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1250, height: 840 },
  });
  try {
    await page.goto(fixture.url);
    const root = page.locator('[data-controller="motion"]');
    await root.locator("select").selectOption("fixed");
    const pad = root.locator('[data-joystick-pad="xy"]');
    await drag(page, pad);
    assert(Number(await axis(root, "X")) > 0.5);
    await page.keyboard.press("Escape");
    assert.equal(await axis(root, "X"), "0.00");
    await page.mouse.up();
    assert.equal(await axis(root, "X"), "0.00");
    assert.equal(await axis(root, "Y"), "0.00");
  } finally {
    await page.close();
  }
});

test("reparenting a captured spring pad centers it and preserves later input", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1250, height: 840 },
  });
  try {
    await page.goto(fixture.url);
    const root = page.locator('[data-controller="motion"]');
    const pad = root.locator('[data-joystick-pad="xy"]');
    await drag(page, pad);
    assert(Number(await axis(root, "X")) > 0.5);
    await page.setViewportSize({ width: 600, height: 620 });
    await page.waitForFunction(
      () => document.querySelector("#dock").dataset.compact === "true",
    );
    await page.mouse.up();
    assert.equal(await axis(root, "X"), "0.00");
    await drag(page, pad);
    assert(Number(await axis(root, "X")) > 0.5);
    await page.mouse.up();
  } finally {
    await page.close();
  }
});
