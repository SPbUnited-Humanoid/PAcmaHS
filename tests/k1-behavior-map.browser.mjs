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
    const image = view.locator("svg.behavior-map-art");
    assert.equal(await image.getAttribute("width"), "1830");
    const svg = await image.evaluate((el) => el.outerHTML);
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
    const img = panel.locator("svg.behavior-map-art");
    await panel.waitFor();
    assert.match(await source.textContent(), /Нет данных/);
    const before = await img.getAttribute("aria-label");
    await page.locator("#demo").click();
    await panel.getByText("Демо · пример игрового состояния").waitFor();
    assert.notEqual(await img.getAttribute("aria-label"), before);
    assert.equal(await img.getAttribute("width"), "380");
    assert.equal(await img.getAttribute("height"), "790");
    await page.reload();
    await panel.getByText("Нет данных о решениях · показана схема").waitFor();
    assert.equal(await img.getAttribute("aria-label"), before);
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

async function hoverAt(page, art, x, y) {
  const pos = await art.evaluate(
    (svg, [x, y]) => {
      const p = svg.createSVGPoint();
      p.x = x;
      p.y = y;
      const screen = p.matrixTransform(svg.getScreenCTM());
      return [screen.x, screen.y];
    },
    [x, y],
  );
  await page.mouse.move(...pos);
}
const hovered = (art) =>
  art.evaluate((svg) =>
    [...svg.querySelectorAll(".map-hit")]
      .filter(
        (rect) =>
          Number(getComputedStyle(rect).strokeOpacity) > 0 &&
          !["none", "transparent", "rgba(0, 0, 0, 0)"].includes(
            getComputedStyle(rect).stroke,
          ),
      )
      .map((r) => [
        r.parentNode.classList[0],
        Number(r.getAttribute("x")),
        Number(r.getAttribute("y")),
      ]),
  );
test("map hover follows the nested path in full and compact views without changing the layout or the demo decision", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1440, height: 980 },
  });
  try {
    await page.goto(fixture.url);
    await nav(page, "behavior-map").click();
    const full = page.locator("#behavior-map svg.behavior-map-art");
    const fullPath = [
      ["map-zone", 22, 108],
      ["map-zone", 34, 156],
      ["map-zone", 46, 201],
    ];
    await hoverAt(page, full, 65, 219);
    assert.deepEqual(await hovered(full), fullPath);
    await page.locator('[data-map-zoom="in"]').click();
    await hoverAt(page, full, 65, 219);
    assert.deepEqual(await hovered(full), fullPath);
    await page.locator('[data-map-zoom="fit"]').hover();
    assert.deepEqual(await hovered(full), []);

    await nav(page, "dashboard").click();
    await page.locator("#layouts").selectOption("p:2");
    await page.locator("#add").selectOption("behavior");
    await page.locator('[data-panel="motors"] .close').click();
    await page.locator("#demo").click();
    await page.getByText("Демо · пример игрового состояния").waitFor();
    const compact = page.locator(`${id} svg.behavior-map-art`);
    for (const art of [full, compact]) {
      assert.ok(
        await art.evaluate((svg) => {
          const bounds = (rect) =>
            ["x", "y", "width", "height", "rx"]
              .map((k) => rect.getAttribute(k))
              .join(":");
          const visibleFrames = new Set(
            [
              ...svg.querySelectorAll(
                'rect[stroke]:not([stroke="none"]):not(.map-hit)',
              ),
            ].map(bounds),
          );
          return [...svg.querySelectorAll(".map-hit")].every((r) =>
            visibleFrames.has(bounds(r)),
          );
        }),
      );
    }
    const selected = compact.locator('rect[y="251"]:not(.map-hit)').first();
    const fill = await selected.getAttribute("fill");
    const bounds = await compact.boundingBox();
    await hoverAt(page, compact, 85, 390);
    assert.deepEqual(await hovered(compact), []);
    const play = ["map-zone", 23, 122];
    const striker = ["map-zone", 26, 152];
    const keeper = ["map-zone", 190, 152];
    await hoverAt(page, compact, 85, 263); // Chase is shared.
    assert.deepEqual(await hovered(compact), [
      play,
      striker,
      keeper,
      ["map-zone", 27, 251],
    ]);
    await hoverAt(page, compact, 85, 280); // RLVisionKick is striker-only.
    assert.deepEqual(await hovered(compact), [
      play,
      striker,
      ["map-zone", 27, 269],
    ]);
    await hoverAt(page, compact, 85, 225); // find → GoToGoalBlockingPosition is keeper-only.
    assert.deepEqual(await hovered(compact), [
      play,
      keeper,
      ["map-zone", 27, 215],
    ]);
    await hoverAt(page, compact, 85, 572); // !known under GoalKeeperFreekick.
    assert.deepEqual(await hovered(compact), [
      ["map-zone", 23, 399],
      ["map-zone", 190, 499],
      ["map-zone", 27, 563],
    ]);
    assert.equal(await selected.getAttribute("fill"), fill);
    assert.deepEqual(await compact.boundingBox(), bounds);
    await nav(page, "connection").hover();
    assert.deepEqual(await hovered(compact), []);
  } finally {
    await page.close();
  }
});
