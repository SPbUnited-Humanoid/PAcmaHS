import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const neutral = {
  session: 1,
  walkX: 0,
  walkY: 0,
  leftTrigger: 0,
  rightTrigger: 0,
  headX: 0,
  headY: 0,
};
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
          if (name === "check_app_update") return null;
          window.calls.add(name);
          if (name === "k1_list_profiles")
            return { readerAvailable: false, profiles: [] };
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
    const apply = async (sample) => {
      const before = await page.evaluate((sample) => {
        window.pad = sample;
        return window.polls;
      }, sample);
      // A second poll is only scheduled after the first result is applied.
      await page.waitForFunction((count) => window.polls >= count + 2, before);
    };
    const sampleNeutral = () => apply(neutral);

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
      leftTrigger: 0.25,
      rightTrigger: 0.75,
      headX: -1,
      headY: 1,
    });
    await wait(page, "motion", "X", "1.00");
    await wait(page, "motion", "Y", "-1.00");
    await wait(page, "motion", "THETA", "0.50");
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
    await publish({ ...neutral, walkX: 0.05, leftTrigger: 1 });
    await wait(page, "motion", "THETA", "-1.00");
    assert.equal(
      await page.locator(read("motion", "X")).textContent(),
      "0.00",
      "stick drift is ignored",
    );
    await apply({ ...neutral, leftTrigger: 0.6, rightTrigger: 0.6 });
    await wait(page, "motion", "THETA", "0.00");
    await page.locator('[data-panel="motion"] .close').click();
    await page.locator('[data-panel="head"] .close').click();
    assert.equal(await page.locator("[data-controller]").count(), 0);
    await page.locator('[data-page="connection"]').click();
    await apply({
      ...neutral,
      walkY: 1,
      headX: -1,
      leftTrigger: 0.8,
      rightTrigger: 0.3,
    });
    const held = await page.evaluate(async () => {
      const { dualSenseInput } = await import("/src/dualsense-input.ts");
      return dualSenseInput();
    });
    assert.deepEqual(held, {
      walkX: 0,
      walkY: 1,
      headX: -1,
      headY: 0,
      turn: -0.5,
    });
    await page.locator('[data-page="dashboard"]').click();
    await page.locator("#add").selectOption("motion");
    await page.locator("#add").selectOption("head");
    await wait(page, "motion", "Y", "1.00");
    await wait(page, "motion", "THETA", "-0.50");
    await wait(page, "head", "YAW", "-1.00");
    await publish(null);
    await status.locator(".dualsense-slash").waitFor();
    await wait(page, "motion", "THETA", "0.00");
    assert.equal(await status.getAttribute("data-connected"), "false");
    assert.deepEqual(await page.evaluate(() => [...window.calls]), [
      "dualsense_snapshot",
      "k1_list_profiles",
    ]);
  } finally {
    await page.close();
  }
});
