import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const id = '[data-panel="behavior"]';
const nav = (page, name) => page.locator(`[data-page="${name}"]`);
const key = "pacmahs.workspace.layouts";

test("the complete vector map has its own scrollable tab and keeps layouts intact", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 800, height: 620 },
  });
  try {
    await page.goto(fixture.url);
    const before = await page.evaluate((k) => localStorage.getItem(k), key);
    assert.equal(await page.locator(id).count(), 0);
    const tab = nav(page, "behavior-map");
    await tab.click();
    assert.equal(await tab.getAttribute("aria-current"), "page");
    assert.equal(await page.locator("#dashboard").isVisible(), false);
    const view = page.locator(".behavior-map-scroll");
    const image = view.locator("img");
    await page.waitForFunction(
      () => document.querySelector("#behavior-map img").naturalWidth === 1830,
    );
    const res = await page.request.get(
      new URL(await image.getAttribute("src"), fixture.url).href,
    );
    assert.match(res.headers()["content-type"], /image\/svg\+xml/);
    const svg = await res.text();
    for (const tree of [
      "MainTree",
      "StrikerPlay",
      "GoalKeeperPlay",
      "164 узлов",
    ])
      assert.ok(svg.includes(tree), tree);
    const room = await view.evaluate((el) => el.scrollHeight - el.clientHeight);
    assert.ok(room > 100);
    const width = await image.evaluate((img) => img.clientWidth);
    await page.locator('[data-map-zoom="in"]').click();
    assert.ok((await image.evaluate((img) => img.clientWidth)) > width);
    await page.locator('[data-map-zoom="fit"]').click();
    assert.equal(await image.evaluate((img) => img.clientWidth), width);
    for (const size of [
      { width: 480, height: 520 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(size);
      assert.ok(await view.evaluate((el) => el.clientWidth >= el.scrollWidth));
    }
    await nav(page, "dashboard").click();
    assert.equal(await page.locator(id).count(), 0);
    assert.equal(
      await page.evaluate((k) => localStorage.getItem(k), key),
      before,
    );
  } finally {
    await page.close();
  }
});

test("compact gameplay panel is opt-in, persists only after adding and distinguishes demo from offline", async () => {
  const page = await fixture.browser.newPage();
  try {
    await page.goto(fixture.url);
    const layouts = page.locator("#layouts");
    for (const choice of ["p:0", "p:1", "p:2", "p:3"]) {
      await layouts.selectOption(choice);
      assert.equal(await page.locator(id).count(), 0);
      assert.equal(
        await page.locator('#add option[value="behavior"]').count(),
        1,
      );
    }
    await page.locator("#add").selectOption("behavior");
    const panel = page.locator(id);
    const source = panel.locator(".behavior-map-source");
    const img = panel.locator("img");
    await panel.waitFor();
    assert.match(await source.textContent(), /Нет данных/);
    const before = await img.getAttribute("src");
    await page.locator("#demo").click();
    await panel.getByText("Демо · пример игрового состояния").waitFor();
    assert.notEqual(await img.getAttribute("src"), before);
    assert.equal(await img.getAttribute("width"), "380");
    assert.equal(await img.getAttribute("height"), "790");
    await page.reload();
    await panel.getByText("Нет данных о решениях · показана схема").waitFor();
    assert.equal(await img.getAttribute("src"), before);
    await panel.locator(".close").click();
    assert.equal(await panel.count(), 0);
    assert.equal(
      await page.locator('#add option[value="behavior"]').count(),
      1,
    );
  } finally {
    await page.close();
  }
});
