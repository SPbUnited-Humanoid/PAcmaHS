import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, webkit } from "playwright";
import { createServer } from "vite";

let browser, server, url;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = "http://127.0.0.1:" + server.httpServer.address().port;
  const engine = process.env.PACMAHS_BROWSER === "webkit" ? webkit : chromium;
  browser = await engine.launch({
    ...(process.env.PACMAHS_CHROMIUM_PATH && engine === chromium
      ? { executablePath: process.env.PACMAHS_CHROMIUM_PATH }
      : {}),
  });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function withPage(callback) {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 900 },
  });
  try {
    await page.goto(url);
    page.setDefaultTimeout(2_000);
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
