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

test("every spring release animates from the rendered handle, including quick repeat drags", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1100, height: 690 },
    reducedMotion: "no-preference",
  });
  try {
    await page.goto(fixture.url);
    for (const [kind, channel] of [
      ["motion", "xy"],
      ["motion", "rotation"],
      ["head", "xy"],
    ]) {
      const pad = page.locator(
        `[data-controller="${kind}"] [data-joystick-pad="${channel}"]`,
      );
      await pad.scrollIntoViewIfNeeded();
      const bounds = await pad.boundingBox();
      for (const direction of [1, -1, 1, -1]) {
        await page.mouse.move(
          bounds.x + bounds.width * (0.5 + 0.3 * direction),
          bounds.y + bounds.height * 0.5,
        );
        // A CI runner can wait longer than the 160 ms effect before evaluate
        // reaches the page. Capture and pause it in the same pointerup task.
        await pad.evaluate((pad) => {
          const knob = pad.querySelector("i");
          delete knob.springRelease;
          pad.addEventListener(
            "pointerup",
            () => {
              const animation = knob.getAnimations()[0];
              if (animation) {
                animation.pause();
                knob.springRelease = animation;
              }
            },
            { once: true },
          );
        });
        // No intermediate layout read or wait between down and up.
        await page.mouse.down();
        await page.mouse.up();
        const values = await pad.locator("i").evaluate((knob) => {
          const animation = knob.springRelease;
          if (!animation) return null;
          const positions = [0, 60, 160].map((time) => {
            animation.currentTime = time;
            return (
              knob.getBoundingClientRect().x +
              knob.getBoundingClientRect().width / 2
            );
          });
          // Start the next interaction while the previous effect is still active.
          animation.currentTime = 60;
          return positions;
        });
        assert.ok(values, `${kind}/${channel}: every release should animate`);
        const [start, middle, end] = values;
        assert.ok((start - end) * direction > 10);
        assert.ok((start - middle) * direction > 1);
        assert.ok((middle - end) * direction > 1);
        assert.ok(Math.abs(end - (bounds.x + bounds.width / 2)) <= 1);
      }
    }
  } finally {
    await page.close();
  }
});

test("negative THETA keeps its minus sign inside the readout without moving the pad", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 480, height: 520 },
  });
  try {
    await page.goto(fixture.url);
    const root = page.locator('[data-controller="motion"]');
    const pad = root.locator('[data-joystick-pad="rotation"]');
    await pad.scrollIntoViewIfNeeded();
    await root.locator("select").selectOption("fixed");
    const before = await pad.boundingBox();
    await page.mouse.click(before.x + 3, before.y + before.height / 2);
    assert.equal(await axis(root, "THETA"), "-1.00");
    assert.ok(Math.abs((await pad.boundingBox()).width - before.width) < 0.25);
    assert.ok(
      await root.locator('[data-axis="THETA"]').evaluate((value) => {
        const label = value.previousElementSibling;
        const textBox = (node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getBoundingClientRect();
        };
        const a = textBox(label),
          b = textBox(value),
          row = value.parentElement.getBoundingClientRect();
        return (
          a.right + 1 <= b.left &&
          b.right <= row.right - 2 &&
          b.left >= row.left
        );
      }),
      "THETA and the signed value must not overlap or spill outside the row",
    );
  } finally {
    await page.close();
  }
});
