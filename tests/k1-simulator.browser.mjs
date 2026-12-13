import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const status = (page, text) =>
  page.locator("#state").filter({ hasText: text }).waitFor();
const selectConnection = async (page) => {
  const tab = page.locator('[data-page="connection"]');
  if (await tab.count()) await tab.click();
};
const selectSimulator = async (page) => {
  await selectConnection(page);
  await page.locator("#k1-simulator").click();
  await page.locator("#simulator-connect").click();
};

test("a browser without Tauri cannot start the simulator", async (t) => {
  const page = await fixture.browser.newPage();
  t.after(() => page.close());
  await page.goto(fixture.url);
  await selectConnection(page);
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
  await selectConnection(page);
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
  await selectConnection(page);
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
  await selectConnection(page);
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
