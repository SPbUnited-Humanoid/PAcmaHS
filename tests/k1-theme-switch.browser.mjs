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

test("SPbUnited has its own dark gradient, keeps the layout and respects accent choice", async (t) => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  t.after(() => page.close());
  await page.goto(fixture.url);
  const theme = page.locator("#appearance-theme");
  const open = page.locator("#appearance-open");
  const close = page.locator("#appearance-close");
  const root = page.locator("html");
  const chrome = page.locator(".console-bar");
  const header = page.locator(".panel-header").first();
  const mark = () =>
    page
      .locator(".source-bar")
      .evaluate((el) => getComputedStyle(el, "::before").content);
  const layout = await layoutState(page);
  const image = (locator) =>
    locator.evaluate((element) => getComputedStyle(element).backgroundImage);
  const statusTokens = () =>
    root.evaluate((el) =>
      ["--warning", "--error", "--series-0"].map((key) =>
        el.style.getPropertyValue(key),
      ),
    );

  await open.click();
  await theme.selectOption("modern");
  const status = await statusTokens();
  assert.equal(await image(chrome), "none");
  await theme.selectOption({ label: "SPbUnited" });
  assert.equal(await root.getAttribute("data-accent"), "teal");
  assert.equal(
    await root.evaluate((el) => el.style.getPropertyValue("--accent")),
    "#71e5dd",
  );
  assert.match(await image(chrome), /linear-gradient/);
  assert.equal(await image(header), "none");
  assert.equal(await mark(), "none");
  assert.deepEqual(await statusTokens(), status);
  await page.locator('[data-accent-choice="amber"]').click();
  assert.equal(await root.getAttribute("data-accent"), "amber");
  await close.click();
  assert.deepEqual(await layoutState(page), layout);

  await page.reload();
  assert.equal(await root.getAttribute("data-theme"), "spbunited");
  assert.equal(await root.getAttribute("data-accent"), "amber");
  assert.match(await image(chrome), /linear-gradient/);
  await open.click();
  await theme.selectOption("graphite");
  await close.click();
  assert.equal(await image(chrome), "none");
  assert.equal(await image(header), "none");
});

test("all three presets apply typography, density and chrome across window sizes", async (t) => {
  const page = await fixture.browser.newPage();
  t.after(() => page.close());
  await page.goto(fixture.url);
  const controls = page.locator("#appearance-open");
  const theme = page.locator("#appearance-theme");
  const prefs = [
    {
      id: "graphite",
      dialog: 365,
      sim: "406px",
      header: "30px",
      tab: "11px",
      radius: "4px",
      row: "3px",
      swatch: "50%",
      icon: "none",
      frame: "1px",
    },
    {
      id: "modern",
      dialog: 416,
      sim: "474px",
      header: "30px",
      tab: "12px",
      radius: "3px",
      row: "4px",
      swatch: "5px",
      icon: "inline-flex",
      frame: "0px",
    },
    {
      id: "spbunited",
      dialog: 432,
      sim: "462px",
      header: "32px",
      tab: "12px",
      radius: "5px",
      row: "4px",
      swatch: "7px",
      icon: "inline-flex",
      frame: "0px",
    },
  ];
  for (const [width, height] of [
    [1440, 900],
    [800, 600],
    [480, 520],
  ]) {
    await page.setViewportSize({ width, height });
    const layout = await layoutState(page);
    for (const expected of prefs) {
      await controls.click();
      await theme.selectOption(expected.id);
      const measured = await page.evaluate(() => {
        const get = (selector) =>
          getComputedStyle(document.querySelector(selector));
        const dialog = document
          .querySelector("#appearance-dialog")
          .getBoundingClientRect();
        return {
          id: document.documentElement.dataset.theme,
          dialog: dialog.width,
          sim: get("html").getPropertyValue("--ui-sim-dialog-width"),
          header: get(".panel-header").height,
          tab: get(".subtab").fontSize,
          radius: get(".panel").borderRadius,
          row: get("td").paddingTop,
          swatch: get(".accent-swatch-color").borderRadius,
          icon: get(".grip-icon").display,
          frame: get(".joystick-values div").borderTopWidth,
          page: document.documentElement.scrollWidth,
          inside:
            dialog.left >= 0 &&
            dialog.right <= innerWidth &&
            dialog.top >= 0 &&
            dialog.bottom <= innerHeight,
        };
      });
      assert.deepEqual(measured, { ...expected, page: width, inside: true });
      await page.locator("#appearance-close").click();
      assert.deepEqual(await layoutState(page), layout);
    }
  }
});
