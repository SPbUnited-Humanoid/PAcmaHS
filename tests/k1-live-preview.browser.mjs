import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openSources } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const camera = '[data-panel="camera"]';
const frame = camera + " img";

async function withPreview(run, stock = false) {
  const page = await fixture.browser.newPage();
  try {
    await page.addInitScript((stock) => {
      window.isTauri = true;
      const profile = { id: "blue", label: "K1 синий" };
      const missing = { status: "unavailable", reason: "no_sample" };
      const sample = (value, age = 0) => ({
        status: "available",
        sample: { receivedAtMs: Date.now() - age, value },
      });
      // Real JPEG encoding/decoding in the browser, no network or camera access.
      window.pictures = [16, 9].map((width) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = 25 - width;
        return canvas.toDataURL("image/jpeg");
      });
      let temperatures = missing;
      const snapshot = ({
        picture = 0,
        age = 0,
        broken = false,
        foreign = false,
        celsius,
        statusAge = 0,
        fps,
      } = {}) => ({
        connection: { status: "connected", source: "stock_sdk" },
        profile: foreign ? { ...profile, id: "red" } : profile,
        joints: stock ? missing : sample([{ index: 0, name: "test_yaw" }]),
        ...(stock ? { stockPreviewAtMs: Date.now() - statusAge } : {}),
        head: { feedback: missing },
        imu: missing,
        temperatures: celsius
          ? (temperatures = sample(
              celsius.map(([index, celsius]) => ({ index, celsius })),
            ))
          : temperatures,
        battery: stock
          ? sample({ percent: 84, voltageV: null, currentA: null })
          : missing,
        camera:
          picture === null
            ? missing
            : sample(
                {
                  fps,
                  jpegBase64: broken
                    ? "/9j/2Q=="
                    : window.pictures[picture].split(",")[1],
                },
                age,
              ),
      });
      const callbacks = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: (handler) => callbacks.push(handler) - 1,
        invoke: async (method, args) => {
          if (method === "plugin:event|listen") {
            if (args.event === "workspace-layout-action")
              window.onLayout = callbacks[args.handler];
            return 7;
          }
          if (method === "k1_list_profiles")
            return { readerAvailable: true, profiles: [profile] };
          if (method === "k1_connect_pinned") return snapshot();
          if (method === "k1_get_snapshot")
            return new Promise((resolve) => {
              window.reply = (opts) => {
                delete window.reply;
                resolve(snapshot(opts));
              };
            });
          if (method === "k1_disconnect")
            return { connection: { status: "disconnected" } };
          return null;
        },
      };
    }, stock);
    await page.goto(fixture.url);
    await page.locator("[data-native-layouts]").waitFor();
    const bounds = await page.locator(camera).boundingBox();
    await openSources(page);
    await page.locator('#k1-profile-form button[type="submit"]').click();
    await page.locator(frame).waitFor({ timeout: 5000 });
    await run(page, bounds);
  } finally {
    await page.close();
  }
}

async function reply(page, options) {
  await page.waitForFunction(() => !!window.reply);
  await page.evaluate((opts) => window.reply(opts), options);
}

async function checkFrame(page, index) {
  await page.waitForFunction(
    ([selector, index]) => {
      const img = document.querySelector(selector);
      return (
        img?.complete &&
        !img.hidden &&
        img.naturalWidth === [16, 9][index] &&
        img.getAttribute("src") === window.pictures[index]
      );
    },
    [frame, index],
    { timeout: 5000 },
  );
  assert.equal(await page.locator(frame).isVisible(), true);
  assert.equal(await page.locator(camera + " .offline").isVisible(), false);
}

test("the selected K1's JPEG updates in place, survives remount and clears on disconnect", () =>
  withPreview(async (page, bounds) => {
    await checkFrame(page, 0);
    await reply(page, { picture: 1 });
    await checkFrame(page, 1);
    assert.deepEqual(await page.locator(camera).boundingBox(), bounds);
    await page.setViewportSize({ width: 480, height: 520 });
    await page.locator(camera + " button.close").click();
    await page.evaluate(() => window.onLayout({ payload: "add:camera" }));
    // No poll has answered since the panel closed.
    await checkFrame(page, 1);
    assert.equal(
      await page
        .locator(frame)
        .evaluate(
          (img) =>
            getComputedStyle(img).objectFit === "contain" &&
            img.offsetHeight <= img.parentElement.clientHeight &&
            img.offsetWidth <= img.parentElement.clientWidth,
        ),
      true,
    );
    await page.locator("#k1-stop").click();
    await page.locator('[data-page="dashboard"]').click();
    await page.locator(camera + " .offline").waitFor();
    assert.equal(await page.locator(frame).count(), 0);
  }));

test("camera shows input FPS for identical JPEGs and clears it when video drops", () =>
  withPreview(async (page, bounds) => {
    const badge = page.locator(camera + " .live-camera-fps");
    await checkFrame(page, 0);
    assert.equal(await badge.count(), 0);
    await reply(page, { fps: 5 });
    await badge.filter({ hasText: /^5 FPS$/ }).waitFor();
    assert.equal(await page.locator(camera + " .offline").isVisible(), false);
    assert.deepEqual(await page.locator(camera).boundingBox(), bounds);
    await page.setViewportSize({ width: 480, height: 520 });
    await reply(page, { fps: 12.4 });
    await badge.filter({ hasText: /^12.4 FPS$/ }).waitFor();
    assert.equal(
      await badge.evaluate((el) => {
        const b = el.getBoundingClientRect();
        const p = el.parentElement.getBoundingClientRect();
        return b.top >= p.top && b.right <= p.right;
      }),
      true,
    );
    await reply(page, { picture: null, fps: 60 });
    await badge.waitFor({ state: "detached" });
    await reply(page, { picture: 1 });
    await checkFrame(page, 1);
    assert.equal(await badge.count(), 0);
    await reply(page, { picture: 1, fps: 3.8 });
    await badge.filter({ hasText: /^3.8 FPS$/ }).waitFor();
    await reply(page, { broken: true, fps: 3.8 });
    await badge.waitFor({ state: "detached" });
  }));

test("lost, undecodable or expired frames clear independently of fresh joints even during a blocked poll", () =>
  withPreview(async (page) => {
    for (const options of [{ picture: null }, { broken: true }]) {
      await reply(page, options);
      await page.locator(camera + " .offline").waitFor();
      assert.equal(await page.locator(frame).count(), 0);
      await reply(page, { picture: 0 });
      await checkFrame(page, 0);
    }
    await reply(page, { picture: 1, age: 1800 });
    await checkFrame(page, 1);
    await page.waitForFunction(() => !!window.reply);
    await page.locator(camera + " .offline").waitFor();
    assert.equal(await page.locator(frame).count(), 0);
    assert.equal(await page.getByText("test_yaw").isVisible(), true);
    await reply(page, { foreign: true });
    await page
      .locator("#state")
      .filter({ hasText: "не подтверждён" })
      .waitFor();
    assert.equal(await page.locator(frame).count(), 0);
  }));

test("live temperature history keeps distinct physical peaks, supports keys and resets on disconnect", () =>
  withPreview(async (page) => {
    const plot = page.locator("[data-live-temperatures]");
    const detail = plot.locator("[data-temperature-detail]");
    assert.equal(
      await plot.locator("[data-temperature-empty]").isVisible(),
      true,
    );
    await reply(page, {
      celsius: [
        [0, 29],
        [14, 43],
        [2, 255],
        [3, 0],
      ],
    });
    await page.locator('[data-live-temperatures][data-samples="1"]').waitFor();
    await reply(page, {}); // The next snapshot still has the same sample.
    await reply(page, {
      celsius: [
        [0, 41],
        [4, 38],
      ],
    });
    await page.locator('[data-live-temperatures][data-samples="2"]').waitFor();
    await page.locator('[data-panel="temperatures"] button.close').click();
    await page.evaluate(() => window.onLayout({ payload: "add:temperatures" }));
    assert.equal(await plot.getAttribute("data-samples"), "2");
    await plot.press("Home");
    assert.match(await detail.textContent(), /43 °C/);
    await plot.press("ArrowRight");
    assert.match(await detail.textContent(), /41 °C/);
    await plot.press("Escape");
    assert.equal(await detail.isVisible(), false);
    await page.locator("#k1-stop").click();
    await page.locator('[data-page="dashboard"]').click();
    assert.equal(await plot.getAttribute("data-samples"), "0");
    assert.equal(
      await plot.locator("[data-temperature-empty]").isVisible(),
      true,
    );
  }));

test("stock camera and charge connect without joints and expire on lost status", () =>
  withPreview(async (page) => {
    await checkFrame(page, 0);
    assert.match(
      await page.locator("#state").innerText(),
      /камера и заряд.*84%/,
    );
    await reply(page, { statusAge: 4000, picture: 1 });
    await page.locator(camera + " .offline").waitFor();
    assert.match(
      await page.locator("#state").innerText(),
      /Нет свежих данных K1/,
    );
  }, true));
