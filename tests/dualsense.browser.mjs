import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const neutral = { session: 1, walkX: 0, walkY: 0, turn: 0, headX: 0, headY: 0 };
const controller = (page, kind) => page.locator(`[data-controller="${kind}"]`);
const read = (kind, axis) =>
  `[data-controller="${kind}"] [data-axis="${axis}"]`;
const wait = (page, kind, axis, expected) =>
  page.waitForFunction(
    ([selector, value]) =>
      document.querySelector(selector)?.textContent === value,
    [read(kind, axis), expected],
  );

test("DualSense shows connection, drives both joystick panels, and drops input on blur or unplug", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1050, height: 690 },
  });
  try {
    await page.addInitScript(() => {
      window.isTauri = true;
      window.pad = null;
      window.calls = new Set();
      window.polls = 0;
      window.__TAURI_INTERNALS__ = {
        invoke: async (name) => {
          window.calls.add(name);
          if (name !== "dualsense_snapshot") throw new Error(name);
          window.polls++;
          return window.pad;
        },
      };
    });
    await page.goto(fixture.url);
    await page.bringToFront();
    const status = page.locator("#dualsense");
    await status.locator(".dualsense-slash").waitFor();
    assert.equal(await status.getAttribute("data-connected"), "false");
    const bounds = await status.boundingBox();
    assert.ok(bounds.x >= 1000 && bounds.x + bounds.width <= 1050);
    const publish = (sample) =>
      page.evaluate((sample) => {
        window.pad = sample;
      }, sample);
    const sampleNeutral = async () => {
      const before = await page.evaluate(() => {
        window.pad = {
          session: 1,
          walkX: 0,
          walkY: 0,
          turn: 0,
          headX: 0,
          headY: 0,
        };
        return window.polls;
      });
      // A second poll is only scheduled after the first result is applied.
      await page.waitForFunction((count) => window.polls >= count + 2, before);
    };

    await publish({ ...neutral, walkX: 1 });
    await page.waitForFunction(
      () => document.querySelector("#dualsense").dataset.connected === "true",
    );
    await status.locator(".dualsense-slash").waitFor({ state: "hidden" });
    assert.equal(
      await page.locator(read("motion", "X")).textContent(),
      "0.00",
      "plugging in with stick held must not move",
    );
    await page.waitForFunction(() => document.hasFocus());
    await sampleNeutral();
    await publish({
      ...neutral,
      walkX: 1,
      walkY: -1,
      turn: 1,
      headX: -1,
      headY: 1,
    });
    await wait(page, "motion", "X", "1.00");
    await wait(page, "motion", "Y", "-1.00");
    await wait(page, "motion", "THETA", "1.00");
    await wait(page, "head", "YAW", "-1.00");
    await wait(page, "head", "PITCH", "1.00");

    await controller(page, "motion").locator("select").selectOption("fixed");
    // Real pages lose document.hasFocus() when the app loses focus. The event
    // alone should also immediately clear the overlay and require neutral again.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await wait(page, "motion", "X", "0.00");
    await wait(page, "motion", "THETA", "0.00");
    await wait(page, "head", "PITCH", "0.00");
    await sampleNeutral();
    await publish({ ...neutral, walkX: 0.05, turn: -1 });
    await wait(page, "motion", "THETA", "-1.00");
    assert.equal(
      await page.locator(read("motion", "X")).textContent(),
      "0.00",
      "stick drift is ignored",
    );
    await publish(null);
    await status.locator(".dualsense-slash").waitFor();
    await wait(page, "motion", "THETA", "0.00");
    assert.equal(await status.getAttribute("data-connected"), "false");
    assert.deepEqual(await page.evaluate(() => [...window.calls]), [
      "dualsense_snapshot",
    ]);
  } finally {
    await page.close();
  }
});
