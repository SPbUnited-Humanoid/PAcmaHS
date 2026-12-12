import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function withK1(action, options = {}) {
  const page = await fixture.browser.newPage();
  try {
    await page.addInitScript((options) => {
      window.isTauri = true;
      window.requests = [];
      window.control = { ...options };
      const unavailable = { status: "unavailable", reason: "unverified" };
      const profiles = [
        { id: "field-one", label: "K1 один" },
        { id: "field-two", label: "K1 два" },
      ];
      let selected;
      const snapshot = () => {
        const now = Date.now();
        const sample = (value, age = 0) => ({
          status: "available",
          sample: { receivedAtMs: now - age, value },
        });
        return {
          connection: { status: "connected", source: "stock_sdk" },
          profile: {
            ...selected,
            ...(window.control.wrongId ? { id: "foreign" } : {}),
            ...(window.control.changedLabel
              ? { label: window.control.changedLabel }
              : {}),
          },
          head: {
            feedback: sample(
              { pitchRad: 0.13, yawRad: 0.21 },
              window.control.lowAge,
            ),
          },
          joints: sample(
            window.control.joints ?? [
              { name: selected.id + "_joint", index: 0 },
            ],
            window.control.lowAge,
          ),
          battery: sample({ percent: 42 }, window.control.batteryAge),
          imu: window.control.imu
            ? sample(window.control.imu, window.control.imuAge)
            : unavailable,
          odometry: window.control.odometry
            ? sample(window.control.odometry)
            : unavailable,
          temperatures: window.control.temperatures
            ? sample(window.control.temperatures)
            : unavailable,
        };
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
            return { readerAvailable: true, profiles };
          window.requests.push([method, args]);
          if (method === "k1_connect_pinned") {
            if (window.control.rejectConnect)
              throw "Не удалось прочитать профили.";
            selected = profiles.find((p) => p.id === args.robotId);
            return snapshot();
          }
          if (method === "k1_get_snapshot") {
            if (window.control.pendingPoll) {
              const reply = snapshot();
              return new Promise((resolve) => {
                window.finishPoll = () => resolve(reply);
              });
            }
            if (window.control.rejectPoll) throw "IPC unavailable";
            return snapshot();
          }
          if (method === "k1_disconnect") {
            if (window.control.rejectDisconnect) throw "IPC unavailable";
            return { connection: { status: "disconnected" } };
          }
          if (method === "k1_connect")
            return {
              connection: { status: "demo" },
              joints: unavailable,
              battery: unavailable,
              imu: unavailable,
              temperatures: unavailable,
              head: { feedback: unavailable },
            };
          throw new Error(method);
        },
      };
    }, options);
    await page.goto(fixture.url);
    await action(page);
  } finally {
    await page.close();
  }
}

async function choose(page, id = "field-two") {
  await page.locator('[data-page="connection"]').click();
  await page.locator("#k1-profile").selectOption(id);
  await page.locator("#k1-profile-form button").click();
}
const waitStatus = (p, s) =>
  p.waitForFunction(
    (text) =>
      ["state", "k1-profile-message"].every((id) =>
        document.getElementById(id).textContent.includes(text),
      ),
    s,
  );
const readouts = (page) => page.locator("[data-head-feedback]:visible");

test("only a selected local K1 profile connects; disconnect clears samples and both statuses", () =>
  withK1(async (page) => {
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-profile").selectOption("field-two");
    assert.deepEqual(await page.evaluate(() => window.requests), []);
    await page.locator("#k1-profile-form button").click();
    await waitStatus(page, "K1 два · только чтение · заряд 42%");
    assert.deepEqual(await page.evaluate(() => window.requests[0]), [
      "k1_connect_pinned",
      { robotId: "field-two" },
    ]);
    await page.getByText("field-two_joint").waitFor();
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-stop").click();
    await waitStatus(page, "Нет подключения.");
    assert.equal(await page.getByText("field-two_joint").count(), 0);
  }));

test("Joints shows all 22 live axes, refreshes values and clears them on disconnect", () =>
  withK1(async (page) => {
    const table = page.locator('[data-panel="joints"] table');
    const rows = table.locator("tbody tr");
    const names = await rows.locator("td:first-child").allTextContents();
    assert.equal(names.length, 22);
    const joints = names.map((name, index) => ({
      name: name.replace(/_joint$/, ""),
      index,
      positionRad: (index - 10) / 10,
      velocityRadS: index === 0 ? null : (1 - index) / 10,
      motorTemperatureRaw: 210,
      estimatedTorqueNm: 42,
    }));
    await page.evaluate((j) => (window.control.joints = j), joints);
    await choose(page);
    await waitStatus(page, "только чтение");
    assert.deepEqual(await table.locator("th").allTextContents(), [
      "Joint",
      "q, рад",
      "dq, рад/с",
      "CAN",
      "°C",
      "Limit",
    ]);
    const cells = () =>
      rows.evaluateAll((list) =>
        list.map((row) => Array.from(row.cells, (cell) => cell.textContent)),
      );
    assert.deepEqual(
      await cells(),
      joints.map((j) => [
        j.name,
        j.positionRad.toFixed(3),
        j.velocityRadS?.toFixed(3) ?? "—",
        "—",
        "—",
        "—",
      ]),
    );
    // Keep virtual ankle coordinates in the joint table, never as physical crank readings.
    const ankle = rows.filter({ hasText: "left_ankle_pitch" });
    await page.evaluate(() => {
      const joint = window.control.joints[14];
      joint.positionRad = -1.234;
      joint.velocityRadS = null;
      window.control.joints.reverse();
      window.control.temperatures = [
        { index: 13, celsius: 37 },
        { index: 14, celsius: 40 },
      ];
    });
    await ankle.getByText("-1.234", { exact: true }).waitFor();
    assert.deepEqual(await ankle.locator("td").allTextContents(), [
      "left_ankle_pitch",
      "-1.234",
      "—",
      "—",
      "—",
      "—",
    ]);
    assert.equal(
      await rows
        .filter({ hasText: "left_knee_pitch" })
        .locator("td")
        .nth(4)
        .textContent(),
      "37",
    );
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-stop").click();
    await waitStatus(page, "Нет подключения.");
    assert.deepEqual(
      await cells(),
      names.map((name) => [name, "—", "—", "—", "—", "—"]),
    );
  }));

test("Sensors updates IMU and odometry independently and clears them on disconnect", () =>
  withK1(async (page) => {
    const panel = page.locator('[data-panel="joints"]');
    await panel.locator('[data-status="Sensors"]').click();
    assert.equal(await panel.locator("table").count(), 0);
    const imu = {
      rpy: [0, -0.215, 0.348],
      gyro: [-1.125, 0, 0.017],
      acc: [0.062, -0.179, 9.812],
    };
    await page.evaluate((v) => (window.control.imu = v), imu);
    await choose(page);
    await waitStatus(page, "только чтение");
    const cells = panel.locator('[aria-label="IMU"] tbody td');
    const odometry = panel.locator('[aria-label="Одометрия"]');
    assert.deepEqual(await cells.allTextContents(), [
      "X · Roll",
      "0.000",
      "-1.125",
      "0.062",
      "Y · Pitch",
      "-0.215",
      "0.000",
      "-0.179",
      "Z · Yaw",
      "0.348",
      "0.017",
      "9.812",
    ]);
    await page.evaluate(() => {
      window.control.imu.acc[2] = 9.675;
      window.control.odometry = { x: 0, y: -0.5, theta: 0.125 };
    });
    await panel.getByText("9.675", { exact: true }).waitFor();
    assert.deepEqual(await odometry.locator("td").allTextContents(), [
      "Локальная СК",
      "0.000",
      "-0.500",
      "0.125",
    ]);
    await page.evaluate(() => (window.control.imu = null));
    await cells.first().waitFor({ state: "detached" });
    assert.equal(await cells.count(), 0);
    assert.equal(await odometry.isVisible(), true);
    await page.evaluate((v) => (window.control.imu = v), imu);
    await panel.getByText("9.812", { exact: true }).waitFor();
    await page.locator('[data-page="connection"]').click();
    await page.locator("#k1-stop").click();
    await waitStatus(page, "Нет подключения.");
    assert.equal(await cells.count(), 0);
    assert.equal(await odometry.count(), 0);
    assert.equal(await panel.locator(".offline").count(), 1);
  }));

test("Sensors expires stale IMU during a stalled poll without hiding fresh odometry", () =>
  withK1(
    async (page) => {
      const panel = page.locator('[data-panel="joints"]');
      await choose(page);
      await panel.locator('[data-status="Sensors"]').click();
      const imu = panel.locator('[aria-label="IMU"]');
      await imu.waitFor();
      await page.waitForFunction(() => typeof window.finishPoll === "function");
      await imu.waitFor({ state: "detached" });
      assert.equal(
        await panel.locator('[aria-label="Одометрия"]').isVisible(),
        true,
      );
    },
    {
      pendingPoll: true,
      imuAge: 1600,
      imu: { rpy: [1, 2, 3], gyro: [4, 5, 6], acc: [7, 8, 9] },
      odometry: { x: 0, y: 1, theta: 0.25 },
    },
  ));

test("battery and joint freshness expire independently even with one unresolved IPC; late replies from a stopped session cannot reappear", () =>
  withK1(
    async (page) => {
      await choose(page);
      await waitStatus(page, "заряд 42%");
      await page.waitForFunction(() => typeof window.finishPoll === "function");
      await waitStatus(page, "K1 два · только чтение");
      await page.waitForFunction(
        () => !document.querySelector("#state").textContent.includes("42%"),
      );
      assert.equal(await readouts(page).count(), 1);
      await waitStatus(page, "Нет свежих данных K1");
      assert.equal(await readouts(page).count(), 0);
      assert.equal(await page.getByText("field-two_joint").count(), 0);
      assert.equal(
        await page.evaluate(
          () => window.requests.filter(([m]) => m === "k1_get_snapshot").length,
        ),
        1,
      );
      await page.locator('[data-page="connection"]').click();
      await page.locator("#k1-stop").click();
      await waitStatus(page, "Нет подключения.");
      await page.evaluate(() => window.finishPoll());
      await page.waitForTimeout(100);
      await waitStatus(page, "Нет подключения.");
      assert.equal(await page.getByText("field-two_joint").count(), 0);
    },
    { pendingPoll: true, lowAge: 700, batteryAge: 8900 },
  ));

test("a failed disconnect hides readings without claiming success and allows retry", () =>
  withK1(
    async (page) => {
      await choose(page);
      await waitStatus(page, "заряд 42%");
      await page.locator('[data-page="connection"]').click();
      await page.locator("#k1-stop").click();
      await waitStatus(page, "Отключение K1 не подтверждено");
      assert.equal(await page.getByText("field-two_joint").count(), 0);
      assert.equal(await page.locator("#k1-stop").isVisible(), true);
      await page.evaluate(() => (window.control.rejectDisconnect = false));
      await page.locator("#k1-stop").click();
      await waitStatus(page, "Нет подключения.");
    },
    { rejectDisconnect: true },
  ));

test("a failed switch from demo clears the fixture panels; a mismatched pinned source is not displayed", () =>
  withK1(async (page) => {
    await page.locator("#demo").evaluate((x) => x.click());
    await waitStatus(page, "Демо Rust");
    assert.equal(await page.locator(".camera-demo").count(), 1);
    await page.evaluate(() => (window.control.rejectConnect = true));
    await choose(page);
    await waitStatus(page, "Не удалось подтвердить подключение K1");
    assert.equal(await page.locator(".camera-demo").count(), 0);
    await page.evaluate(() => {
      window.control.rejectConnect = false;
      window.control.wrongId = true;
    });
    await choose(page);
    await waitStatus(page, "Источник K1 не подтверждён");
    assert.equal(await page.getByText("field-two_joint").count(), 0);
  }));

test("poll errors update the connection page too; changed authoritative label wins over stale options", () =>
  withK1(
    async (page) => {
      await choose(page);
      await waitStatus(page, "field-two · новый K1 · только чтение");
      await waitStatus(page, "Нет свежих данных K1");
      await page.locator('[data-page="connection"]').click();
      assert.equal(await page.locator("#k1-stop").isVisible(), true);
      assert.equal(await page.getByText("field-two_joint").count(), 0);
    },
    { changedLabel: "новый K1", rejectPoll: true },
  ));
