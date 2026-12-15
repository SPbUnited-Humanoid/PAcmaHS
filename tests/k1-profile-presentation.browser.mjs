import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openSources } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
test("duplicate K1 names retain the selected ID and long names fit a small window", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 480, height: 520 },
  });
  try {
    await page.addInitScript(() => {
      window.isTauri = true;
      const label = "W".repeat(80);
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (method, args) => {
          if (method === "plugin:event|listen") return 7;
          if (method === "k1_list_profiles")
            return {
              readerAvailable: true,
              profiles: [
                { id: "blue", label },
                { id: "red", label },
                { id: "other", label: "K1 один" },
              ],
            };
          if (method === "k1_connect_pinned") window.selectedId = args.robotId;
          if (method === "k1_connect_pinned" || method === "k1_get_snapshot") {
            if (!window.selectedId)
              return { connection: { status: "disconnected" }, head: {} };
            return {
              connection: { status: "connected", source: "stock_sdk" },
              profile: { id: window.selectedId, label },
              joints: {
                status: "available",
                sample: {
                  receivedAtMs: Date.now(),
                  value: [{ index: 0, name: "head_yaw_joint" }],
                },
              },
              head: {},
            };
          }
          return null;
        },
      };
    });
    await page.goto(fixture.url);
    const sidebar = page.locator("#source-toggle");
    await openSources(page);
    const dialog = page.locator("#k1-new-dialog");
    assert.equal(await sidebar.isVisible(), true);
    assert.equal(await dialog.isVisible(), false);
    await page
      .getByRole("button", { name: "Новый робот", exact: true })
      .click();
    await dialog.waitFor();
    assert.equal(await page.locator("#k1-new-form").isVisible(), true);
    assert.equal(await page.locator("#k1-saved-form").isVisible(), false);
    await page.locator("#k1-new-cancel").click();
    assert.equal(await sidebar.isVisible(), true);
    await page
      .getByRole("button", { name: "Карта поведения", exact: true })
      .click();
    assert.equal(await sidebar.isVisible(), true);
    await page.getByRole("button", { name: "Booster K1", exact: true }).click();
    await openSources(page);
    await page.locator(`[data-k1-profile-id="${"red"}"]`).click();
    const fits = () =>
      page
        .locator("#connection")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    assert.ok(
      await fits(),
      "the profile picker must not require horizontal scrolling",
    );
    const option = (id) =>
      page.locator(`#k1-profile option[value="${id}"]`).textContent();
    assert.match(await option("blue"), /^blue/);
    assert.match(await option("red"), /^red/);
    assert.equal(await option("other"), "K1 один");
    await page.locator('#k1-profile-form button[type="submit"]').click();
    await page.locator("#state").filter({ hasText: "red" }).waitFor();
    assert.equal(await page.evaluate(() => window.selectedId), "red");
    await page.locator('[data-panel="head"] button.close').click();
    const pad = await page.locator("#dualsense").boundingBox();
    assert.ok(pad && pad.x + pad.width <= 480);
    assert.ok(
      await page
        .locator("#notice")
        .evaluate(
          (el) => el.textContent && el.clientWidth >= el.scrollWidth - 1,
        ),
    );
    assert.equal(await sidebar.isVisible(), true);
    await openSources(page);
    assert.ok(await fits(), "the full active profile name must wrap");
    assert.match(
      await page.locator("#session-details").textContent(),
      /red.*W{80}/,
    );
  } finally {
    await page.close();
  }
});
