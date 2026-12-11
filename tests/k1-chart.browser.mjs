import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

async function withPage(callback) {
  const page = await fixture.browser.newPage({
    viewport: { width: 1200, height: 900 },
  });
  try {
    await page.goto(fixture.url);
    // Browser input can take longer on a shared macOS runner.
    // Keep the explicit short deadline for inspecting the chart value.
    page.setDefaultTimeout(10_000);
    await callback(page);
  } finally {
    await page.close();
  }
}

function waitForBatteryValue(page, expected) {
  return page.waitForFunction(
    (expected) => {
      const value = document.querySelector(
        '[data-panel="battery"] .chart-value:not([hidden])',
      );
      return Boolean(
        value?.checkVisibility() &&
        new RegExp(expected).test(value.textContent),
      );
    },
    expected.source,
    { timeout: 2_000 },
  );
}

test("battery chart inspects the data at the pointer, then clears on leave", async () => {
  await withPage(async (page) => {
    await page.locator("#demo").click();
    const plot = page.locator('[data-panel="battery"] k1-chart-plot');
    await plot.waitFor();
    const line = plot.locator(".chart-crosshair");
    const box = await plot.boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.5);
    await line.waitFor({ state: "visible" });
    assert.deepEqual(await plot.boundingBox(), box);
    const x = (await line.boundingBox()).x;
    assert(Math.abs(x - (box.x + box.width * 0.25)) < 2);
    const value = plot.locator(".chart-value:visible");
    await waitForBatteryValue(page, /71[.,]7\s?%/);
    assert.match(await value.textContent(), /71[.,]7\s?%/);
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.5);
    await waitForBatteryValue(page, /65[.,]8\s?%/);
    assert((await line.boundingBox()).x > x + 20);
    assert.match(await value.textContent(), /65[.,]8\s?%/);
    await page.mouse.move(10, 10);
    await line.waitFor({ state: "hidden" });
  });
});

test("temperature intersections keep their marks when labels would overlap", async () => {
  await withPage(async (page) => {
    await page.locator("#demo").click();
    const plot = page.locator('[data-panel="temperatures"] k1-chart-plot');
    await plot.waitFor();
    const box = await plot.boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width - 3, box.y + box.height * 0.5);
    await plot.locator(".chart-marker").first().waitFor({ state: "visible" });
    assert.equal(await plot.locator(".chart-marker:visible").count(), 4);
    const labels = await plot.locator(".chart-value:visible").all();
    assert(labels.length > 0 && labels.length < 4);
    const rects = await Promise.all(labels.map((label) => label.boundingBox()));
    for (let i = 0; i < rects.length; i++) {
      const first = rects[i];
      assert(
        first.x >= box.x && first.x + first.width <= box.x + box.width + 1,
      );
      for (const second of rects.slice(i + 1)) {
        const overlap =
          first.x < second.x + second.width &&
          first.x + first.width > second.x &&
          first.y < second.y + second.height &&
          first.y + first.height > second.y;
        assert.equal(overlap, false);
      }
    }
  });
});

test("chart inspection is keyboard-accessible and unavailable without data", async () => {
  await withPage(async (page) => {
    const plot = page.locator('[data-panel="battery"] .plot');
    assert.equal(await plot.getAttribute("tabindex"), null);
    assert.equal(await plot.locator(".chart-crosshair").count(), 0);
    await page.locator("#demo").click();
    await page.locator('[data-panel="battery"] k1-chart-plot').focus();
    await plot.press("Home");
    await waitForBatteryValue(page, /74[.,]2\s?%/);
    assert.match(
      await plot.locator(".chart-value:visible").textContent(),
      /74[.,]2\s?%/,
    );
    await plot.press("End");
    await waitForBatteryValue(page, /61[.,]7\s?%/);
    assert.match(
      await plot.locator(".chart-value:visible").textContent(),
      /61[.,]7\s?%/,
    );
    await plot.press("Escape");
    await plot.locator(".chart-crosshair").waitFor({ state: "hidden" });
    await page.locator("#demo").click();
    await plot.locator(".chart-crosshair").waitFor({ state: "detached" });
  });
});

test("each illustrative temperature curve has a matching legend and accessible value", async () =>
  withPage(async (page) => {
    const panel = page.locator('[data-panel="temperatures"]');
    assert.equal(await panel.locator(".chart-key").count(), 0);
    await page.locator("#demo").click();
    const plot = panel.locator("k1-chart-plot");
    const labels = await panel.locator(".chart-key").allTextContents();
    assert.deepEqual(labels, ["Демо 1", "Демо 2", "Демо 3", "Демо 4"]);
    await plot.focus();
    await plot.press("Home");
    const announced = await panel.locator(".chart-announcement").textContent();
    labels.forEach((label) => assert(announced.includes(label + ": ")));
    const values = await panel.locator(".chart-value").allTextContents();
    assert(
      values.every(
        (v, i) => v.startsWith(labels[i] + ": ") && v.endsWith("°C"),
      ),
    );
  }));

test("live battery history shows measured zero, gaps and a clean source switch", async () =>
  withPage(async (page) => {
    const plot = page.locator("[data-live-battery]");
    assert.equal(await plot.getAttribute("tabindex"), null);
    await page.evaluate(async () => {
      const { BatteryHistory, renderLiveBattery } =
        await import("/src/battery-history.ts");
      const source = new BatteryHistory();
      const plot = document.querySelector("[data-live-battery]");
      const sample = (at, percent) => ({
        connection: { status: "connected" },
        battery: {
          status: "available",
          sample: { receivedAtMs: at, value: { percent } },
        },
      });
      source.update(sample(1000, 0), 1000);
      source.update(null, 1100);
      source.update(sample(1200, 42), 1200);
      renderLiveBattery(plot, source.view());
      window.resetFixtureBattery = () => {
        source.reset();
        renderLiveBattery(plot, source.view());
      };
    });
    assert.equal(await plot.locator("[data-battery-point]").count(), 2);
    assert.equal(await plot.locator("[data-battery-segment]").count(), 0);
    await plot.press("Home");
    assert.match(
      await plot.locator("[data-battery-detail]").textContent(),
      /· 0 %$/,
    );
    await plot.press("End");
    assert.match(
      await plot.locator("[data-battery-detail]").textContent(),
      /· 42 %$/,
    );
    await page.evaluate(() => window.resetFixtureBattery());
    assert.equal(await plot.locator("[data-battery-point]").count(), 0);
    assert.equal(await plot.getAttribute("tabindex"), null);
  }));
