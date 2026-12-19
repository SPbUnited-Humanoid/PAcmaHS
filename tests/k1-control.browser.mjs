import assert from "node:assert/strict";
import { test } from "node:test";
import { openDemo, openSources, workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const panel = '[data-panel="k1control"]';
const within = (page, selector) => page.locator(panel).locator(selector);

test("optional K1 controls work in demo and fit a narrow docked panel", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 580, height: 600 },
  });
  try {
    await page.goto(fixture.url);
    page.setDefaultTimeout(5000);
    assert.equal(await page.locator(panel).count(), 0);
    await page.locator("#add").selectOption("k1control");
    await page.locator(panel).waitFor();
    assert.equal(await within(page, "[data-k1-agent]").isDisabled(), true);
    assert.equal(
      await within(page, '[data-k1-mode="WALK"]').isDisabled(),
      true,
    );
    await openDemo(page);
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
    await within(page, '[data-k1-action="dance"]').dispatchEvent("click");
    assert.match(
      await within(page, "[role=status]").innerText(),
      /Танец.*Стоит/,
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
    await page.locator("#k1-stop").click();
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
      ? "physical actions stay blocked even with legacy capability flags"
      : canSetRobotMode
        ? "physical modes stay blocked even with a legacy capability flag"
        : "read-only K1 profile explains why a command is blocked",
    async () => {
      const page = await fixture.browser.newPage();
      try {
        await page.addInitScript(
          ({ canSetRobotMode, canRunRobotActions }) => {
            window.isTauri = true;
            window.calls = [];
            const profile = { id: "blue", label: "K1 test" };
            const other = { id: "red", label: "K1 second" };
            let selected = profile;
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
                  return { readerAvailable: true, profiles: [profile, other] };
                if (method === "k1_connect_pinned")
                  selected = args.robotId === other.id ? other : profile;
                if (
                  method === "k1_connect_pinned" ||
                  method === "k1_get_snapshot"
                )
                  return {
                    ...snapshot,
                    profile: selected,
                    joints: {
                      ...snapshot.joints,
                      sample: {
                        ...snapshot.joints.sample,
                        receivedAtMs: Date.now(),
                      },
                    },
                  };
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
        page.setDefaultTimeout(5000);
        await page.waitForFunction(() => !!window.onLayout);
        await page.evaluate(() =>
          window.onLayout({ payload: "add:k1control" }),
        );
        await page.locator(panel).waitFor();
        await openSources(page);
        await page.locator('[data-k1-profile-id="blue"]').click();
        await page.locator('#k1-profile-form button[type="submit"]').click();
        await page.waitForFunction(
          (source) =>
            document.querySelector("[data-k1-control]")?.dataset.source ===
            source,
          "read-only",
        );
        assert.equal(await within(page, "[data-k1-agent]").isDisabled(), true);
        assert.equal(
          await within(page, '[data-k1-mode="WALK"]').isDisabled(),
          true,
        );
        assert.equal(
          await within(page, '[data-k1-action="stand"]').isDisabled(),
          true,
        );
        await within(page, "[data-k1-agent-profile]").selectOption("blue");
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
        await within(page, '[data-k1-mode="PREP"]').press("Enter");
        assert.match(
          await within(page, "[role=status]").innerText(),
          /только на чтение/i,
        );
        await within(page, '[data-k1-action="lie"]').dispatchEvent("click");
        assert.match(
          await within(page, "[role=status]").innerText(),
          /«Лечь» отключена/,
        );
        assert.equal(await within(page, "[data-k1-confirm]").count(), 0);
        const joystick = page.locator(
          '[data-controller="motion"] [data-joystick-pad="xy"]',
        );
        await joystick.press("ArrowRight");
        assert.match(
          await page.locator("#notice").innerText(),
          /Команда K1 не отправлена/,
        );
        await page.locator("#k1-stop").click();
        await page.waitForFunction(
          () =>
            document.querySelector("[data-k1-control]")?.dataset.source ===
            "offline",
        );
        await within(page, '[data-k1-mode="WALK"]').dispatchEvent("click");
        assert.match(
          await within(page, "[role=status]").innerText(),
          /Нет связи/,
        );
        for (const id of ["blue", "red"]) {
          await openSources(page);
          await page.locator(`[data-k1-profile-id="${id}"]`).click();
          await page.locator('#k1-profile-form button[type="submit"]').click();
          await page.waitForFunction(
            () =>
              document.querySelector("[data-k1-control]")?.dataset.source ===
              "read-only",
          );
          assert.equal(await within(page, "[role=status]").textContent(), "");
          assert.equal(
            await within(page, '[data-k1-mode="WALK"]').isDisabled(),
            true,
          );
          assert.deepEqual(await page.evaluate(() => window.writes ?? []), []);
          await page.locator("#k1-stop").click();
          await page.waitForFunction(
            () =>
              document.querySelector("[data-k1-control]")?.dataset.source ===
              "offline",
          );
        }
        assert.deepEqual(await page.evaluate(() => window.writes ?? []), []);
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
                    "k1_read_serial",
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
