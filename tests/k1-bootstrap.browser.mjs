import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
test("SSH password is scoped to an explicit connection and immediately cleared", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 580, height: 600 },
  });
  try {
    await page.addInitScript(() => {
      const profile = { id: "blue", label: "K1 test", canPrepareBridges: true };
      window.isTauri = true;
      window.connectArgs = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 0,
        invoke: async (method, args) => {
          if (method === "k1_list_profiles")
            return {
              readerAvailable: true,
              profiles: [profile, { id: "dds", label: "DDS" }],
            };
          if (method === "k1_connect_pinned") {
            window.connectArgs.push(args);
            return { connection: { status: "unavailable" } };
          }
          return null;
        },
      };
    });
    await page.goto(fixture.url);
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-profile").selectOption("blue");
    const details = page.locator("#k1-bridge-setup");
    const password = page.locator("#k1-bridge-password");
    await details.locator("summary").click();
    await password.fill("mock-secret");
    await page.locator("#k1-profile").selectOption("dds");
    assert.equal(await details.isVisible(), false);
    assert.equal(await password.inputValue(), "");
    await page.locator("#k1-profile").selectOption("blue");
    await details.locator("summary").click();
    await password.fill("mock-secret");
    await page.locator('#k1-profile-form button[type="submit"]').click();
    await page.waitForFunction(() => window.connectArgs.length === 1);
    assert.equal(await password.inputValue(), "");
    await page.locator('#k1-profile-form button[type="submit"]').click();
    assert.deepEqual(await page.evaluate(() => window.connectArgs), [
      { robotId: "blue", bridgePassword: "mock-secret" },
      { robotId: "blue" },
    ]);
  } finally {
    await page.close();
  }
});
