import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openDemo } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const saved = "Узкий & рабочий";
const choice = "select:s:" + saved;

test("native layout menu manages the same workspace and removes duplicate controls", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 800, height: 620 },
  });
  try {
    await page.addInitScript(() => {
      window.isTauri = true;
      const callbacks = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: (handler) => callbacks.push(handler) - 1,
        invoke: async (method, args) => {
          if (method === "check_app_update") return null;
          if (method === "k1_connect" || method === "k1_disconnect")
            return {
              connection: {
                status: method === "k1_connect" ? "demo" : "disconnected",
              },
              head: {},
            };
          if (method === "export_layout_backup") {
            window.layoutExport = JSON.parse(args.contents);
            return "/Downloads/pacmahs-layout.json";
          }
          if (method === "plugin:event|listen") {
            if (args.event === "workspace-layout-action")
              window.onLayout = callbacks[args.handler];
            return 7;
          }
          if (method === "sync_layout_menu") {
            window.layoutMenu = args;
            return;
          }
          throw new Error(method);
        },
      };
    });
    const native = (action) =>
      page.evaluate((payload) => window.onLayout({ payload }), action);
    const selected = (choice) =>
      page.waitForFunction(
        (choice) =>
          window.layoutMenu?.entries.some(
            (entry) => entry.choice === choice && entry.selected,
          ),
        choice,
      );
    await page.goto(fixture.url);
    await page.locator("[data-native-layouts]").waitFor();
    assert.equal(await page.locator("#layouts").isVisible(), false);
    assert.equal(await page.locator("#appearance-open").isVisible(), true);
    assert.equal(await page.locator("#save").isVisible(), false);
    assert.equal(await page.locator("#add").isVisible(), false);
    assert.equal(await page.locator(".backup").isVisible(), false);
    assert.equal(await page.locator("#demo").isVisible(), false);
    assert.equal(await page.locator(".toolbar").isVisible(), false);
    await page.setViewportSize({ width: 1440, height: 900 });
    const checkCanvasFillsDashboard = async () => {
      const [dashboard, canvas] = await Promise.all(
        ["#dashboard", "#canvas"].map((selector) =>
          page.locator(selector).boundingBox(),
        ),
      );
      assert.ok(dashboard && canvas);
      assert.ok(
        Math.abs(dashboard.y + dashboard.height - (canvas.y + canvas.height)) <
          1,
      );
    };
    await checkCanvasFillsDashboard();
    await page.locator('[data-page="behavior-map"]').click();
    assert.equal(await page.locator("#behavior-map").isVisible(), true);
    await page.locator('[data-map-zoom="in"]').click();
    const map = page.locator("#behavior-map svg.behavior-map-art");
    const width = await map.evaluate((svg) => svg.clientWidth);
    await native("appearance");
    await pickAccent(page, "teal");
    await native("demo"); // A second menu command cannot change the active view under a dialog.
    await page.locator("#appearance-close").click();
    assert.equal(
      await page.locator("html").getAttribute("data-accent"),
      "teal",
    );
    assert.equal(await map.isVisible(), true);
    assert.equal(await map.evaluate((svg) => svg.clientWidth), width);
    assert.equal(await page.evaluate(() => window.layoutMenu.demo), false);
    assert.ok(
      await page.evaluate(() =>
        window.layoutMenu.panels.some(
          ({ id, opened }) => id === "behavior" && !opened,
        ),
      ),
    );
    await native("add:behavior");
    await page.locator('[data-panel="behavior"]').waitFor();
    assert.equal(await page.locator("#dashboard").isVisible(), true);
    await native("add:k1control");
    await page.locator('[data-panel="k1control"]').waitFor();
    await page.waitForFunction(() =>
      window.layoutMenu.panels.some(
        ({ id, opened }) => id === "k1control" && opened,
      ),
    );
    const motorLayout = await page.evaluate(
      () =>
        window.layoutMenu.entries.find(
          ({ label }) => label === "Карта моторов K1",
        ).choice,
    );
    await native(motorLayout);
    await selected(motorLayout);
    await checkCanvasFillsDashboard();
    await native("select:p:0");
    await selected("select:p:0");
    await native("select:current");
    await selected("select:current");
    await page.setViewportSize({ width: 800, height: 620 });
    assert.equal(await page.locator("#source-toggle").isVisible(), true);
    await native("connection");
    await page.locator("#k1-new-dialog").waitFor();
    assert.equal(await page.locator("#k1-new-form").isVisible(), true);
    await page.locator("#k1-new-cancel").click();
    assert.equal(await page.locator("#source-toggle").isVisible(), true);
    await native("demo");
    await page.waitForFunction(() => window.layoutMenu.demo);
    assert.equal(await page.locator("#dashboard").isVisible(), true);
    await native("demo");
    await page.waitForFunction(() => !window.layoutMenu.demo);
    await native("import");
    await page.locator("#import-dialog").waitFor();
    await page.locator("#import-dialog [value=cancel]").click();
    await native("export");
    await page.waitForFunction(() => !!window.layoutExport?.active);
    await selected("select:current");
    assert.equal(
      await page.evaluate(() => window.layoutMenu.hasSavedSelection),
      false,
    );
    await native("save");
    await page.locator("#name").fill(saved);
    await page.locator("#save-dialog .primary").click();
    await selected(choice);
    assert.equal(
      await page.evaluate(() => window.layoutMenu.hasSavedSelection),
      true,
    );

    await page.locator('[data-panel="head"] button.close').click();
    await native("update");
    await native("select:p:0");
    await selected("select:p:0");
    await page.locator('[data-panel="head"]').waitFor();
    await native(choice);
    await selected(choice);
    assert.equal(await page.locator("#dashboard").isVisible(), true);
    assert.equal(await page.locator('[data-panel="head"]').count(), 0);

    await page.reload();
    await selected(choice);
    await native("delete");
    await page.locator("#confirm-dialog").evaluate((dialog) => {
      dialog.addEventListener(
        "close",
        () => {
          window.cancelledLayoutDelete = true;
        },
        { once: true },
      );
    });
    await page.locator("#confirm-dialog [value=cancel]").click();
    await page.waitForFunction(() => window.cancelledLayoutDelete);
    await selected(choice);
    await native("delete");
    await page.locator("#confirm-dialog [value=accept]").click();
    await selected("select:current");
    assert.equal(
      await page.evaluate(
        (choice) => window.layoutMenu.entries.some((e) => e.choice === choice),
        choice,
      ),
      false,
    );
    assert.equal(await page.locator('[data-panel="head"]').count(), 0);
    await page.waitForFunction(() =>
      window.layoutMenu.panels.some(
        ({ id, opened }) => id === "head" && !opened,
      ),
    );
    await native("add:head");
    await page.locator('[data-panel="head"]').waitFor();
    await page.waitForFunction(() =>
      window.layoutMenu.panels.some(
        ({ id, opened }) => id === "head" && opened,
      ),
    );
    await native("add:head");
    assert.equal(await page.locator('[data-panel="head"]').count(), 1);
  } finally {
    await page.close();
  }
});

test("desktop leaves browser controls available when menu synchronization fails", async () => {
  const page = await fixture.browser.newPage();
  try {
    await page.addInitScript(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (method) => {
          if (method === "plugin:event|listen") return 1;
          window.menuAttempted = true;
          throw new Error("no native menu");
        },
      };
    });
    await page.goto(fixture.url);
    await page.waitForFunction(() => window.menuAttempted);
    assert.equal(await page.locator("#layouts").isVisible(), true);
    assert.equal(await page.locator("#appearance-open").isVisible(), true);
    await page.locator("#save").click();
    await page.locator("#save-dialog").waitFor();
  } finally {
    await page.close();
  }
});

// Keep these on the same Vite/browser worker as the desktop menu bridge.
const preference = "pacmahs.appearance";
const pickAccent = (page, id) =>
  page.locator(`#appearance-accent [data-accent-choice="${id}"]`).click();
const currentAccent = (page) =>
  page.locator("#appearance-accent input:checked").inputValue();
const readAppearance = (page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)), preference);

test("Appearance shows separate color swatches and supports keyboard navigation", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 480, height: 520 },
  });
  try {
    await page.goto(fixture.url);
    await page.locator("#appearance-open").click();
    const palette = page.getByRole("group", { name: "Акцент" });
    assert.equal(await palette.count(), 1);
    const choices = palette.getByRole("radio");
    assert.equal(await choices.count(), 5);
    const defaultChoice = palette.getByRole("radio", { name: "Как в теме" });
    assert.equal(await defaultChoice.isChecked(), true);
    assert.equal(
      new Set(
        await palette
          .locator(".accent-swatch-color")
          .evaluateAll((nodes) =>
            nodes.map((node) => getComputedStyle(node).backgroundColor),
          ),
      ).size,
      4,
    );
    await defaultChoice.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await palette.getByRole("radio", { name: "Фиолетовый" }).isChecked(),
      true,
    );
    await page.keyboard.press("ArrowRight");
    assert.equal(
      await palette.getByRole("radio", { name: "Бирюзовый" }).isChecked(),
      true,
    );
    assert.equal(
      await page.locator("html").getAttribute("data-accent"),
      "teal",
    );
    assert.equal(
      await page.locator("#appearance-accent-name").textContent(),
      "Бирюзовый",
    );
  } finally {
    await page.close();
  }
});

test("Appearance applies each accent live, preserves the dashboard and remembers the selection", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  try {
    await page.goto(fixture.url);
    const root = page.locator("html");
    assert.equal(await root.getAttribute("data-theme"), "graphite");
    await page.locator("#layouts").selectOption("p:0");
    await openDemo(page);
    await page.locator("#k1-stop").waitFor();
    const dashboard = () =>
      page.evaluate(() => ({
        layout: localStorage.getItem("pacmahs.workspace.layouts"),
        state: document.querySelector("#state").textContent,
        gamepad: getComputedStyle(document.querySelector("#dualsense")).color,
        chart: Array.from(
          document.querySelectorAll(".plot .series"),
          (el) => getComputedStyle(el).stroke,
        ),
      }));
    const before = await dashboard();
    assert.ok(before.layout && before.chart.length);
    const stick = await page
      .locator('[data-panel="motion"] .joystick-pad i')
      .first()
      .elementHandle();
    const tabInk = () =>
      page
        .locator('.tabs [aria-current="page"]')
        .evaluate((el) => getComputedStyle(el).borderBottomColor);
    const initial = await tabInk();
    await page.locator("#appearance-open").click();
    assert.equal(
      await page.locator("#appearance-theme").inputValue(),
      "graphite",
    );
    assert.equal(await currentAccent(page), "");
    const colors = new Set();
    for (const id of ["violet", "teal", "amber", "blue"]) {
      await pickAccent(page, id);
      assert.equal(await root.getAttribute("data-accent"), id);
      const ink = await tabInk();
      colors.add(ink);
      assert.equal(
        await stick.evaluate(
          (el) => el.isConnected && getComputedStyle(el).backgroundColor,
        ),
        ink,
      );
      assert.deepEqual(await dashboard(), before);
    }
    assert.equal(colors.size, 4);
    await page.keyboard.press("Escape");
    await page.locator("#appearance-dialog").waitFor({ state: "hidden" });
    assert.deepEqual(await readAppearance(page), {
      version: 1,
      themeId: "graphite",
      accentId: "blue",
    });
    const blue = await tabInk();
    await page.reload();
    assert.equal(await tabInk(), blue);
    await page.locator("#appearance-open").click();
    assert.equal(await currentAccent(page), "blue");
    await pickAccent(page, "");
    await page.locator("#appearance-close").click();
    assert.equal(await tabInk(), initial);
    assert.equal((await readAppearance(page)).accentId, null);
  } finally {
    await page.close();
  }
});

test("Appearance falls back without rewriting damaged or future preferences", async () => {
  const page = await fixture.browser.newPage();
  try {
    await page.goto(fixture.url);
    for (const raw of [
      "{",
      '{"version":1,"themeId":"missing","accentId":"missing"}',
      '{"version":2,"themeId":"future","accentId":"blue"}',
    ]) {
      await page.evaluate(
        ([key, data]) => localStorage.setItem(key, data),
        [preference, raw],
      );
      await page.reload();
      await page.locator("#appearance-open").click();
      assert.equal(
        await page.locator("#appearance-theme").inputValue(),
        "graphite",
      );
      assert.equal(await currentAccent(page), "");
      assert.equal(
        await page.evaluate((key) => localStorage.getItem(key), preference),
        raw,
      );
      await page.locator("#appearance-close").click();
    }
  } finally {
    await page.close();
  }
});

test("Appearance remains usable in the smallest window when storage fails", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 480, height: 520 },
  });
  try {
    await page.addInitScript((key) => {
      for (const method of ["getItem", "setItem"]) {
        const original = Storage.prototype[method];
        Storage.prototype[method] = function (name, ...args) {
          if (name === key)
            throw new DOMException("Storage blocked", "SecurityError");
          return original.call(this, name, ...args);
        };
      }
    }, preference);
    await page.goto(fixture.url);
    // Reproduce the wider font metrics seen in Ubuntu WebKit.
    await page.addStyleTag({
      content:
        ':root { font-family: "DejaVu Sans", sans-serif; } .tabs button { letter-spacing: 0.06em; }',
    });
    const open = page.locator("#appearance-open");
    assert.ok(
      await open.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.left >= 0 &&
          r.right <= innerWidth + 1 &&
          r.top >= 0 &&
          r.bottom <= innerHeight
        );
      }),
    );
    await open.click();
    await pickAccent(page, "teal");
    assert.equal(await page.locator("#appearance-status").isVisible(), true);
    assert.ok(
      await page
        .locator("#appearance-dialog")
        .evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.scrollHeight <= el.clientHeight,
        ),
    );
    await page.locator("#appearance-close").click();
    await open.click();
    assert.equal(await currentAccent(page), "teal");
  } finally {
    await page.close();
  }
});
