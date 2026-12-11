import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
test("startup notification card can be dismissed and reopened; installation is a separate action", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 480, height: 520 },
  });
  try {
    await page.addInitScript(() => {
      window.isTauri = true;
      window.updaterCalls = [];
      window.updateHandlers = {};
      let callbackId = 0;
      const callbacks = {};
      window.__TAURI_INTERNALS__ = {
        transformCallback: (handler) => {
          callbacks[++callbackId] = handler;
          return callbackId;
        },
        invoke: async (method, args) => {
          if (method === "plugin:event|listen") {
            window.updateHandlers[args.event] = callbacks[args.handler];
            return args.handler;
          }
          window.updaterCalls.push(method);
          if (method === "check_app_update")
            return { current: "0.2.0", version: "0.3.0" };
          if (method === "download_app_update") {
            return new Promise((resolve) => {
              window.completeUpdateDownload = resolve;
            });
          }
          if (method === "open_update_notes") return;
          if (method === "install_app_update")
            throw "Отключись от робота перед установкой.";
        },
      };
    });
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Обновление PAcmaHS" });
    await card.waitFor();
    assert.match(await card.textContent(), /0\.2\.0 → 0\.3\.0/);
    const box = await card.boundingBox();
    assert.ok(
      box.x > 0 && box.x + box.width <= 480 && box.y + box.height < 520,
    );
    await card.getByRole("button", { name: "Закрыть уведомление" }).click();
    await card.waitFor({ state: "hidden" });
    await page.evaluate(() =>
      window.updateHandlers["app-update-check"]({ payload: null }),
    );
    await card.waitFor();
    await card.getByRole("link", { name: "Что нового" }).click();
    await card.getByRole("button", { name: "Обновить", exact: true }).click();
    const buttonBounds = await card
      .locator(".app-update-install")
      .boundingBox();
    await page.waitForFunction(() => window.completeUpdateDownload);
    await page.evaluate(() =>
      window.updateHandlers["app-update-progress"]({
        payload: { received: 51, total: 100 },
      }),
    );
    await card.getByText("Скачиваем обновление… 51%").waitFor();
    assert.equal(
      await card.getByRole("progressbar").getAttribute("value"),
      "51",
    );
    assert.deepEqual(await card.boundingBox(), box);
    await page.evaluate(() => window.completeUpdateDownload());
    const install = card.getByRole("button", {
      name: "Установить и перезапустить",
    });
    await install.waitFor();
    assert.deepEqual(await card.boundingBox(), box);
    assert.deepEqual(await install.boundingBox(), buttonBounds);
    assert.deepEqual(
      await page.evaluate(() =>
        window.updaterCalls.filter((x) => /app_update|update_notes/.test(x)),
      ),
      [
        "check_app_update",
        "check_app_update",
        "open_update_notes",
        "download_app_update",
      ],
    );
    await install.click();
    await card.getByText("Отключись от робота перед установкой.").waitFor();
    assert.ok(await install.isEnabled());
    assert.deepEqual(await card.boundingBox(), box);
  } finally {
    await page.close();
  }
});

test("normal web workspace never offers a native update", async () => {
  const page = await fixture.browser.newPage();
  try {
    await page.goto(fixture.url);
    assert.equal(await page.locator("#app-update").count(), 0);
  } finally {
    await page.close();
  }
});
