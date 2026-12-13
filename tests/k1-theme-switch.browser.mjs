import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

const layoutState = (page) =>
  page.evaluate(() => ({
    panels: [...document.querySelectorAll("#dock [data-panel]")].map(
      (panel) => panel.dataset.panel,
    ),
    storage: Object.entries(localStorage).filter(
      ([key]) => key !== "pacmahs.appearance",
    ),
  }));

test("Modern is selectable without replacing the original Graphite palette or layout", async (t) => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  t.after(() => page.close());
  await page.goto(fixture.url);
  const look = () =>
    page.evaluate(() => {
      const root = document.documentElement;
      return [
        root.dataset.theme,
        root.dataset.accent,
        root.style.getPropertyValue("--bg"),
        root.style.getPropertyValue("--panel"),
        root.style.getPropertyValue("--series-0"),
      ];
    });
  const graphite = ["graphite", "violet", "#181818", "#222", "#8abf88"];
  const modern = ["modern", "teal", "#0c1014", "#141a20", "#63d6bf"];
  assert.deepEqual(await look(), graphite);
  const joints = await page.locator('[data-panel="joints"]').elementHandle();
  const layout = await layoutState(page);
  await page.locator("#appearance-open").click();
  await page.locator("#appearance-theme").selectOption("modern");
  assert.deepEqual(await look(), modern);
  await page.locator("#appearance-close").click();
  assert.ok(await joints.evaluate((el) => el.isConnected));
  assert.deepEqual(await layoutState(page), layout);
  await page.reload();
  assert.deepEqual(await look(), modern);
  await page.locator("#appearance-open").click();
  await page.locator("#appearance-theme").selectOption("graphite");
  await page.locator("#appearance-close").click();
  assert.deepEqual(await look(), graphite);
  await page.reload();
  assert.deepEqual(await look(), graphite);
});
