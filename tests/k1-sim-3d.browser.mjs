import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

// Exercise the actual secondary entrypoint and IPC contract, independently of
// the machine's GPU. Real canvas picking has separate renderer coverage.
async function openScene(t, expired = false) {
  const page = await fixture.browser.newPage({
    viewport: { width: 1180, height: 760 },
  });
  page.setDefaultTimeout(15_000);
  t.after(() => page.close());
  await page.route("**/src/sim-3d-renderer.ts*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `
      export function createSim3dViewport(root, events) {
        const canvas = document.createElement('canvas');
        canvas.tabIndex = 0;
        root.append(canvas);
        window.scene = { events, modes: [], editable: false };
        return {
          update(s) { window.scene.frame = s; },
          setSelection(id) { window.scene.selected = id; },
          setEditable(on) { window.scene.editable = on; },
          setCameraMode(mode) { window.scene.modes.push(mode); events.onModeChange(mode); },
          setForceMode(on) { window.scene.force = on; },
          recenter() { window.scene.centered = true; },
          dispose() { window.scene.disposed = true; canvas.remove(); }
        }
      }`,
    }),
  );
  await page.addInitScript((expired) => {
    window.expired = expired;
    window.calls = [];
    window.edits = [];
    const pose = { position: [0, 0, 0.5], quaternion: [1, 0, 0, 0] };
    const robot = (team, n) => ({
      ...pose,
      id: team + "-" + n,
      generation: 1,
      team,
      active: team === "blue" && n === 1,
      mode: team === "blue" ? "active" : "static",
      codeStatus: team === "blue" ? "running" : "inactive",
      fallen: false,
      x: n,
      y: team === "blue" ? 1 : -1,
      yaw: 0,
      links: { torso: pose },
    });
    window.world = {
      field: { length: 14, width: 9 },
      robotCount: { min: 1, max: 6 },
      robots: ["blue", "red"].flatMap((team) =>
        [1, 2, 3].map((n) => robot(team, n)),
      ),
      ball: { ...pose, x: 0, y: 0 },
      presets: [
        { id: "kickoff", label: "Стартовые позиции" },
        { id: "blue-attack", label: "Атака синих" },
      ],
      simTime: 65.2,
      matchTime: 65.2,
      paused: false,
      speed: 1,
      matchEpoch: 1,
    };
    window.__TAURI_INTERNALS__ = {
      async invoke(method, args) {
        window.calls.push([method, args]);
        if (window.expired) throw "Сессия 3D-окна завершена.";
        if (method === "k1_simulator_3d_session") return "test-session";
        if (method !== "k1_sim_request" || args.sessionId !== "test-session")
          throw "Unexpected IPC " + method;
        const r = args.request,
          w = window.world;
        if (r.type === "scene3dSnapshot") {
          if (window.offline) throw "Нет ответа.";
          if (window.missOnce) {
            window.missOnce = false;
            throw "Симулятор занят, повтори команду.";
          }
          if (window.hold)
            await new Promise((resolve) => {
              window.release = resolve;
            });
          return structuredClone(w);
        }
        const { matchEpoch, expectedGeneration, ...body } = r;
        const target = w.robots.find((robot) => robot.id === r.id);
        if (
          matchEpoch !== w.matchEpoch ||
          expectedGeneration !== target?.generation
        )
          throw "Missing or stale command guard";
        window.edits.push(body);
        if (window.rejectEdit) throw window.rejectEdit;
        if (r.type === "setPaused") w.paused = r.paused;
        if (r.type === "step") w.matchTime += 0.02;
        if (r.type === "setSpeed") w.speed = r.speed;
        if (r.type === "resetMatch") {
          w.matchTime = 0;
          w.matchEpoch++;
        }
        if (r.type === "removeRobot")
          w.robots = w.robots.filter((p) => p.id !== r.id);
        if (r.type === "addRobot") w.robots.push(robot(r.team, 3));
        if (r.type === "resetRobot")
          w.robots.find((p) => p.id === r.id).fallen = false;
        if (r.type === "setRobotMode")
          w.robots.find((p) => p.id === r.id).mode = r.mode;
        if (r.type === "rotateRobot")
          w.robots.find((p) => p.id === r.id).yaw = r.yaw;
        if (r.type === "moveBall")
          Object.assign(w.ball, { x: r.x, y: r.y, position: [r.x, r.y, 0.1] });
        return structuredClone(w);
      },
    };
  }, expired);
  await page.goto(fixture.url + "/simulator-3d.html");
  await page.locator(".sim3d").waitFor();
  if (!expired) await page.waitForFunction(() => window.scene?.editable);
  return page;
}

const edits = (page) => page.evaluate(() => window.edits);
const query = (page, action) => page.locator("[data-action='" + action + "']");
const row = (page, id) => page.locator("[data-player='" + id + "']");

test("3D transport changes the existing match only, with confirmed pause, single step and reset", async (t) => {
  const page = await openScene(t);
  const step = query(page, "step");
  assert.ok(await step.isDisabled());
  await query(page, "pause").click();
  await step.click();
  await page.waitForFunction(() => window.scene.frame.matchTime > 65.21);
  await query(page, "speed").selectOption("0.5");
  await page.waitForFunction(() => window.scene.frame.speed === 0.5);
  await query(page, "restart").click();
  await page.keyboard.press("Escape");
  assert.deepEqual(await edits(page), [
    { type: "setPaused", paused: true },
    { type: "step" },
    { type: "setSpeed", speed: 0.5 },
  ]);
  await query(page, "restart").click();
  await page
    .locator("dialog[open]")
    .getByRole("button", { name: "Сбросить" })
    .click();
  await page.waitForFunction(() => window.scene.frame.matchTime === 0);
  assert.equal(await page.locator("[data-player]").count(), 7);
  const calls = await page.evaluate(() => window.calls);
  assert.deepEqual(
    [...new Set(calls.map(([m]) => m))],
    ["k1_simulator_3d_session", "k1_sim_request"],
  );
  assert.ok(
    calls.slice(1).every(([, args]) => args.sessionId === "test-session"),
  );
  for (const [, { request }] of calls.slice(1)) {
    if (request.type === "scene3dSnapshot")
      assert.deepEqual(request, { type: "scene3dSnapshot" });
    else assert.equal(request.matchEpoch, 1);
  }
  assert.equal(
    calls.filter(([m]) => m === "k1_simulator_3d_session").length,
    1,
  );
});

test("3D inspector preserves selection and shows physical and code failures separately", async (t) => {
  const page = await openScene(t);
  await page.evaluate(() => {
    Object.assign(window.world.robots[4], {
      fallen: true,
      codeStatus: "crashed",
      mode: "active",
    });
  });
  const player = row(page, "red-2");
  await player.click();
  await page.waitForFunction(
    () =>
      window.scene.selected === "red-2" && window.scene.frame.robots[4].fallen,
  );
  assert.match(await player.innerText(), /Упал/);
  assert.match(await player.innerText(), /Сбой/);
  assert.ok(await query(page, "left").isDisabled());
  await page.evaluate(() => window.scene.events.onBlocked());
  await page.getByText("Место недоступно.").waitFor();
  assert.deepEqual(await edits(page), []);
  await query(page, "upright").click();
  await query(page, "left").click();
  const results = await edits(page);
  assert.deepEqual(results[0], { type: "resetRobot", id: "red-2" });
  assert.equal(results[1].type, "rotateRobot");
  assert.ok(Math.abs(results[1].yaw - Math.PI / 12) < 1e-6);
  await page.evaluate(() => window.scene.events.onSelect("ball"));
  await query(page, "push").click();
  await page.waitForFunction(() => window.scene.editable);
  assert.equal((await edits(page)).at(-1).id, "ball");
  await page.evaluate(() => window.scene.events.onMove("ball", 1, 2));
  await page.waitForFunction(() => window.scene.frame.ball.x === 1);
  assert.deepEqual((await edits(page)).at(-1), {
    type: "moveBall",
    x: 1,
    y: 2,
  });
});

test("3D viewport keeps camera controls local and disables pushes on pause", async (t) => {
  const page = await openScene(t);
  await query(page, "top").click();
  await query(page, "follow").click();
  await query(page, "center").click();
  assert.ok(
    await page.evaluate(
      () => window.scene.centered && window.scene.modes.includes("follow"),
    ),
  );
  assert.deepEqual(await edits(page), []);
  await query(page, "force").click();
  assert.ok(await page.evaluate(() => window.scene.force));
  await page.locator(".sim3d-viewport canvas").press("Space");
  await page.waitForFunction(() => window.scene.frame.paused);
  assert.ok(await query(page, "force").isDisabled());
  assert.equal(await page.evaluate(() => window.scene.force), false);
  await page.evaluate(() => window.scene.events.onForce("ball", 1, 2, 0));
  assert.deepEqual(await edits(page), [{ type: "setPaused", paused: true }]);
});

test("3D scene never relaunches an expired match, or replays edits after a stalled read", async (t) => {
  const expired = await openScene(t, true);
  await expired.getByText("Матч завершён", { exact: true }).first().waitFor();
  assert.ok(await query(expired, "pause").isDisabled());
  assert.equal(await expired.evaluate(() => window.calls.length), 1);
  const page = await openScene(t);
  await page.evaluate(() => (window.hold = true));
  await page.waitForFunction(() => window.release && !window.scene.editable);
  await page.evaluate(() => {
    window.scene.events.onMove("ball", 1, 2);
    window.hold = false;
    window.release();
  });
  await page.waitForFunction(() => window.scene.editable);
  assert.deepEqual(await edits(page), []);
  await page.evaluate(
    () => (window.rejectEdit = "Position occupied by another robot"),
  );
  await page.evaluate(() => window.scene.events.onMove("ball", 1, 2));
  await page.getByText("Место занято другим роботом.").waitFor();
  await page.waitForFunction(() => window.scene.editable);
  assert.equal((await edits(page)).length, 1);
  assert.equal(await page.evaluate(() => window.scene.frame.ball.x), 0);
});

test("3D layout fits native minimum and a large window without hidden actions", async (t) => {
  const page = await openScene(t);
  for (const [width, height] of [
    [800, 520],
    [1180, 760],
    [1800, 1024],
  ]) {
    await page.setViewportSize({ width, height });
    const result = await page.evaluate(() => {
      const view = document
        .querySelector(".sim3d-viewport")
        .getBoundingClientRect();
      return {
        canvasUsable: view.width >= 450 && view.height >= 340,
        actionsOnScreen:
          document
            .querySelector("[data-action='apply']")
            .getBoundingClientRect().bottom <=
          document.querySelector("aside").getBoundingClientRect().bottom + 1,
        clipped: [
          ...document.querySelectorAll(
            ".sim3d, .sim3d header, .sim3d aside, .sim3d button, .sim3d select",
          ),
        ]
          .filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
          .map((e) => e.outerHTML.slice(0, 100)),
      };
    });
    assert.ok(result.canvasUsable);
    assert.ok(result.actionsOnScreen);
    assert.deepEqual(result.clipped, []);
  }
});

test("3D handles a full roster, frees the right team and applies a formation", async (t) => {
  const page = await openScene(t);
  assert.ok(await query(page, "add").isDisabled());
  await row(page, "blue-3").click();
  await query(page, "remove").click();
  await query(page, "confirm").click();
  await row(page, "blue-3").waitFor({ state: "detached" });
  await query(page, "add").click();
  assert.equal(await query(page, "team").inputValue(), "blue");
  assert.ok(await query(page, "team").locator("[value='red']").isDisabled());
  await query(page, "initial").selectOption("active");
  await query(page, "create").click();
  await row(page, "blue-3").click();
  assert.deepEqual(
    await page
      .locator("[data-player]")
      .evaluateAll((buttons) => buttons.map((b) => b.dataset.player)),
    ["blue-1", "blue-2", "blue-3", "red-1", "red-2", "red-3", "ball"],
  );
  await query(page, "mode").selectOption("static");
  await query(page, "preset").selectOption({ label: "Атака синих" });
  await query(page, "apply").click();
  await page.waitForFunction(() => window.scene.editable);
  assert.deepEqual(await edits(page), [
    { type: "removeRobot", id: "blue-3" },
    { type: "addRobot", team: "blue", mode: "active" },
    { type: "setRobotMode", id: "blue-3", mode: "static" },
    { type: "applyPreset", id: "blue-attack" },
  ]);
});

test("3D rejects a queued edit if this number now refers to a different robot", async (t) => {
  const page = await openScene(t);
  await page.evaluate(() => (window.hold = true));
  await page.waitForFunction(() => !!window.release);
  await page.evaluate(() => {
    window.scene.events.onMove("blue-1", 1, 2);
    window.world.robots[0].generation++;
    window.hold = false;
    window.release();
  });
  await page
    .getByText("Состав или состояние матча изменились. Повтори действие.")
    .waitFor();
  assert.deepEqual(await edits(page), []);
  await query(page, "restart").click();
  await page.evaluate(() => window.world.matchEpoch++);
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  await page.evaluate(() => window.scene.events.onMove("blue-1", 2, 3));
  await page.waitForFunction(() => window.edits.length === 1);
  assert.deepEqual(
    await page.evaluate(
      () =>
        window.calls.find(([, args]) => args?.request?.type === "moveRobot")[1]
          .request,
    ),
    {
      type: "moveRobot",
      id: "blue-1",
      x: 2,
      y: 3,
      expectedGeneration: 2,
      matchEpoch: 2,
    },
  );
});

test("3D ignores one busy read but fails closed on a prolonged outage or malformed scene", async (t) => {
  const page = await openScene(t);
  await page.evaluate(() => {
    window.states = [];
    const root = document.querySelector(".sim3d");
    new MutationObserver(() => window.states.push(root.dataset.state)).observe(
      root,
      { attributes: true, attributeFilter: ["data-state"] },
    );
    window.missOnce = true;
    window.world.matchTime = 77;
  });
  await page.waitForFunction(() => window.scene.frame.matchTime === 77);
  assert.deepEqual(await page.evaluate(() => window.states), []);
  await page.evaluate(() => (window.offline = true));
  await page.locator(".sim3d[data-state='stale']").waitFor();
  assert.ok(await query(page, "pause").isDisabled());
  await page.evaluate(() => (window.offline = false));
  await page.waitForFunction(() => window.scene.editable);
  await query(page, "restart").click();
  await page.evaluate(() => (window.world.ball.position = [1, 2]));
  await page
    .getByText("Симулятор прислал неполную 3D-сцену.", { exact: false })
    .waitFor();
  assert.ok(await query(page, "pause").isDisabled());
  assert.equal(await page.locator("dialog[open]").count(), 0);
  assert.deepEqual(await edits(page), []);
});

test("3D does not rebind an ended session on page visibility changes", async (t) => {
  const page = await openScene(t);
  await page.evaluate(() => (window.expired = true));
  await page.locator(".sim3d[data-state='ended']").waitFor();
  const stopped = await page.evaluate(() => window.calls.length);
  const resumed = await page.evaluate(() => {
    window.expired = false;
    document.dispatchEvent(new Event("visibilitychange"));
    return window.calls.length;
  });
  assert.equal(resumed, stopped);
  assert.ok(await query(page, "pause").isDisabled());
});

test("WebGL errors retain pause and resume but disable spatial controls", async (t) => {
  const page = await openScene(t);
  await query(page, "force").click();
  await page.evaluate(() => window.scene.events.onError("WebGL 2 недоступен."));
  await page.getByText("WebGL 2 недоступен.").waitFor();
  for (const key of ["left", "push", "force", "top", "move"])
    assert.ok(await query(page, key).isDisabled(), key);
  await query(page, "pause").click();
  await query(page, "step").click();
  await query(page, "pause").click();
  await page.waitForFunction(() => !window.scene.frame.paused);
  await page.evaluate(() => window.scene.events.onError(null));
  assert.ok(await query(page, "move").isEnabled());
  assert.equal(await page.evaluate(() => window.scene.force), false);
  assert.deepEqual(await edits(page), [
    { type: "setPaused", paused: true },
    { type: "step" },
    { type: "setPaused", paused: false },
  ]);
});

test("3D keyboard works on first open, without hijacking controls or dialogs", async (t) => {
  const page = await openScene(t);
  assert.ok(
    await page.evaluate(() => document.activeElement === document.body),
  );
  await page.keyboard.press("?");
  await page.locator("[data-dialog='help'][open]").waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.scene.frame.paused);
  await page.keyboard.press("Period");
  await page.waitForFunction(() => window.scene.frame.matchTime > 65.21);
  await query(page, "strength").focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("?");
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await query(page, "top").press("Space");
  await page.waitForFunction(() => window.scene.modes.includes("top"));
  await query(page, "restart").click();
  await page.keyboard.press("Space");
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  await page.locator(".sim3d-viewport canvas").press("?");
  await page.locator("[data-dialog='help'][open]").waitFor();
  assert.deepEqual(await edits(page), [
    { type: "setPaused", paused: true },
    { type: "step" },
  ]);
});
