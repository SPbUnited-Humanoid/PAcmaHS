import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function openUpdater(page, deferCheck = false) {
  await page.addInitScript((deferCheck) => {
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
        if (method === "check_app_update" && deferCheck) {
          return new Promise((resolve, reject) => {
            window.resolveUpdateCheck = resolve;
            window.rejectUpdateCheck = reject;
          });
        }
        if (method === "check_app_update")
          return { current: "0.2.0", version: "0.3.0" };
        if (method === "download_app_update") {
          window.downloadId = args?.downloadId;
          return new Promise((resolve, reject) => {
            window.completeUpdateDownload = () => resolve("downloaded");
            window.stallUpdateDownload = () =>
              reject("Загрузка не отвечает. Попробуй ещё раз.");
            window.cancelUpdateDownload = () => resolve("cancelled");
          });
        }
        if (method === "cancel_app_update_download") {
          if (args.downloadId !== window.downloadId) return false;
          window.cancelUpdateDownload();
          return true;
        }
        if (method === "open_update_notes") return;
        if (method === "install_app_update")
          throw "Отключись от робота перед установкой.";
      },
    };
  }, deferCheck);
  await page.goto(fixture.url);
}

for (const [result, expected] of [
  ["none", "Новых обновлений нет."],
  ["error", "Нет связи с сервером."],
  ["available", ""],
]) {
  test(`manual checks join a pending startup check and report its result: ${result}`, async () => {
    const page = await fixture.browser.newPage();
    try {
      await openUpdater(page, true);
      await page.waitForFunction(
        () =>
          window.resolveUpdateCheck &&
          window.updateHandlers["app-update-check"],
      );
      const notice = page.locator("#notice");
      assert.equal(await notice.textContent(), "");
      await page.evaluate(() => {
        const check = () =>
          window.updateHandlers["app-update-check"]({ payload: null });
        check();
        check();
      });
      assert.equal(await notice.textContent(), "Проверяем обновления…");
      await page.evaluate((result) => {
        if (result === "error")
          window.rejectUpdateCheck("Нет связи с сервером.");
        else
          window.resolveUpdateCheck(
            result === "none" ? null : { current: "0.2.0", version: "0.3.0" },
          );
      }, result);
      if (result === "available") await page.locator("#app-update").waitFor();
      await page.waitForFunction(
        (text) => document.querySelector("#notice").textContent === text,
        expected,
      );
      assert.equal(
        await page.locator("#app-update").isVisible(),
        result === "available",
      );
      assert.equal(
        await page.evaluate(
          () =>
            window.updaterCalls.filter((x) => x === "check_app_update").length,
        ),
        1,
      );
    } finally {
      await page.close();
    }
  });
}

test("startup notification card can be dismissed and reopened; installation is a separate action", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 480, height: 520 },
  });
  try {
    await openUpdater(page);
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
    const feedback = card.locator(".app-update-feedback");
    assert.equal(await feedback.isVisible(), false);
    await card.getByRole("button", { name: "Обновить", exact: true }).click();
    await feedback.waitFor();
    const expanded = await card.boundingBox();
    assert.ok(expanded.height > box.height);
    assert.equal(expanded.y + expanded.height, box.y + box.height);
    const buttonBounds = await card
      .locator(".app-update-install")
      .boundingBox();
    await page.waitForFunction(() => window.completeUpdateDownload);
    const updateProgress = (payload) =>
      page.evaluate(
        (payload) =>
          window.updateHandlers["app-update-progress"]({
            payload: { downloadId: window.downloadId, ...payload },
          }),
        payload,
      );
    await updateProgress({
      received: 51000000,
      total: null,
      bytesPerSecond: null,
    });
    await card.getByText("51 МБ скачано", { exact: true }).waitFor();
    await card.getByText("Измеряем скорость…").waitFor();
    assert.equal(
      await card.getByRole("progressbar").getAttribute("value"),
      null,
    );
    await updateProgress({
      received: 51000000,
      total: 100000000,
      bytesPerSecond: 3200000,
    });
    await card.getByText("51 МБ из 100 МБ", { exact: true }).waitFor();
    await card.getByText("3,2 МБ/с", { exact: true }).waitFor();
    assert.equal(
      await card.getByRole("progressbar").getAttribute("value"),
      "51",
    );
    assert.deepEqual(await card.boundingBox(), expanded);
    await page.evaluate(() => window.completeUpdateDownload());
    const install = card.getByRole("button", {
      name: "Установить",
    });
    await install.waitFor();
    assert.deepEqual(await card.boundingBox(), expanded);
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
    assert.deepEqual(await card.boundingBox(), expanded);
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

test("a stalled or cancelled download can restart without showing stale progress", async () => {
  const page = await fixture.browser.newPage();
  try {
    await openUpdater(page);
    page.setDefaultTimeout(4500);
    const card = page.getByRole("region", { name: "Обновление PAcmaHS" });
    await card.getByRole("button", { name: "Обновить", exact: true }).click();
    const first = await page.evaluate(() => window.downloadId);
    await card.getByRole("link", { name: "Что нового" }).click();
    await page.waitForFunction(() =>
      window.updaterCalls.includes("open_update_notes"),
    );
    await card.getByRole("button", { name: "Отменить загрузку" }).click();
    await card.getByText("Загрузка отменена.").waitFor();
    await card.getByRole("button", { name: "Обновить", exact: true }).click();
    await page.waitForFunction(
      (id) => window.downloadId && window.downloadId !== id,
      first,
    );
    await page.evaluate(
      (id) =>
        window.updateHandlers["app-update-progress"]({
          payload: {
            downloadId: id,
            received: 71000000,
            total: null,
            bytesPerSecond: null,
          },
        }),
      first,
    );
    assert.doesNotMatch(await card.textContent(), /71 МБ/);
    await page.evaluate(() => window.stallUpdateDownload());
    await card.getByText("Загрузка не отвечает. Попробуй ещё раз.").waitFor();
    assert.equal(
      await card.getByRole("button", { name: "Установить" }).count(),
      0,
    );
    await card.getByRole("button", { name: "Обновить", exact: true }).click();
    await page.evaluate(() => window.completeUpdateDownload());
    await card.getByRole("button", { name: "Установить" }).waitFor();
  } finally {
    await page.close();
  }
});
