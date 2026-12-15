import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function scene(t, width = 900, failGl = false) {
  const page = await fixture.browser.newPage({
    viewport: { width, height: 600 },
  });
  t.after(() => page.close());
  await page.route("**/viewport-fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<div id="view" style="position:fixed;inset:0;overflow:hidden"></div>',
    }),
  );
  await page.goto(fixture.url + "/viewport-fixture");
  await page.evaluate(async (failGl) => {
    if (failGl) {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        return type.startsWith("webgl") ? null : get.call(this, type, ...rest);
      };
    }
    const { createSim3dViewport } = await import("/src/sim-3d-renderer.ts");
    window.log = {
      edits: [],
      previews: [],
      blocked: 0,
      impulses: [],
      modes: [],
      errors: [],
      selections: [],
    };
    window.view3d = createSim3dViewport(document.getElementById("view"), {
      onSelect: (id) => log.selections.push(id),
      onMove: (...args) => log.edits.push(["move", ...args]),
      onForce: (...args) => log.edits.push(["force", ...args]),
      onPreview: (p) => log.previews.push(p),
      onBlocked: () => log.blocked++,
      onForcePreview: (n) => log.impulses.push(n),
      onModeChange: (mode) => log.modes.push(mode),
      onError: (message) => log.errors.push(message),
    });
    if (failGl) return;
    // Use the rest transforms of the actual shipped model for the live links.
    const response = await fetch("/sim-3d/k1.glb");
    const buffer = await response.arrayBuffer();
    const length = new DataView(buffer).getUint32(12, true);
    const model = JSON.parse(
      new TextDecoder().decode(new Uint8Array(buffer, 20, length)),
    );
    const links = {};
    for (const index of model.scenes[model.scene ?? 0].nodes) {
      const node = model.nodes[index];
      const [x, y, z] = node.translation ?? [0, 0, 0];
      const [i, j, k, w] = node.rotation ?? [0, 0, 0, 1];
      links[node.name] = {
        position: [x - 3, y, z + 0.555],
        quaternion: [w, i, j, k],
      };
    }
    window.frame = {
      matchEpoch: 1,
      paused: false,
      robots: [
        {
          id: "blue-1",
          generation: 1,
          yaw: 0,
          position: [-3, 0, 0.555],
          quaternion: [1, 0, 0, 0],
          links,
        },
      ],
      ball: { position: [0, 0, 0.0785], quaternion: [1, 0, 0, 0] },
    };
    view3d.update(frame);
    view3d.setSelection("blue-1");
    view3d.setCameraMode("top");
    view3d.setEditable(true);
  }, failGl);
  return page;
}

const log = (page) => page.evaluate(() => window.log);
const canvas = (page) => page.locator("#view canvas");
async function ready(page) {
  await page.waitForFunction(
    () =>
      document.querySelector("#view canvas")?.getAttribute("aria-busy") ===
        "false" || window.log.errors.some(Boolean),
  );
  assert.deepEqual((await log(page)).errors.filter(Boolean), []);
}

test("3D viewport picks, previews, commits once on release and cancels stale edits", async (t) => {
  const page = await scene(t);
  await ready(page);
  await page.mouse.move(450, 300);
  await page.mouse.down();
  await page.mouse.move(500, 250, { steps: 4 });
  const before = await log(page);
  assert.equal(before.selections.at(-1), "ball");
  assert.ok(before.previews.at(-1).x > 0 && before.previews.at(-1).y > 0);
  assert.deepEqual(before.edits, []);
  await page.mouse.up();
  const after = await log(page);
  assert.equal(after.edits.length, 1);
  assert.deepEqual(after.edits[0].slice(0, 2), ["move", "ball"]);
  assert.equal(after.previews.at(-1), null);
  for (const cancel of ["escape", "stale", "epoch", "blur", "offscreen"]) {
    await page.mouse.move(450, 300);
    await page.mouse.down();
    await page.mouse.move(470, 320);
    if (cancel === "escape") await page.keyboard.press("Escape");
    if (cancel === "stale")
      await page.evaluate(() => {
        view3d.setEditable(false);
        view3d.setEditable(true);
      });
    if (cancel === "epoch")
      await page.evaluate(() => {
        frame.matchEpoch++;
        view3d.update(frame);
      });
    if (cancel === "blur")
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    if (cancel === "offscreen") await page.mouse.move(990, 680);
    await page.mouse.up();
    await page.evaluate(() => view3d.setEditable(true));
    assert.equal((await log(page)).edits.length, 1, cancel);
  }
  await page.keyboard.press("Shift+ArrowLeft");
  assert.deepEqual((await log(page)).edits[1], ["move", "ball", -0.5, 0]);
  await page.evaluate(() => view3d.dispose());
  assert.equal(await canvas(page).count(), 0);
});

test("3D narrow viewport: real K1 pick, slot replacement, camera and force isolation", async (t) => {
  const page = await scene(t, 480);
  await ready(page);
  const marker = page.locator('#view [data-player="blue-1"]');
  const box = await marker.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(110, 380);
  await page.evaluate(() => {
    frame.robots[0].generation++;
    view3d.update(frame);
  });
  await page.mouse.up();
  assert.equal((await log(page)).selections.at(-1), "blue-1");
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.setForceMode(true));
  for (const paused of [true, false]) {
    await page.evaluate((paused) => {
      frame.paused = paused;
      view3d.update(frame);
    }, paused);
    await page.mouse.move(240, 300);
    await page.mouse.down();
    await page.mouse.move(390, 230);
    assert.deepEqual((await log(page)).edits, []);
    await page.mouse.up();
    if (paused) assert.deepEqual((await log(page)).edits, []);
  }
  const { edits } = await log(page);
  assert.equal(edits.length, 1);
  const [type, id, fx, fy, fz] = edits[0];
  assert.equal(type, "force");
  assert.equal((await log(page)).impulses.at(-2), 10);
  assert.equal((await log(page)).impulses.at(-1), null);
  assert.equal(id, "ball");
  assert.ok(fx > 0 && fy > 0 && fz === 0 && Math.hypot(fx, fy) <= 10);
  await page.evaluate(() => {
    view3d.setCameraMode("follow");
    view3d.setEditable(false);
  });
  await page.mouse.move(110, 250);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(135, 275);
  await page.mouse.up({ button: "right" });
  await page.mouse.wheel(0, 200);
  await page.keyboard.press("ArrowRight");
  assert.equal((await log(page)).modes.at(-1), "free");
  assert.equal((await log(page)).edits.length, 1);
  await page.evaluate(() => view3d.dispose());
});

test("WebGL unavailable leaves no interactive canvas or simulated edits", async (t) => {
  const page = await scene(t, 640, true);
  await page.waitForFunction(() => window.log.errors.some(Boolean));
  assert.match((await log(page)).errors.at(-1), /WebGL/);
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.dispose());
});

test("3D checks the live placement again while holding still and latches no stale gesture", async (t) => {
  const page = await scene(t);
  await ready(page);
  await page.mouse.move(450, 300);
  await page.mouse.down();
  await page.mouse.move(500, 300);
  const target = (await log(page)).previews.at(-1);
  assert.equal(target.blocked, false);
  // A different player can walk into the preview while the pointer holds still.
  await page.evaluate(({ x, y }) => {
    const actor = frame.robots[0];
    for (const link of Object.values(actor.links)) {
      link.position[0] += x - actor.position[0];
      link.position[1] += y - actor.position[1];
    }
    actor.position = [x, y, actor.position[2]];
    view3d.update(frame);
  }, target);
  assert.equal((await log(page)).previews.at(-1).blocked, true);
  await page.mouse.up();
  assert.deepEqual((await log(page)).edits, []);
  await page.mouse.move(450, 300);
  await page.mouse.down();
  await page.mouse.move(895, 300);
  assert.equal((await log(page)).previews.at(-1).blocked, true);
  await page.mouse.up();
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.dispose());
});

test("3D context loss and incomplete links fail closed, then a fresh gesture works", async (t) => {
  const page = await scene(t);
  await ready(page);
  await page.mouse.move(450, 300);
  await page.mouse.down();
  await page.mouse.move(500, 255);
  await canvas(page).evaluate((element) =>
    element.dispatchEvent(new Event("webglcontextlost", { cancelable: true })),
  );
  assert.match((await log(page)).errors.at(-1), /контекст/);
  await page.mouse.up();
  await page.keyboard.press("ArrowRight");
  await canvas(page).evaluate((element) =>
    element.dispatchEvent(new Event("webglcontextrestored")),
  );
  assert.equal((await log(page)).errors.at(-1), null);
  await page.evaluate(() => {
    const robot = frame.robots[0];
    view3d.update({
      ...frame,
      robots: [{ ...robot, links: { Trunk: robot.links.Trunk } }],
    });
  });
  assert.match((await log(page)).errors.at(-1), /K1/);
  await page.keyboard.press("ArrowRight");
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.update(frame));
  assert.equal((await log(page)).errors.at(-1), null);
  await page.keyboard.press("ArrowRight");
  assert.deepEqual((await log(page)).edits, [["move", "ball", 0.1, 0]]);
  await page.evaluate(() => {
    view3d.dispose();
    view3d.dispose();
  });
  assert.equal(await page.locator("#view > *").count(), 0);
});

test("3D full-size orbit changes the field compass without moving any objects", async (t) => {
  const page = await scene(t, 1200);
  await ready(page);
  const heading = () =>
    page
      .locator(".sim3d-axes")
      .evaluate((node) => getComputedStyle(node).transform);
  await page.evaluate(() => view3d.setCameraMode("free"));
  await page.locator(".sim3d-axes").waitFor({ state: "visible" });
  const before = await heading();
  await page.mouse.move(140, 90);
  await page.mouse.down();
  await page.mouse.move(300, 145, { steps: 2 });
  await page.mouse.up();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  assert.equal((await log(page)).modes.at(-1), "free");
  assert.notEqual(await heading(), before);
  await page.keyboard.press("Home");
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  assert.equal(await heading(), before);
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.dispose());
});

test("3D picks a live K1 link, keeps team colours on crash and exposes keyboard bounds", async (t) => {
  const page = await scene(t);
  await ready(page);
  const marker = page.locator('#view [data-player="blue-1"]');
  const box = await marker.boundingBox();
  assert.ok(box);
  const color = () =>
    marker.evaluate((node) => getComputedStyle(node).backgroundColor);
  const initial = await color();
  // Isolate one link across the centre line to prove that picks follow the
  // world transform of the actual mesh, not a projected torso or badge.
  await page.evaluate(() => {
    const robot = frame.robots[0];
    robot.links.Head_2.position = [3, 0, 1];
    robot.codeStatus = "crashed";
    view3d.update(frame);
    return new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
  });
  await page.mouse.click(900 - (box.x + box.width / 2), 300);
  assert.equal((await log(page)).selections.at(-1), "blue-1");
  assert.equal(await marker.getAttribute("data-status"), "crashed");
  assert.equal(await color(), initial);
  assert.equal(await page.locator(".sim3d-axes").isVisible(), false);
  await page.evaluate(() => {
    frame.ball.position = [-6.85, -4.4, 0.0785];
    view3d.update(frame);
    view3d.setSelection("ball");
    document.querySelector("canvas").focus();
  });
  await page.keyboard.press("ArrowLeft");
  assert.equal((await log(page)).blocked, 1);
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.recenter());
  assert.equal((await log(page)).modes.at(-1), "free");
  await page.evaluate(() => view3d.dispose());
});

test("3D top view never puts a teammate's badge over an aligned K1 pick target", async (t) => {
  // At this canvas size a legal 0.86 m interval is exactly one badge offset.
  const page = await scene(t, 528);
  await ready(page);
  const centres = await page.evaluate(() => {
    const source = frame.robots[0];
    const scale = innerWidth / 16.3;
    frame.robots = Array.from({ length: 6 }, (_, i) => {
      const player = structuredClone(source);
      player.id = (i < 3 ? "blue-" : "red-") + ((i % 3) + 1);
      const y = ((i - 2.5) * 28) / scale;
      player.position[1] = y;
      for (const link of Object.values(player.links)) link.position[1] += y;
      return player;
    });
    view3d.update(frame);
    return frame.robots.map((p) => ({
      id: p.id,
      x: innerWidth / 2 + p.position[0] * scale,
      y: innerHeight / 2 - p.position[1] * scale,
    }));
  });
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".sim3d-player-tag:not([hidden])").length === 6,
  );
  for (const point of centres) await page.mouse.click(point.x, point.y);
  assert.deepEqual(
    (await log(page)).selections,
    centres.map((p) => p.id),
  );
  const badges = await page.locator(".sim3d-player-tag").evaluateAll((tags) =>
    tags.map((tag) => {
      const { x, y, width, height } = tag.getBoundingClientRect();
      return { id: tag.dataset.player, x: x + width / 2, y: y + height / 2 };
    }),
  );
  for (const badge of badges) {
    for (const point of centres)
      assert.ok(Math.hypot(badge.x - point.x, badge.y - point.y) >= 24);
    await page.mouse.click(badge.x, badge.y);
    assert.equal((await log(page)).selections.at(-1), badge.id);
  }
  assert.deepEqual((await log(page)).edits, []);
  await page.evaluate(() => view3d.dispose());
});
