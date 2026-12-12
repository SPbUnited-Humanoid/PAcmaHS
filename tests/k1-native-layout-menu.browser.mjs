import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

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
    await native("connection");
    assert.equal(await page.locator("#connection").isVisible(), true);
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
    await page.locator('[data-page="connection"]').click();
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
    await page.locator("#save").click();
    await page.locator("#save-dialog").waitFor();
  } finally {
    await page.close();
  }
});
