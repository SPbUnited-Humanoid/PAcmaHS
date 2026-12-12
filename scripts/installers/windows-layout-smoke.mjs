import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const [port, mode] = process.argv.slice(2);
assert.ok(["seed", "verify", "ready"].includes(mode));
const endpoint = `http://127.0.0.1:${port}`;
const key = "pacmahs.workspace.layouts";
const head = { kind: "panel", id: "head" };
const workspace = {
  version: 1,
  active: head,
  saved: [
    { name: "Migration layout", tree: head },
    { name: "Camera layout", tree: { kind: "panel", id: "camera" } },
  ],
};

async function connect() {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: 1000 });
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

const browser = await connect();
try {
  const context = browser.contexts()[0];
  const page =
    context.pages()[0] ??
    (await context.waitForEvent("page", { timeout: 10000 }));
  await page.waitForURL(/^https?:\/\/tauri\.localhost\//, { timeout: 10000 });
  if (mode === "seed") {
    await page.evaluate(
      ({ key, workspace }) =>
        localStorage.setItem(key, JSON.stringify(workspace)),
      { key, workspace },
    );
    await page.reload({ timeout: 10000 });
  }
  if (mode === "ready") {
    await page
      .locator("#dashboard [data-panel]")
      .first()
      .waitFor({ state: "visible", timeout: 10000 });
    console.log("Installed PAcmaHS rendered a dashboard panel in WebView2.");
  } else {
    await page
      .locator('#dashboard [data-panel="head"]')
      .waitFor({ timeout: 10000 });
    assert.deepEqual(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key),
      workspace,
    );
    assert.equal(await page.locator("#dashboard [data-panel]").count(), 1);
    console.log(`Packaged PAcmaHS opened its saved layout (${mode}).`);
  }
} finally {
  await browser.close();
}
