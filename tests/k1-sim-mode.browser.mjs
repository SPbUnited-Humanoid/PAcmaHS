import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function open(t, scenario = "") {
  const page = await fixture.browser.newPage({
    viewport: { width: 1360, height: 840 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(15_000);
  await page.addInitScript((scenario) => {
    window.isTauri = true;
    window.calls = [];
    window.phase = "starting";
    const missing = { status: "unavailable", reason: "no_sample" };
    const telemetry = () => ({
      connection: {
        status: "connected",
        source: window.foreign ? "stock_sdk" : "simulator",
      },
      joints: {
        status: "available",
        sample: {
          receivedAtMs: Date.now(),
          value: [{ index: 0, name: "sim_joint" }],
        },
      },
      head: { feedback: missing },
      battery: missing,
      camera: missing,
      temperatures: missing,
      imu: missing,
      odometry: missing,
    });
    let prepared = false;
    const callbacks = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: (handler) => callbacks.push(handler) - 1,
      invoke: async (method, args) => {
        if (
          method === "plugin:event|listen" &&
          args.event === "workspace-layout-action"
        ) {
          window.onLayout = callbacks[args.handler];
          return 7;
        }
        if (method === "k1_list_profiles")
          return {
            readerAvailable: true,
            profiles: [{ id: "physical", label: "K1" }],
          };
        if (!method.startsWith("k1_")) return null;
        window.calls.push([method, args]);
        if (method === "k1_sim_start") {
          if (scenario === "rejected") throw new Error("Docker unavailable");
          prepared = args?.prepare === true;
          return { phase: "starting" };
        }
        if (method === "k1_sim_status") {
          if (scenario === "build" && !prepared)
            return {
              phase: "error",
              message: "Image missing",
              needsBuild: true,
            };
          if (scenario === "pending")
            return new Promise(
              (resolve) =>
                (window.finishStatus = () => resolve({ phase: "running" })),
            );
          return {
            phase: window.phase,
            message: window.phase === "error" ? "Docker stopped" : null,
          };
        }
        if (method === "k1_connect" && scenario === "lateReader")
          return new Promise(
            (resolve) => (window.finishReader = () => resolve(telemetry())),
          );
        if (method === "k1_connect" || method === "k1_get_snapshot")
          return telemetry();
        if (method === "k1_sim_request")
          return {
            field: { length: 14, width: 9 },
            robots: [{ id: "1", x: -1, y: 0, yaw: 0, active: true }],
            ball: { x: 1, y: 0 },
            robotCount: { min: 1, max: 5 },
            presets: [{ id: "kickoff", label: "Старт" }],
          };
        if (method === "k1_disconnect")
          return { connection: { status: "disconnected" } };
        if (method === "k1_sim_stop")
          return window.failedStop
            ? { phase: "error", message: "Cleanup failed" }
            : { phase: "stopped" };
        throw new Error("Unexpected command: " + method);
      },
    };
  }, scenario);
  await page.goto(fixture.url);
  await page.locator("#k1-simulator").click();
  await page
    .locator(
      scenario === "external" ? "#simulator-connect" : "#simulator-start",
    )
    .click();
  return page;
}
const commands = (page) =>
  page.evaluate(() => window.calls.map(([method]) => method));
const run = async (page) => {
  await page.evaluate(() => (window.phase = "running"));
  await page.locator("html[data-simulator] #simulator-panel").waitFor();
};
const stopped = async (page) => {
  await page.locator("#k1-simulator").waitFor();
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  assert.equal(await page.locator("html[data-simulator]").count(), 0);
};
test("managed K1 starts only on request, uses a temporary palette and stops both services", async (t) => {
  const page = await open(t);
  const surfaces = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--bg"),
    );
  const bg = await surfaces();
  await page.locator("#simulator-stop").waitFor();
  assert.deepEqual(
    (await commands(page)).filter((cmd) => cmd !== "k1_sim_status"),
    ["k1_sim_start"],
  );
  await run(page);
  await page.locator("#simulator-panel .sim-field-pitch").waitFor();
  await page.getByRole("button", { name: "Поставить на ноги" }).click();
  await page.waitForFunction(() =>
    window.calls.some(
      ([m, a]) =>
        m === "k1_sim_request" &&
        a.request.type === "resetRobot" &&
        a.request.id === "1",
    ),
  );
  await page.locator('[data-page="behavior-map"]').click();
  assert.equal(await page.locator(".sim-field").count(), 0);
  await page.locator('[data-page="dashboard"]').click();
  await page.locator(".sim-field-pitch").waitFor();
  assert.notEqual(await surfaces(), bg);
  assert.equal(
    await page.evaluate(() => localStorage.getItem("pacmahs.appearance")),
    null,
  );
  assert.deepEqual(
    await page.evaluate(
      () => window.calls.find(([m]) => m === "k1_connect")[1],
    ),
    { request: { source: "simulator" } },
  );
  await page.evaluate(() => {
    for (const payload of ["connection", "demo", "appearance"])
      window.onLayout({ payload });
  });
  await page.locator('[data-accent-choice="amber"]').click();
  await page.locator("#appearance-close").click();
  assert.equal(await page.locator("html").getAttribute("data-accent"), "teal");
  for (const width of [1360, 820, 520]) {
    await page.setViewportSize({ width, height: 620 });
    const box = await page.locator("#simulator-panel").boundingBox();
    assert.ok(
      box.width >= 246 &&
        box.x + box.width <= width &&
        box.y + box.height <= 620,
      JSON.stringify(box),
    );
    assert.equal(await page.locator("#simulator-stop").isVisible(), true);
  }
  await page.locator("#simulator-field-toggle").click();
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  await page.locator("#simulator-field-toggle").click();
  await page.locator("#simulator-panel").waitFor();
  await page.locator("#simulator-stop").click();
  await stopped(page);
  assert.equal(await surfaces(), bg);
  assert.equal(await page.locator("html").getAttribute("data-accent"), "amber");
  assert.deepEqual((await commands(page)).slice(-2), [
    "k1_disconnect",
    "k1_sim_stop",
  ]);
  assert.ok(!(await commands(page)).includes("k1_connect_pinned"));
});
test("image preparation is opt-in and explicitly cancellable", async (t) => {
  const page = await open(t, "build");
  await page.locator("#simulator-prepare").waitFor();
  assert.match(
    await page.locator("#simulator-dialog").innerText(),
    /интернет/i,
  );
  await page.locator("#simulator-prepare").click();
  await page.waitForFunction(() =>
    window.calls.some(([m, a]) => m === "k1_sim_start" && a?.prepare === true),
  );
  await page.locator("#simulator-stop").click();
  await stopped(page);
  assert.ok(!(await commands(page)).includes("k1_connect"));
});
test("cancelled startup ignores delayed running and never reconnects", async (t) => {
  const page = await open(t, "pending");
  await page.waitForFunction(() => !!window.finishStatus);
  await page.locator("#simulator-stop").click();
  await stopped(page);
  await page.evaluate(() => window.finishStatus());
  assert.deepEqual(await commands(page), [
    "k1_sim_start",
    "k1_sim_status",
    "k1_sim_stop",
  ]);
});
for (const event of ["process exit", "identity loss"]) {
  test(
    event +
      " deactivates the field and the temporary palette without reconnecting",
    async (t) => {
      const page = await open(t);
      await run(page);
      if (event === "process exit")
        await page.evaluate(() => (window.phase = "error"));
      else await page.evaluate(() => (window.foreign = true));
      await stopped(page);
      assert.match(
        await page.locator("#state").textContent(),
        event === "process exit" ? /Docker stopped/ : /не подтверждён/,
      );
      assert.equal(
        (await commands(page)).filter((m) => m === "k1_connect").length,
        1,
      );
      assert.equal((await commands(page)).at(-1), "k1_sim_stop");
    },
  );
}
test("a failed stop offers cleanup again and never switches to hardware", async (t) => {
  const page = await open(t);
  await run(page);
  await page.evaluate(() => (window.failedStop = true));
  await page.locator("#simulator-stop").click();
  await page.locator("#state").filter({ hasText: "Cleanup failed" }).waitFor();
  assert.equal(await page.locator("html[data-simulator]").count(), 0);
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  assert.equal(await page.locator("#k1-simulator").isVisible(), false);
  await page.evaluate(() => (window.failedStop = false));
  await page.locator("#simulator-stop").click();
  await stopped(page);
});

test("an external read-only source uses the palette but owns no process or field", async (t) => {
  const page = await open(t, "external");
  await page.locator("html[data-simulator]").waitFor();
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  await page.locator("#k1-stop").click();
  await stopped(page);
  assert.ok(!(await commands(page)).some((m) => m.startsWith("k1_sim_")));
});
test("launch rejection rolls back without attaching to an existing endpoint", async (t) => {
  const page = await open(t, "rejected");
  await page
    .locator("#state")
    .filter({ hasText: "Docker unavailable" })
    .waitFor();
  await stopped(page);
  assert.deepEqual(await commands(page), ["k1_sim_start", "k1_sim_stop"]);
});
test("a late reader is disconnected without repopulating a stopped field", async (t) => {
  const page = await open(t, "lateReader");
  await page.evaluate(() => (window.phase = "running"));
  await page.waitForFunction(() => !!window.finishReader);
  await page.locator("#simulator-stop").click();
  await page.evaluate(() => window.finishReader());
  await stopped(page);
  assert.deepEqual((await commands(page)).slice(-2), [
    "k1_disconnect",
    "k1_sim_stop",
  ]);
  assert.ok(!(await commands(page)).includes("k1_sim_request"));
});
test("page teardown removes session colors and reload does not start a process", async (t) => {
  const page = await open(t);
  await run(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  assert.equal(await page.locator("html[data-simulator]").count(), 0);
  assert.equal(await page.locator(".sim-field").count(), 0);
  await page.reload();
  await stopped(page);
  assert.deepEqual(await commands(page), []);
});
