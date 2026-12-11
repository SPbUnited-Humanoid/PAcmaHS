import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
test("only a selected local K1 profile connects; disconnect clears samples", async () => {
  const page = await fixture.browser.newPage();
  try {
    await page.addInitScript(() => {
      window.isTauri = true;
      window.requests = [];
      const connected = {
        connection: { status: "connected" },
        head: {
          feedback: {
            status: "available",
            sample: { value: { pitchRad: 0.13, yawRad: 0.21 } },
          },
        },
        joints: {
          status: "available",
          sample: { value: [{ name: "test_joint", index: 0 }] },
        },
        battery: { status: "available", sample: { value: { percent: 42 } } },
      };
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (method, args) => {
          if (method === "plugin:event|listen") return 7;
          if (
            [
              "sync_layout_menu",
              "check_app_update",
              "dualsense_snapshot",
            ].includes(method)
          )
            return null;
          if (method === "k1_list_profiles")
            return {
              readerAvailable: true,
              profiles: [
                { id: "field-one", label: "K1 один" },
                { id: "field-two", label: "K1 два" },
              ],
            };
          window.requests.push([method, args]);
          if (method === "k1_connect_pinned" || method === "k1_get_snapshot")
            return connected;
          if (method === "k1_disconnect")
            return { connection: { status: "disconnected" }, head: {} };
          throw new Error(method);
        },
      };
    });
    await page.goto(fixture.url);
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-profile").selectOption("field-two");
    assert.deepEqual(await page.evaluate(() => window.requests), []);
    await page.locator("#k1-profile-form button").click();
    await page
      .locator("#state")
      .filter({ hasText: "K1 два · только чтение · заряд 42%" })
      .waitFor();
    assert.deepEqual(await page.evaluate(() => window.requests[0]), [
      "k1_connect_pinned",
      { robotId: "field-two" },
    ]);
    await page.getByText("test_joint").waitFor();
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-stop").click();
    await page.getByText("Нет подключения.", { exact: true }).waitFor();
    await page.locator('[data-page="dashboard"]').click();
    assert.equal(await page.getByText("test_joint").count(), 0);
  } finally {
    await page.close();
  }
});
