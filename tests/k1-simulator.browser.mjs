import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openSources } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const status = (page, text) =>
  page.locator("#state").filter({ hasText: text }).waitFor();
const selectSimulator = async (page) => {
  await openSources(page);
  await page.locator("#k1-simulator").click();
  await page.locator("#simulator-connect").click();
};

test("a browser without Tauri cannot start the simulator", async (t) => {
  const page = await fixture.browser.newPage();
  t.after(() => page.close());
  await page.goto(fixture.url);
  await openSources(page);
  assert.equal(await page.locator("#k1-simulator").isVisible(), false);
});

test("simulator selection has no access parameters; stale replies cannot leak into a robot or another simulator session", async (t) => {
  const page = await fixture.browser.newPage({
    viewport: { width: 800, height: 700 },
  });
  t.after(() => page.close());
  await page.addInitScript(() => {
    window.isTauri = true;
    window.calls = [];
    // Deliberately give the hardware fixture the same name as the simulator.
    const robot = { id: "simulator", label: "Симулятор K1" };
    const missing = { status: "unavailable", reason: "no_sample" };
    const data = (source, name) => ({
      connection: { status: "connected", source },
      ...(source === "stock_sdk" ? { profile: robot } : {}),
      joints: {
        status: "available",
        sample: { receivedAtMs: Date.now(), value: [{ index: 0, name }] },
      },
      head: { feedback: missing },
      battery: missing,
      camera: missing,
      temperatures: missing,
      imu: missing,
      odometry: missing,
    });
    let current,
      serial = 0;
    window.pending = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (method, args) => {
        if (method === "k1_list_profiles")
          return { readerAvailable: true, profiles: [robot] };
        if (!method.startsWith("k1_")) return null;
        window.calls.push([method, args]);
        if (method === "k1_connect")
          return (current = data("simulator", "sim_joint_" + ++serial));
        if (method === "k1_connect_pinned")
          return (current = data("stock_sdk", "robot_joint"));
        if (method === "k1_disconnect")
          return { connection: { status: "disconnected" } };
        if (method === "k1_get_snapshot") {
          const previous = current;
          return new Promise((resolve) =>
            window.pending.push((foreign) =>
              resolve(foreign ? data(foreign, "foreign_joint") : previous),
            ),
          );
        }
        throw new Error("unexpected operation: " + method);
      },
    };
  });
  await page.goto(fixture.url);
  await openSources(page);
  await page.locator("#k1-simulator").click();
  const dialog = page.locator("#simulator-dialog");
  assert.match(await dialog.textContent(), /127\.0\.0\.1:8765/);
  assert.equal(await dialog.locator("input,select").count(), 0);
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await selectSimulator(page);
  await status(page, "Симулятор K1 · только чтение");
  const row = page
    .locator('[data-panel="joints"] tbody tr')
    .first()
    .locator("td")
    .first();
  const waitRow = (name) => row.filter({ hasText: name }).waitFor();
  await waitRow("sim_joint_1");
  const waitPoll = () => page.waitForFunction(() => window.pending.length > 0);
  await waitPoll();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["k1_connect", { request: { source: "simulator" } }],
    ["k1_get_snapshot", {}],
  ]);
  await openSources(page);
  await page.locator('#k1-profile-form [type="submit"]').click();
  await waitRow("robot_joint");
  await page.evaluate(() => window.pending.shift()());
  assert.equal(await row.textContent(), "robot_joint");
  await waitPoll();
  await page.evaluate(() => window.pending.shift()("simulator"));
  await status(page, "Источник K1 не подтверждён");
  assert.equal(await page.getByText("foreign_joint").count(), 0);
  await selectSimulator(page);
  await waitRow("sim_joint_2");
  await waitPoll();
  await openSources(page);
  await page.locator("#k1-stop").click();
  await status(page, "Нет подключения.");
  await selectSimulator(page);
  await waitRow("sim_joint_3");
  await page.evaluate(() => window.pending.shift()());
  assert.equal(await row.textContent(), "sim_joint_3");
  await waitPoll();
  await page.evaluate(() => window.pending.shift()("stock_sdk"));
  await status(page, "Источник симулятора не подтверждён");
  assert.equal(await page.getByText("foreign_joint").count(), 0);
});

test("camera streams ordered simulator frames while a telemetry IPC is stalled, and rejects stale players", async (t) => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  t.after(() => page.close());
  await page.addInitScript(() => {
    window.isTauri = true;
    const missing = { status: "unavailable", reason: "no_sample" };
    const source = (n) => ({ id: n === 1 ? "blue-1" : "red-1", epoch: n });
    const data = (n) => ({
      connection: { status: "connected", source: "simulator" },
      simulatorPlayer: source(n),
      simulatorCameraSession: 42,
      joints: {
        status: "available",
        sample: {
          receivedAtMs: Date.now(),
          value: [{ index: 0, name: "test_joint" }],
        },
      },
      head: { feedback: missing },
      battery: missing,
      camera: missing,
      temperatures: missing,
      imu: missing,
      odometry: missing,
    });
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 8;
    const context = canvas.getContext("2d");
    window.testFrames = ["red", "green", "blue", "yellow", "white"].map(
      (color) => {
        context.fillStyle = color;
        context.fillRect(0, 0, 8, 8);
        return canvas.toDataURL("image/jpeg").split(",")[1];
      },
    );
    window.cameraRequests = [];
    window.telemetryRequests = [];
    let cameraCalls = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (method, args) => {
        if (method === "k1_list_profiles")
          return { readerAvailable: true, profiles: [] };
        if (method === "k1_connect") return data(1);
        if (method === "k1_disconnect")
          return { connection: { status: "disconnected" } };
        if (method === "k1_get_snapshot")
          return new Promise((resolve) =>
            window.telemetryRequests.push((n) => resolve(data(n))),
          );
        if (method === "k1_next_simulator_camera") {
          if (args.sessionId !== 42) throw new Error("incorrect stream");
          if (++cameraCalls === 1)
            throw new Error("simulated transient IPC error");
          return new Promise((resolve) => {
            window.cameraRequests.push({
              after: args.after,
              frame: (seq, n, color) =>
                resolve({
                  active: true,
                  frame: {
                    sequence: seq,
                    player: source(n),
                    jpegBase64: window.testFrames[color],
                    fps: 12.5,
                  },
                }),
            });
          });
        }
        if (!method.startsWith("k1_")) return null;
        throw new Error("unexpected operation: " + method);
      },
    };
  });
  await page.goto(fixture.url);
  await selectSimulator(page);
  await status(page, "Симулятор K1 · только чтение");
  await page.waitForFunction(() => window.telemetryRequests.length > 0);
  const waitNext = () =>
    page.waitForFunction(() => window.cameraRequests.length > 0);
  const visibleFrame = (color) =>
    page.waitForFunction((color) => {
      const frame = document.querySelector(".live-camera");
      return (
        frame &&
        !frame.hidden &&
        frame.complete &&
        frame.naturalWidth &&
        frame.src === "data:image/jpeg;base64," + window.testFrames[color]
      );
    }, color);
  const send = async (after, seq, player, color) => {
    await waitNext();
    assert.equal(
      await page.evaluate(() => window.cameraRequests[0].after),
      after,
    );
    await page.evaluate(
      ([seq, player, color]) =>
        window.cameraRequests.shift().frame(seq, player, color),
      [seq, player, color],
    );
  };
  await send(null, 21, 1, 0);
  await visibleFrame(0);
  await send(21, 22, 1, 1);
  await visibleFrame(1);
  await send(22, 24, 1, 2);
  await visibleFrame(2);
  assert.match(
    await page.locator(".live-camera-fps").getAttribute("title"),
    /Потеряно кадров: 1/,
  );

  await page.evaluate(() => window.telemetryRequests.shift()(2));
  await page.locator(".live-camera").waitFor({ state: "detached" });
  await send(24, 25, 1, 3);
  await waitNext();
  assert.equal(await page.locator(".live-camera").count(), 0);
  await send(25, 26, 2, 4);
  await visibleFrame(4);
  assert.match(
    await page.locator(".live-camera").getAttribute("alt"),
    /Красный/,
  );

  await waitNext();
  await openSources(page);
  await page.locator("#k1-stop").click();
  await status(page, "Нет подключения.");
  await page.evaluate(() => window.cameraRequests.shift().frame(27, 2, 0));
  assert.equal(await page.locator(".live-camera").count(), 0);
});
