import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openSources } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function setup(t, width = 1280) {
  const page = await fixture.browser.newPage({
    viewport: { width, height: 800 },
  });
  t.after(() => page.close());
  await page.addInitScript(() => {
    window.isTauri = true;
    window.audioCalls = [];
    window.audioMode = "normal";
    const profiles = [
      { id: "field-one", label: "K1 один" },
      { id: "field-two", label: "K1 два" },
    ];
    const missing = { status: "unavailable", reason: "no_sample" };
    let robot,
      playingId = null;
    let volume = 42,
      seeks = 0,
      progressCallback;
    const library = Object.fromEntries(
      profiles.map(({ id }) => [
        id,
        [
          {
            id: "a1",
            name: id + " длинная композиция ".repeat(6),
            durationMs: 65000,
          },
        ],
      ]),
    );
    const snapshot = () =>
      robot
        ? {
            connection: { status: "connected", source: "stock_sdk" },
            profile: robot,
            stockPreviewAtMs: Date.now(),
            joints: missing,
            battery: missing,
            imu: missing,
            odometry: missing,
            temperatures: missing,
            head: { feedback: missing },
          }
        : { connection: { status: "disconnected" } };
    const callbacks = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      transformCallback: (f) => callbacks.push(f) - 1,
      invoke: async (method, args) => {
        if (method === "plugin:event|listen") {
          if (args.event === "k1-audio-progress")
            progressCallback = callbacks[args.handler];
          if (args.event === "workspace-layout-action")
            window.onLayout = callbacks[args.handler];
          return 7;
        }
        if (method === "k1_list_profiles")
          return { readerAvailable: true, profiles };
        if (method === "k1_connect_pinned") {
          robot = profiles.find((p) => p.id === args.robotId);
          return snapshot();
        }
        if (method === "k1_get_snapshot") return snapshot();
        if (method === "k1_disconnect") {
          robot = null;
          return snapshot();
        }
        if (method !== "k1_audio") return null;
        const { action, robotId } = args;
        window.audioCalls.push(args);
        if (
          ["offline", "credentials"].includes(window.audioMode) &&
          action.type === "list"
        )
          throw { kind: "connection", message: "Нет связи" };
        if (window.audioMode === "offline" && action.type === "connect")
          throw { kind: "not_installed", message: "Модуль не установлен" };
        if (window.audioMode === "credentials" && action.type === "connect") {
          if (!args.ssh)
            throw {
              kind: "credentials",
              username: "booster",
              message: "Нужен пароль SSH",
            };
          if (args.ssh.password !== "fixture-pass")
            throw { kind: "credentials", message: "Неверный пароль" };
          window.audioMode = "offline";
          throw { kind: "not_installed", message: "Модуль не установлен" };
        }
        const items = library[robotId];
        if (window.audioMode === "v1" && action.type !== "update")
          throw { kind: "version_mismatch", message: "Нужно обновить модуль" };
        if (
          ["install", "update", "upload"].includes(action.type) &&
          args.operationId
        ) {
          progressCallback?.({
            payload: {
              robotId,
              operationId: args.operationId,
              stage: "uploading",
              received: 512,
              total: 1024,
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        if (action.type === "install" || action.type === "update")
          window.audioMode = "normal";
        if (action.type === "volume") volume = action.volume;
        if (action.type === "play") {
          playingId = action.id;
          seeks = 0;
        }
        if (action.type === "stop") playingId = null;
        if (action.type === "delete")
          items.splice(
            items.findIndex((x) => x.id === action.id),
            1,
          );
        if (action.type === "upload")
          items.push({ id: "a2", name: action.name, durationMs: 500 });
        const result = structuredClone({
          version: 2,
          volume,
          playingId,
          ...(action.type === "status" ? {} : { tracks: items }),
          playback: playingId
            ? { id: playingId, durationMs: 65000, positionMs: seeks++ * 2000 }
            : null,
        });
        if (window.audioMode === "defer" && action.type === "list") {
          window.audioMode = "normal";
          return new Promise((resolve) => {
            window.finishAudio = () => resolve(result);
          });
        }
        return result;
      },
    };
  });
  await page.goto(fixture.url);
  await page.waitForFunction(() => typeof window.onLayout === "function");
  await page.evaluate(() => window.onLayout({ payload: "add:audio" }));
  const panel = page.locator('[data-panel="audio"]');
  await panel.waitFor();
  return { page, panel };
}
async function connect(page, id) {
  await openSources(page);
  await page.locator(`[data-k1-profile-id="${id}"]`).click();
  await page.locator('#k1-profile-form button[type="submit"]').click();
}
const actions = (page) =>
  page.evaluate(() => window.audioCalls.map(({ action }) => action));

test("audio library follows a physical profile and handles play, stop, upload and removal", async (t) => {
  const { page, panel } = await setup(t);
  await connect(page, "field-one");
  await panel.getByText(/^field-one длинная/).waitFor();
  await panel.getByText("1:05", { exact: true }).waitFor();
  assert.equal((await actions(page))[0].type, "list");
  await panel.getByRole("button", { name: /обновить/i }).click();
  await page.waitForFunction(
    () => window.audioCalls.filter((x) => x.action.type === "list").length >= 2,
  );
  await panel
    .getByRole("button", { name: /Играть:/ })
    .first()
    .click();
  await page.waitForFunction(() =>
    window.audioCalls.some((x) => x.action.type === "play"),
  );
  await panel.getByRole("button", { name: "Остановить звук" }).click();
  await page.waitForFunction(() =>
    window.audioCalls.some((x) => x.action.type === "stop"),
  );
  await panel.locator('input[type="file"]').setInputFiles({
    name: "example.wav",
    mimeType: "audio/wav",
    buffer: Buffer.from([1, 2, 3]),
  });
  await panel
    .locator("[data-audio-progress-label]")
    .filter({ hasText: /512 \/ 1\s?024 байт/ })
    .waitFor();
  const uploaded = panel.getByText(/example/).first();
  await uploaded.waitFor();
  const upload = (await actions(page)).find((x) => x.type === "upload");
  assert.equal(upload.data, "AQID");
  const deletes = panel.getByRole("button", { name: /Удалить:/ });
  await deletes.last().click();
  await panel
    .getByRole("dialog")
    .getByRole("button", { name: "Отмена" })
    .click();
  assert.equal(
    (await actions(page)).filter((x) => x.type === "delete").length,
    0,
  );
  await deletes.last().click();
  await panel
    .getByRole("dialog")
    .getByRole("button", { name: "Удалить", exact: true })
    .click();
  await uploaded.waitFor({ state: "hidden" });
  assert.equal((await actions(page)).find((x) => x.type === "delete").id, "a2");
});

test("narrow audio panel installs only on click and ignores stale profile data", async (t) => {
  const { page, panel } = await setup(t, 780);
  await page.evaluate(() => {
    window.audioMode = "offline";
  });
  await connect(page, "field-one");
  await panel.getByText("Нет связи", { exact: true }).waitFor();
  await panel.locator("[data-audio-overlay]").waitFor();
  assert.equal(
    await panel.locator("[data-audio-content]").getAttribute("inert"),
    "",
  );
  assert.equal(
    (await actions(page)).filter((x) => x.type === "install").length,
    0,
  );
  assert.equal(await panel.locator("[data-audio-install]").isVisible(), false);
  await panel.locator("[data-audio-connect]").click();
  await panel.getByText("Модуль не установлен", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Установить" }).click();
  await panel.getByText(/^field-one длинная/).waitFor();
  await panel.locator("[data-audio-overlay]").waitFor({ state: "hidden" });
  assert.equal(
    await panel.locator("[data-audio-content]").getAttribute("inert"),
    null,
  );
  await page.evaluate(() => {
    window.audioMode = "defer";
  });
  await panel.getByRole("button", { name: /обновить/i }).click();
  await page.waitForFunction(() => typeof window.finishAudio === "function");
  await page.locator("#k1-stop").click();
  await connect(page, "field-two");
  await panel.getByText(/^field-two длинная/).waitFor();
  await page.evaluate(() => window.finishAudio());
  await page.waitForFunction(
    () =>
      !document
        .querySelector('[data-panel="audio"]')
        .textContent.includes("field-one длинная"),
  );
  const ids = await page.evaluate(() => [
    ...new Set(window.audioCalls.map((x) => x.robotId)),
  ]);
  assert.deepEqual(ids, ["field-one", "field-two"]);
});

test("audio connect asks for SSH only on demand and retries the same robot", async (t) => {
  const { page, panel } = await setup(t);
  await page.evaluate(() => {
    window.audioMode = "credentials";
  });
  await connect(page, "field-one");
  await panel.getByText("Нет связи", { exact: true }).waitFor();
  assert.deepEqual(
    (await actions(page)).map((x) => x.type),
    ["list"],
  );
  const dialog = page.getByRole("dialog", { name: "SSH для модуля звуков" });
  assert.equal(await dialog.count(), 0);
  await panel.locator("[data-audio-connect]").click();
  await dialog.waitFor();
  assert.equal(
    await dialog.getByLabel("Имя пользователя").inputValue(),
    "booster",
  );
  const password = dialog.getByLabel("Пароль");
  const submit = dialog.locator('button[type="submit"]');
  await password.fill("fixture-wrong");
  await submit.click();
  await dialog.getByText("Неверный пароль", { exact: true }).waitFor();
  assert.equal(await password.inputValue(), "");
  await password.fill("fixture-pass");
  await submit.click();
  await dialog.waitFor({ state: "detached" });
  await panel.getByText("Модуль не установлен", { exact: true }).waitFor();
  assert.equal(await panel.locator("[data-audio-install]").isVisible(), true);
  const calls = await page.evaluate(() =>
    window.audioCalls
      .filter((x) => x.action.type === "connect")
      .map((x) => [x.robotId, x.ssh?.kind ?? null]),
  );
  assert.deepEqual(calls, [
    ["field-one", null],
    ["field-one", "password"],
    ["field-one", "password"],
  ]);
  assert.equal(
    (await actions(page)).some((x) => x.type === "install"),
    false,
  );
});

test("player controls do not move between single- and triple-digit volume", async (t) => {
  const { page, panel } = await setup(t, 900);
  await connect(page, "field-one");
  await panel.getByText(/^field-one длинная/).waitFor();
  const volume = panel.locator("[data-audio-volume]");
  const sizes = () =>
    panel.locator("[data-audio-footer]").evaluate((footer) =>
      [
        "[data-audio-position]",
        "[data-audio-stop]",
        "[data-audio-volume]",
        "[data-audio-volume-value]",
      ].map((selector) => {
        const { x, y, width } = footer
          .querySelector(selector)
          .getBoundingClientRect();
        return [x, y, width];
      }),
    );
  await volume.fill("9");
  assert.equal(
    await panel.locator("[data-audio-volume-value]").textContent(),
    "9%",
  );
  const initial = await sizes();
  for (const value of ["10", "99", "100", "0"]) {
    await volume.fill(value);
    assert.equal(
      await panel.locator("[data-audio-volume-value]").textContent(),
      value + "%",
    );
    assert.deepEqual(
      await sizes(),
      initial,
      "Volume percentage must not move any player controls",
    );
  }
  assert.equal(await panel.locator(".k1-audio-tile svg path").count(), 3);
});

test("v1 audio shows update progress, status time advances and volume stays scoped to selected K1", async (t) => {
  const { page, panel } = await setup(t);
  await page.evaluate(() => {
    window.audioMode = "v1";
  });
  await connect(page, "field-one");
  await panel.locator("[data-audio-update]").click();
  await panel.locator("[data-audio-progress]").waitFor();
  await panel
    .locator("[data-audio-progress-label]")
    .filter({ hasText: /512 \/ 1\s?024 байт/ })
    .waitFor();
  await panel.getByText(/^field-one длинная/).waitFor();
  assert.equal(
    (await actions(page)).filter((x) => x.type === "update").length,
    1,
  );
  assert.equal(
    (await actions(page)).some((x) => x.type === "install"),
    false,
  );
  await panel
    .getByRole("button", { name: /Играть:/ })
    .first()
    .click();
  await panel.locator("[data-audio-elapsed]").waitFor();
  await page.waitForFunction(() => {
    const t = document.querySelector("[data-audio-elapsed]")?.textContent;
    return t && t !== "0:00";
  });
  const volume = panel.locator("[data-audio-volume]");
  await volume.fill("68");
  await volume.dispatchEvent("change");
  await page.waitForFunction(() =>
    window.audioCalls.some(
      (x) =>
        x.robotId === "field-one" &&
        x.action.type === "volume" &&
        x.action.volume === 68,
    ),
  );
  await panel.getByRole("button", { name: "Остановить звук" }).click();
  await page.waitForFunction(() =>
    window.audioCalls.some((x) => x.action.type === "stop"),
  );
});
