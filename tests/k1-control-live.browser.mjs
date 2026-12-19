import assert from "node:assert/strict";
import { test } from "node:test";
import { openSources, workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const panel = '[data-panel="k1control"]';

async function openPhysical(
  page,
  { stockPreview = false, credentialRequired = false } = {},
) {
  await page.addInitScript(
    ({ stockPreview, credentialRequired }) => {
      window.isTauri = true;
      window.motionCalls = [];
      window.motionPolls = 0;
      window.motionState = "PREP";
      window.gamepad = null;
      const profiles = [
        { id: "k1", label: "K1 test", canPrepareBridges: true },
        { id: "other", label: "Other K1", canPrepareBridges: true },
      ];
      let profile = profiles[0];
      const missing = { status: "unavailable", reason: "no_sample" };
      const snapshot = () => ({
        connection: { status: "connected", source: "stock_sdk" },
        profile,
        stockPreviewAtMs: stockPreview ? Date.now() : undefined,
        joints: stockPreview
          ? missing
          : {
              status: "available",
              sample: { receivedAtMs: Date.now(), value: [] },
            },
        head: { feedback: missing },
        imu: missing,
        temperatures: missing,
        camera: missing,
        odometry: missing,
        battery: missing,
      });
      const status = () => ({
        mode: window.motionState,
        modes: [window.motionState === "WALK" ? "PREP" : "WALK", "DAMP"],
        actions: ["wave"],
        walk: window.motionState === "WALK",
        head: window.motionState === "WALK",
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
          if (method === "dualsense_snapshot") return window.gamepad;
          if (method === "k1_list_profiles")
            return { readerAvailable: true, profiles };
          if (method === "k1_connect_pinned")
            profile = profiles.find(({ id }) => id === args.robotId);
          if (method === "k1_connect_pinned" || method === "k1_get_snapshot")
            return snapshot();
          if (method === "k1_disconnect")
            return { connection: { status: "disconnected" } };
          if (method === "k1_motion_open") {
            window.motionCalls.push({
              type: "open",
              robotId: args.robotId,
              sshKind: args.ssh?.kind,
            });
            if (credentialRequired && args.ssh?.kind !== "password") {
              throw {
                kind: "credentials",
                username: "booster",
                message: "Введи данные входа SSH для этого робота.",
              };
            }
            return {
              sessionId: "fixture-session",
              serial: "01032026080001",
              firmware: "test",
              status: status(),
            };
          }
          if (method === "k1_motion_exchange") {
            window.motionPolls++;
            if (args.command.type !== "status") {
              window.motionCalls.push(args.command);
            }
            return { status: status(), accepted: true };
          }
          if (method === "k1_motion_close")
            window.motionCalls.push({ type: "close", ...args });
          return null;
        },
      };
    },
    { stockPreview, credentialRequired },
  );
  await page.goto(fixture.url);
  page.setDefaultTimeout(5000);
  await page.waitForFunction(() => !!window.onLayout);
  await page.evaluate(() => window.onLayout({ payload: "add:k1control" }));
  await openSources(page);
  await page.locator('[data-k1-profile-id="k1"]').click();
  await page.locator('#k1-profile-form button[type="submit"]').click();
  const control = page.locator(panel);
  await control.locator('[data-source="read-only"]').waitFor();
  return control;
}

const calls = (page) => page.evaluate(() => window.motionCalls);

test("explicit physical control confirms the reported mode and routes held input only", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1200, height: 850 },
  });
  try {
    const control = await openPhysical(page, { stockPreview: true });
    const mode = (id) => control.locator(`[data-k1-mode="${id}"]`);
    await mode("WALK").dispatchEvent("click");
    assert.deepEqual(await calls(page), []);
    await control.locator("[data-k1-control-link]").click();
    await control.locator('[data-source="physical"]').waitFor();
    assert.equal((await calls(page))[0].robotId, "k1");
    assert.equal(await mode("PREP").getAttribute("aria-pressed"), "true");
    await mode("WALK").click();
    await page.waitForFunction(() =>
      window.motionCalls.some((command) => command.type === "mode"),
    );
    assert.equal(await mode("PREP").getAttribute("aria-pressed"), "true");
    await page.evaluate(() => (window.motionState = "WALK"));
    await mode("WALK").and(page.locator('[aria-pressed="true"]')).waitFor();
    await control.locator('[data-k1-action="lie"]').dispatchEvent("click");
    await control.locator('[data-k1-action="wave"]').click();
    await page.waitForFunction(() =>
      window.motionCalls.some((command) => command.type === "action"),
    );
    assert.deepEqual(
      (await calls(page)).filter((command) => command.type === "action"),
      [{ type: "action", action: "wave", expectedMode: "WALK" }],
    );
    const pad = page.locator(
      '[data-controller="motion"] [data-joystick-pad="xy"]',
    );
    await pad.scrollIntoViewIfNeeded();
    const box = await pad.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.2);
    await page.mouse.down();
    await page.waitForFunction(() =>
      window.motionCalls.some(
        (command) => command.type === "axes" && command.walk?.y > 0.5,
      ),
    );
    await page.mouse.up();
    await page.waitForFunction(() =>
      window.motionCalls.some((command) => command.type === "stop"),
    );
    const head = page.locator(
      '[data-controller="head"] [data-joystick-pad="xy"]',
    );
    await head.focus();
    await page.keyboard.down("ArrowUp");
    await page.waitForFunction(() =>
      window.motionCalls.some(
        (command) => command.type === "axes" && command.head?.y > 0,
      ),
    );
    await page.keyboard.up("ArrowUp");
    await page.waitForFunction(() =>
      window.motionCalls.some(
        (command) => command.type === "stop" && command.centerHead,
      ),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await control.locator('[data-source="read-only"]').waitFor();
    assert.equal((await calls(page)).at(-1).type, "close");
  } finally {
    await page.close();
  }
});

test("the stock preview prompts for SSH credentials without requesting a ROS bridge", async () => {
  const page = await fixture.browser.newPage();
  try {
    const control = await openPhysical(page, {
      stockPreview: true,
      credentialRequired: true,
    });
    const link = control.locator("[data-k1-control-link]");
    const dialog = page.locator("#k1-ssh-dialog");
    await link.click();
    await dialog.waitFor();
    await dialog.locator("#k1-ssh-cancel").click();
    await dialog.waitFor({ state: "hidden" });
    await control.locator('[data-source="read-only"]').waitFor();
    await link.click();
    await dialog.waitFor();
    assert.equal(await dialog.locator("#k1-ssh-user").inputValue(), "booster");
    await dialog.locator("#k1-ssh-password").fill("fixture-password");
    await dialog.locator("#k1-ssh-submit").click();
    await dialog.waitFor({ state: "hidden" });
    await control.locator('[data-source="physical"]').waitFor();
    assert.deepEqual(
      (await calls(page)).map((command) => [
        command.type,
        command.robotId,
        command.sshKind,
      ]),
      [
        ["open", "k1", undefined],
        ["open", "k1", undefined],
        ["open", "k1", "password"],
      ],
    );
  } finally {
    await page.close();
  }
});

test("DualSense needs a neutral L1 press and stops on controller loss and target change", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 580, height: 720 },
  });
  try {
    const control = await openPhysical(page);
    await page.evaluate(() => (window.motionState = "WALK"));
    await control.locator("[data-k1-control-link]").click();
    await control.locator('[data-source="physical"]').waitFor();
    const gamepad = async (sample) => {
      const observed = await page.evaluate((sample) => {
        window.gamepad = sample && {
          session: 7,
          walkX: 0,
          walkY: 0,
          headX: 0,
          headY: 0,
          leftTrigger: 0,
          rightTrigger: 0,
          ...sample,
        };
        return window.motionPolls;
      }, sample);
      await page.waitForFunction(
        (count) => window.motionPolls >= count + 5,
        observed,
      );
    };
    await gamepad({ walkY: 1, leftShoulder: true });
    assert.equal(
      (await calls(page)).some((command) => command.type === "axes"),
      false,
    );
    await gamepad({ leftShoulder: false });
    await gamepad({ leftShoulder: true });
    await gamepad({ walkY: 1, headX: 0.6, leftShoulder: true });
    assert.ok(
      (await calls(page)).some(
        (command) =>
          command.type === "axes" &&
          command.walk?.y > 0.9 &&
          command.head?.x > 0.4,
      ),
    );
    await gamepad(null);
    assert.equal((await calls(page)).at(-1).type, "stop");
    await openSources(page);
    await page.locator('[data-k1-profile-id="other"]').click();
    await page.locator('#k1-profile-form button[type="submit"]').click();
    await control.locator('[data-source="read-only"]').waitFor();
    assert.equal((await calls(page)).at(-1).type, "close");
    assert.equal(
      (await calls(page)).filter((command) => command.type === "open").length,
      1,
    );
  } finally {
    await page.close();
  }
});
