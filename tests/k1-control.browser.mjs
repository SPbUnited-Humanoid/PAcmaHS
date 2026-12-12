import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const panel = '[data-panel="k1control"]';
const within = (page, selector) => page.locator(panel).locator(selector);

test("optional K1 controls work in demo and fit a narrow docked panel", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 580, height: 600 },
  });
  try {
    await page.goto(fixture.url);
    assert.equal(await page.locator(panel).count(), 0);
    await page.locator("#add").selectOption("k1control");
    await page.locator(panel).waitFor();
    assert.equal(await within(page, "[data-k1-agent]").isDisabled(), true);
    assert.equal(
      await within(page, '[data-k1-mode="WALK"]').isDisabled(),
      true,
    );
    await page.locator("#demo").click();
    await page.waitForFunction(
      () =>
        document.querySelector("[data-k1-control]")?.dataset.source === "demo",
    );
    await within(page, '[data-k1-action="stand"]').click();
    assert.equal(
      await within(page, '[data-k1-mode="PREP"]').getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      await within(page, '[data-k1-action="dance"]').isDisabled(),
      true,
    );
    await within(page, '[data-k1-mode="WALK"]').click();
    await within(page, '[data-k1-action="dance"]').click();
    assert.match(
      await within(page, "[role=status]").innerText(),
      /Демо: Танец/,
    );
    await within(page, "[data-k1-agent]").selectOption("soccer");
    await within(page, "[data-k1-apply]").click();
    assert.match(
      await within(page, "[role=status]").innerText(),
      /Soccer Master/,
    );
    assert.equal(await within(page, "[data-k1-apply]").isDisabled(), true);
    assert.equal(await within(page, ".k1-control-manual").count(), 0);
    assert.equal(await within(page, "[data-k1-open]").count(), 0);
    const sizes = await within(page, ".k1-control").evaluate((el) => [
      el.scrollWidth,
      el.clientWidth,
    ]);
    assert.ok(sizes[0] <= sizes[1] + 1, JSON.stringify(sizes));
    await page.locator("#demo").click();
    await page.waitForFunction(
      () =>
        document.querySelector("[data-k1-control]")?.dataset.source ===
        "offline",
    );
    assert.equal(
      await within(page, '[data-k1-mode="WALK"]').isDisabled(),
      true,
    );
    assert.equal(await within(page, "[role=status]").textContent(), "");
  } finally {
    await page.close();
  }
});

for (const [canSetRobotMode, canRunRobotActions] of [
  [false, false],
  [true, false],
  [true, true],
])
  test(
    canRunRobotActions
      ? "live actions require a verified bridge and confirmation"
      : canSetRobotMode
        ? "live PREP requires confirmation for the selected robot"
        : "read-only K1 profile offers no writes to the robot",
    async () => {
      const page = await fixture.browser.newPage();
      try {
        await page.addInitScript(
          ({ canSetRobotMode, canRunRobotActions }) => {
            window.isTauri = true;
            window.calls = [];
            const profile = { id: "blue", label: "K1 test" };
            const missing = { status: "unavailable", reason: "no_sample" };
            const snapshot = {
              connection: { status: "connected", source: "stock_sdk" },
              profile,
              canSetRobotMode,
              canRunRobotActions,
              joints: {
                status: "available",
                sample: {
                  receivedAtMs: Date.now(),
                  value: [{ index: 0, name: "head_yaw_joint" }],
                },
              },
              head: { feedback: missing },
              imu: missing,
              temperatures: missing,
              camera: missing,
              odometry: missing,
              battery: missing,
            };
            const callbacks = [];
            window.__TAURI_INTERNALS__ = {
              transformCallback: (handler) => callbacks.push(handler) - 1,
              invoke: async (method, args) => {
                window.calls.push(method);
                if (method === "plugin:event|listen") {
                  if (args.event === "workspace-layout-action")
                    window.onLayout = callbacks[args.handler];
                  return 7;
                }
                if (method === "k1_list_profiles")
                  return { readerAvailable: true, profiles: [profile] };
                if (
                  method === "k1_connect_pinned" ||
                  method === "k1_get_snapshot"
                )
                  return snapshot;
                if (method === "k1_read_agents") {
                  if (args.robotId !== profile.id)
                    throw new Error("Unpinned profile");
                  return {
                    agents: [
                      { id: "soccer", name: "Soccer Master" },
                      { id: "booster", name: "Booster" },
                    ],
                    activeAgentId: "booster",
                  };
                }
                if (
                  ["k1_set_mode", "k1_robot_action", "k1_turn_head"].includes(
                    method,
                  )
                ) {
                  (window.writes ??= []).push(args);
                  return null;
                }
                if (method === "k1_disconnect")
                  return { connection: { status: "disconnected" } };
                return null;
              },
            };
          },
          { canSetRobotMode, canRunRobotActions },
        );
        await page.goto(fixture.url);
        await page.waitForFunction(() => !!window.onLayout);
        await page.evaluate(() =>
          window.onLayout({ payload: "add:k1control" }),
        );
        await page.locator(panel).waitFor();
        await page.locator('[data-page="connection"]').click();
        await page.locator("#k1-profile-form button").click();
        await page.locator('[data-page="dashboard"]').click();
        await page.waitForFunction(
          (source) =>
            document.querySelector("[data-k1-control]")?.dataset.source ===
            source,
          canSetRobotMode ? "live" : "read-only",
        );
        assert.equal(await within(page, "[data-k1-agent]").isDisabled(), true);
        assert.equal(
          await within(page, '[data-k1-mode="WALK"]').isDisabled(),
          !canSetRobotMode,
        );
        assert.equal(
          await within(page, '[data-k1-action="stand"]').isDisabled(),
          !canRunRobotActions,
        );
        await within(page, "[data-k1-agent-refresh]").click();
        await page.waitForFunction(() =>
          document
            .querySelector("[data-k1-agent-current]")
            ?.textContent?.includes("Booster"),
        );
        assert.equal(
          await within(page, "[data-k1-agent]").inputValue(),
          "booster",
        );
        assert.equal(await within(page, "[data-k1-apply]").isDisabled(), true);
        if (canSetRobotMode) {
          const prep = within(page, '[data-k1-mode="PREP"]');
          await prep.click();
          assert.match(
            await within(page, "[data-k1-confirm-label]").innerText(),
            /K1 test.*PREP/,
          );
          await within(page, "[data-k1-confirm-cancel]").click();
          assert.deepEqual(await page.evaluate(() => window.writes ?? []), []);
          await prep.click();
          await within(page, "[data-k1-confirm-send]").click();
          await page.waitForFunction(() =>
            document
              .querySelector("[data-k1-control-result]")
              ?.textContent?.includes("K1 принял команду PREP"),
          );
          assert.deepEqual(await page.evaluate(() => window.writes), [
            { robotId: "blue", mode: "PREP" },
          ]);
          assert.equal(await prep.getAttribute("aria-pressed"), "false");
          if (canRunRobotActions) {
            const stand = within(page, '[data-k1-action="stand"]');
            await stand.click();
            await within(page, "[data-k1-confirm-cancel]").click();
            assert.equal(await page.evaluate(() => window.writes.length), 1);
            await stand.click();
            await within(page, "[data-k1-confirm-send]").click();
            await page.waitForFunction(() => window.writes.length === 2);
            assert.deepEqual(await page.evaluate(() => window.writes[1]), {
              robotId: "blue",
              action: "stand",
            });
            assert.equal(
              await within(page, '[data-k1-action="dance"]').isDisabled(),
              true,
            );
            const head = page.locator('[data-panel="head"]');
            if (!(await head.count()))
              await page.evaluate(() =>
                window.onLayout({ payload: "add:head" }),
              );
            const stick = head.locator('[data-joystick-pad="xy"]');
            const arm = head.locator("[data-head-arm] input");
            await stick.focus();
            await stick.press("ArrowRight");
            assert.equal(await page.evaluate(() => window.writes.length), 2);
            await arm.check();
            await stick.focus();
            await page.keyboard.down("ArrowRight");
            await page.waitForFunction(() => window.writes.length === 3);
            assert.deepEqual(
              await page.evaluate(() => {
                const { robotId, pitch, yaw } = window.writes[2];
                return [robotId, Math.abs(pitch), Number(yaw.toFixed(3))];
              }),
              ["blue", 0, -0.055],
            );
            await page.keyboard.up("ArrowRight");
          }
          return;
        }
        assert.deepEqual(
          await page.evaluate(() => [
            ...new Set(
              window.calls.filter(
                (method) =>
                  method.startsWith("k1_") &&
                  ![
                    "k1_list_profiles",
                    "k1_connect_pinned",
                    "k1_get_snapshot",
                    "k1_disconnect",
                    "k1_read_agents",
                  ].includes(method),
              ),
            ),
          ]),
          [],
        );
      } finally {
        await page.close();
      }
    },
  );
