import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function panel(t, width = 300, initiallyHidden = false) {
  const page = await fixture.browser.newPage({
    viewport: { width: 860, height: 720 },
  });
  t.after(() => page.close());
  if (initiallyHidden) {
    await page.addInitScript(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
    });
  }
  await page.goto(fixture.url);
  await page.evaluate(async (width) => {
    const { mountSimField } = await import("/src/sim-field.ts");
    const host = document.createElement("section");
    Object.assign(host.style, {
      position: "fixed",
      inset: "0 auto auto 0",
      width: width + "px",
      height: "610px",
      background: "var(--panel)",
      zIndex: "100",
    });
    document.body.append(host);
    window.testWorld = {
      field: { length: 14, width: 9 },
      robotCount: { min: 1, max: 6 },
      robots: [
        {
          id: "blue-1",
          team: "blue",
          mode: "active",
          fallen: false,
          codeStatus: "running",
          x: -3.5,
          y: 2.25,
          yaw: Math.PI / 2,
          active: true,
        },
      ],
      ball: { x: 0, y: 0 },
      presets: [
        { id: "kickoff", label: "Стартовые позиции" },
        { id: "defense", label: "Оборона" },
      ],
    };
    window.edits = [];
    window.reads = 0;
    window.handle = mountSimField(host, async (req) => {
      const w = window.testWorld;
      if (req.type === "snapshot") {
        window.reads++;
        if (window.holdRead)
          return new Promise((resolve, reject) => {
            window.releaseRead = (fail = false) =>
              fail
                ? reject(new Error("Пропущен кадр"))
                : resolve(structuredClone(w));
          });
        if (window.offline) throw new Error("Стенд недоступен");
      } else {
        window.edits.push(req);
        if (window.holdEdit)
          await new Promise((resolve) => {
            window.releaseEdit = resolve;
          });
        if (window.rejectEdit)
          throw new Error(
            typeof window.rejectEdit === "string"
              ? window.rejectEdit
              : "Пересечение объектов",
          );
        if (req.type === "setTiming")
          Object.assign(w.timing, {
            cameraFps: req.cameraFps,
            speedPercent: req.speedPercent,
          });
        if (req.type === "addRobot") {
          const slot = [1, 2, 3].find(
            (n) => !w.robots.some((r) => r.id === req.team + "-" + n),
          );
          if (!slot) throw new Error("Team already has three K1s");
          w.robots.push({
            id: req.team + "-" + slot,
            team: req.team,
            mode: req.mode,
            active: false,
            fallen: false,
            codeStatus: req.mode === "static" ? "inactive" : "starting",
            x: req.team === "blue" ? -2 : 3,
            y: slot - 1,
            yaw: 0,
          });
        }
        if (req.type === "removeRobot") {
          if (w.robots.length === 1)
            throw new Error("Keep at least one K1 in the simulation");
          w.robots = w.robots.filter((r) => r.id !== req.id);
          if (!w.robots.some((r) => r.active)) w.robots[0].active = true;
        }
        if (req.type === "setRobotMode") {
          const robot = w.robots.find((r) => r.id === req.id);
          robot.mode = req.mode;
          robot.codeStatus = req.mode === "active" ? "starting" : "inactive";
        }
        if (req.type === "resetRobot")
          w.robots.find((r) => r.id === req.id).fallen = false;
        if (req.type === "moveRobot") {
          const robot = w.robots.find((r) => r.id === req.id);
          // The model, not the optimistic pointer preview, has the last word.
          Object.assign(robot, { x: Math.round(req.x), y: Math.round(req.y) });
        }
        if (req.type === "moveBall") w.ball = { x: req.x, y: req.y };
        if (req.type === "applyPreset") w.ball = { x: -1, y: 0 };
      }
      return structuredClone(w);
    });
  }, width);
  await page
    .locator('.sim-field [data-entity="blue-1"]')
    .waitFor({ timeout: 4000 });
  return page;
}

const edits = (page) => page.evaluate(() => window.edits);
const pitch = (page) => page.locator(".sim-field-pitch");
const entity = (page, id) =>
  page.locator(`.sim-field-pitch [data-entity="${id}"]`);
const center = async (target) => {
  const { x, y, width, height } = await target.boundingBox();
  return { x: x + width / 2, y: y + height / 2 };
};
const near = (a, b, tolerance = 1) =>
  assert.ok(Math.abs(a - b) < tolerance, `${a} vs ${b}`);

test("place a robot and ball in world coordinates, reconcile with simulation, and use arrow keys", async (t) => {
  const page = await panel(t);
  const field = await pitch(page).boundingBox();
  const first = entity(page, "blue-1");
  const ball = entity(page, "ball");
  const start = await center(first);
  near(start.x, field.x + field.width / 4);
  near(start.y, field.y + field.height / 4);
  const target = {
    x: field.x + field.width * 0.75,
    y: field.y + field.height * 0.75,
  };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 4 });
  near((await center(first)).x, target.x, 2);
  assert.deepEqual(await edits(page), []);
  await page.mouse.up();
  const move = (await edits(page))[0];
  assert.equal(move.type, "moveRobot");
  assert.equal(move.id, "blue-1");
  near(move.x, 3.5, 0.1);
  near(move.y, -2.25, 0.1);
  near((await center(first)).y, field.y + field.height * (0.5 + 2 / 9));
  await ball.dragTo(pitch(page), {
    targetPosition: { x: field.width * 0.25, y: field.height * 0.75 },
  });
  const shifted = (await edits(page))[1];
  assert.equal(shifted.type, "moveBall");
  near(shifted.x, -3.5, 0.1);
  near(shifted.y, -2.25, 0.1);
  await ball.press("ArrowUp");
  near((await edits(page))[2].y, shifted.y + 0.1, 0.001);
  await first.press("Shift+ArrowLeft");
  near((await edits(page))[3].x, Math.round(move.x) - 0.5, 0.001);
});

test("cancel pointer gestures and recover the real position when the simulator rejects an edit", async (t) => {
  const page = await panel(t);
  const first = entity(page, "blue-1");
  const start = await center(first);
  for (const reason of ["Escape", "blur", "pointercancel", "reject"]) {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 54, start.y + 8);
    if (reason === "Escape") await page.keyboard.press("Escape");
    if (reason === "blur")
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    if (reason === "pointercancel")
      await first.evaluate((el) =>
        el.dispatchEvent(
          new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }),
        ),
      );
    if (reason === "reject")
      await page.evaluate(() => {
        window.rejectEdit = true;
      });
    await page.mouse.up();
    if (reason === "reject")
      await page
        .getByText("Пересечение объектов", { exact: false })
        .waitFor({ timeout: 2500 });
    assert.equal(
      (await edits(page)).length,
      reason === "reject" ? 1 : 0,
      reason,
    );
    near((await center(first)).x, start.x);
  }
});

test("team size, passive selection, standing up, presets and a compact frame", async (t) => {
  const page = await panel(t, 246);
  const root = page.locator(".sim-field");
  const add = root.getByRole("button", { name: "Добавить робота" });
  const remove = root.getByRole("button", { name: "Удалить робота" });
  assert.ok(await remove.isDisabled());
  await add.click();
  const second = entity(page, "blue-2");
  await second.click();
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  await root.getByRole("button", { name: /Поставить на ноги/ }).click();
  assert.deepEqual((await edits(page)).slice(0, 2), [
    { type: "addRobot", team: "blue", mode: "static" },
    { type: "resetRobot", id: "blue-2" },
  ]);
  await remove.click();
  assert.equal(await second.count(), 0);
  assert.equal(
    await entity(page, "blue-1").getAttribute("aria-pressed"),
    "true",
  );
  await add.click();
  await add.click();
  assert.ok(await add.isDisabled());
  const presets = root.getByRole("combobox", { name: "Расстановка" });
  await presets.selectOption("defense");
  await page.evaluate(() => window.handle.refresh());
  await root.getByRole("button", { name: "Применить расстановку" }).click();
  assert.deepEqual((await edits(page)).at(-1), {
    type: "applyPreset",
    id: "defense",
  });
  for (const width of [246, 360, 760]) {
    await root.evaluate((el, w) => {
      el.parentElement.style.width = w + "px";
    }, width);
    assert.ok(await root.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const box = await pitch(page).boundingBox();
    near(box.width / box.height, 14 / 9, 0.02);
  }
});

test("world feed survives a transient error; disposal suppresses queued edits and late replies", async (t) => {
  const page = await panel(t);
  await page.evaluate(() => {
    window.offline = true;
    window.handle.refresh();
  });
  await page
    .getByText("Стенд недоступен", { exact: false })
    .waitFor({ timeout: 3000 });
  assert.equal(await entity(page, "blue-1").isVisible(), false);
  await page.evaluate(() => {
    window.offline = false;
    window.handle.refresh();
  });
  await entity(page, "blue-1").waitFor({ timeout: 3000 });
  await page.evaluate(() => {
    window.holdRead = true;
    window.handle.refresh();
  });
  await page.waitForFunction(() => !!window.releaseRead);
  await entity(page, "blue-1").press("ArrowLeft");
  await page.evaluate(() => {
    window.handle.dispose();
    window.releaseRead();
  });
  assert.deepEqual(await edits(page), []);
  assert.equal(await page.locator(".sim-field").count(), 0);
});

test("drag and keyboard respect the different simulator boundary margins", async (t) => {
  const page = await panel(t);
  const field = await pitch(page).boundingBox();
  const robot = entity(page, "blue-1");
  const ball = entity(page, "ball");
  await robot.dragTo(pitch(page), { targetPosition: { x: 1, y: 1 } });
  await ball.dragTo(pitch(page), {
    targetPosition: { x: field.width - 1, y: field.height - 1 },
  });
  assert.deepEqual(await edits(page), [
    { type: "moveRobot", id: "blue-1", x: -6.7, y: 4.2 },
    { type: "moveBall", x: 6.85, y: -4.4 },
  ]);
  await ball.press("Shift+ArrowRight");
  const last = (await edits(page)).at(-1);
  assert.deepEqual(last, { type: "moveBall", x: 6.85, y: -4.4 });
  assert.ok(
    await page
      .locator(".sim-field")
      .getByRole("button", { name: /Поставить на ноги/ })
      .isDisabled(),
  );
});

test("hold a single drop preview until a delayed simulator authorizes the position", async (t) => {
  const page = await panel(t);
  const ball = entity(page, "ball");
  const field = await pitch(page).boundingBox();
  await page.evaluate(() => {
    window.holdEdit = true;
  });
  await ball.dragTo(pitch(page), {
    targetPosition: { x: field.width * 0.75, y: field.height * 0.25 },
  });
  await page.waitForFunction(() => !!window.releaseEdit);
  near((await center(ball)).x, field.x + field.width * 0.75, 2);
  assert.equal(await page.evaluate(() => window.testWorld.ball.x), 0);
  await ball.press("ArrowRight");
  assert.equal((await edits(page)).length, 1);
  await page.evaluate(() => window.releaseEdit());
  await page.waitForFunction(() => window.testWorld.ball.x > 3);
  near((await center(ball)).x, field.x + field.width * 0.75, 2);
});

test("initial field loads once even when the native window starts in the background", async (t) => {
  const page = await panel(t, 300, true);
  assert.equal(await page.evaluate(() => window.reads), 1);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => window.reads > 1);
});

test("a hidden pitch stops polling, retains selection and drains one accepted edit", async (t) => {
  const page = await panel(t);
  const object = page.getByRole("combobox", { name: "Объект на поле" });
  const preset = page.getByRole("combobox", { name: "Расстановка" });
  await object.selectOption("ball");
  await preset.selectOption("defense");
  await page.evaluate(() => {
    window.holdRead = true;
    window.handle.refresh();
  });
  await page.waitForFunction(() => !!window.releaseRead);
  await entity(page, "ball").press("ArrowUp");
  const reads = await page.evaluate(() => {
    window.handle.setPaused(true);
    window.holdRead = false;
    window.releaseRead(true);
    return window.reads;
  });
  await page.waitForFunction(() => window.testWorld.ball.y === 0.1);
  await page.evaluate(() => {
    window.handle.refresh();
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal(await page.evaluate(() => window.reads), reads);
  assert.deepEqual(await edits(page), [{ type: "moveBall", x: 0, y: 0.1 }]);
  await page.evaluate(() => window.handle.setPaused(false));
  await page.waitForFunction((reads) => window.reads > reads, reads);
  assert.equal(await object.inputValue(), "ball");
  assert.equal(await preset.inputValue(), "defense");
});

test("overlapping pitch markers pick the nearest centre, not the top stacking layer", async (t) => {
  const page = await panel(t, 338);
  await page.setViewportSize({ width: 1360, height: 840 });
  await page.evaluate(() => {
    window.testWorld.robots[0].x = -0.48;
    window.testWorld.robots[0].y = 0;
    window.handle.refresh();
  });
  const ball = entity(page, "ball");
  const robot = entity(page, "blue-1");
  const start = await center(ball);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 55, start.y + 20);
  assert.equal(await ball.getAttribute("aria-pressed"), "true");
  assert.equal(
    await page.locator(".sim-field-controls select").first().inputValue(),
    "ball",
  );
  await page.mouse.up();
  assert.equal((await edits(page))[0]?.type, "moveBall");

  // When centres coincide, select the desired object in the list and drag it.
  await page.evaluate(() => {
    window.testWorld.ball = { x: -0.48, y: 0 };
    window.handle.refresh();
  });
  const both = await center(robot);
  const object = page.getByRole("combobox", { name: "Объект на поле" });
  for (const id of ["blue-1", "ball"]) {
    await object.selectOption(id);
    await page.mouse.move(both.x, both.y);
    await page.mouse.down();
    await page.mouse.move(both.x + 20, both.y);
    assert.equal(await object.inputValue(), id);
    await page.keyboard.press("Escape");
    await page.mouse.up();
  }
  assert.equal((await edits(page)).length, 1);
});

test("async team controls keep keyboard focus without repeating a command; announce an upright reset", async (t) => {
  const page = await panel(t, 246);
  const root = page.locator(".sim-field");
  const add = root.getByRole("button", { name: "Добавить робота" });
  const remove = root.getByRole("button", { name: "Удалить робота" });
  await page.evaluate(() => {
    window.holdEdit = true;
  });
  await add.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !!window.releaseEdit);
  assert.ok(await add.evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Enter");
  assert.equal((await edits(page)).length, 1);
  await page.evaluate(() => {
    window.holdEdit = false;
    window.releaseEdit();
  });
  await entity(page, "blue-2").waitFor();
  assert.ok(await add.evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Space");
  await entity(page, "blue-3").waitFor();
  assert.ok(await add.isDisabled());
  assert.ok(await add.evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Enter");
  assert.equal((await edits(page)).length, 2);
  await remove.focus();
  await page.keyboard.press("Enter");
  await entity(page, "blue-3").waitFor({ state: "detached" });
  assert.ok(await remove.evaluate((el) => document.activeElement === el));
  await entity(page, "blue-2").click();
  const reset = root.getByRole("button", { name: "Поставить на ноги" });
  await reset.press("Enter");
  await root
    .getByRole("status")
    .filter({ hasText: "№2 снова на ногах" })
    .waitFor({ timeout: 1500 });
  assert.ok(await reset.evaluate((el) => document.activeElement === el));
});

test("in compact panels feedback is visible beside the pitch, survives polls and clears on a new action", async (t) => {
  const page = await panel(t);
  const root = page.locator(".sim-field");
  const alert = root.getByRole("alert");
  for (const [width, height] of [
    [246, 436],
    [412, 340],
    [338, 230],
  ]) {
    await root.evaluate(
      (el, [width, height]) => {
        Object.assign(el.parentElement.style, {
          width: width + "px",
          height: height + "px",
        });
        window.rejectEdit = "Position occupied by another robot";
      },
      [width, height],
    );
    const ball = entity(page, "ball");
    await ball.press("ArrowRight");
    await alert.waitFor({ timeout: 1500 });
    await page.evaluate(() => window.handle.refresh());
    assert.match(await alert.textContent(), /занят.*робот/i);
    const panelBox = await root.boundingBox();
    const warning = await alert.boundingBox();
    assert.ok(
      warning.y >= panelBox.y &&
        warning.y + warning.height <= panelBox.y + panelBox.height + 1,
    );
    assert.ok(await root.evaluate((el) => el.clientWidth >= el.scrollWidth));
    await root
      .getByRole("combobox", { name: "Объект на поле" })
      .selectOption("blue-1");
    assert.equal(await alert.textContent(), "");
  }
  await page.evaluate(() => {
    window.rejectEdit = "Unexpected engine state 41";
  });
  await entity(page, "blue-1").press("ArrowLeft");
  await alert.waitFor({ timeout: 1500 });
  assert.match(await alert.textContent(), /Unexpected engine state 41/);
});

test("add to either team, change mode, remove the selected telemetry source and reuse only its slot", async (t) => {
  const page = await panel(t, 246);
  const root = page.locator(".sim-field");
  const add = root.getByRole("button", { name: "Добавить робота" });
  const remove = root.getByRole("button", { name: "Удалить робота" });
  const team = root.getByRole("combobox", { name: "Команда нового робота" });
  const initial = root.getByRole("combobox", { name: "Режим нового робота" });
  const current = root.getByRole("combobox", {
    name: "Режим выбранного робота",
  });
  const objects = root.getByRole("combobox", { name: "Объект на поле" });
  await team.selectOption("red");
  await initial.selectOption("active");
  await add.click();
  assert.deepEqual((await edits(page)).at(-1), {
    type: "addRobot",
    team: "red",
    mode: "active",
  });
  assert.equal(await objects.inputValue(), "red-1");
  assert.equal(await current.inputValue(), "active");
  assert.match(
    await entity(page, "red-1").getAttribute("aria-label"),
    /Красный №1.*рабочий.*запуск/i,
  );
  await current.selectOption("static");
  assert.deepEqual((await edits(page)).at(-1), {
    type: "setRobotMode",
    id: "red-1",
    mode: "static",
  });
  assert.match(
    await entity(page, "red-1").getAttribute("aria-label"),
    /статичный.*отключ/i,
  );
  await objects.selectOption("blue-1");
  await current.selectOption("static");
  assert.equal(await current.inputValue(), "static");
  await remove.click();
  assert.deepEqual((await edits(page)).at(-1), {
    type: "removeRobot",
    id: "blue-1",
  });
  assert.equal(await objects.inputValue(), "red-1");
  assert.ok(await remove.isDisabled());
  await add.click();
  await add.click();
  assert.ok(await add.isDisabled());
  await team.selectOption("blue");
  assert.ok(await add.isEnabled());
  await add.click();
  await add.click();
  await add.click();
  assert.ok(await add.isDisabled());
  assert.equal(await root.locator("button[data-entity]").count(), 7);
  await objects.selectOption("red-2");
  await remove.click();
  assert.equal(await entity(page, "red-2").count(), 0);
  assert.equal(await entity(page, "red-3").count(), 1);
  assert.ok(await add.isDisabled());
  await team.selectOption("red");
  await add.click();
  assert.equal(await objects.inputValue(), "red-2");
  await objects.selectOption("ball");
  assert.ok(await remove.isDisabled());
  assert.ok(await current.isDisabled());
});

test("fallen and crashed are independent, even when both affect the same red robot", async (t) => {
  const page = await panel(t);
  const root = page.locator(".sim-field");
  const team = root.getByRole("combobox", { name: "Команда нового робота" });
  await team.selectOption("red");
  await root
    .getByRole("combobox", { name: "Режим нового робота" })
    .selectOption("active");
  await root.getByRole("button", { name: "Добавить робота" }).click();
  const marker = entity(page, "red-1");
  const color = () =>
    marker.evaluate((el) => getComputedStyle(el).backgroundColor);
  const normal = await color();
  await page.evaluate(() => {
    Object.assign(window.testWorld.robots[1], {
      fallen: true,
      codeStatus: "running",
    });
    window.handle.refresh();
  });
  const warning = await color();
  assert.notEqual(warning, normal);
  assert.match(await marker.getAttribute("aria-label"), /упал/i);
  await page.evaluate(() => {
    window.testWorld.robots[1].codeStatus = "crashed";
    window.handle.refresh();
  });
  assert.match(await marker.getAttribute("aria-label"), /сбой.*упал/i);
  assert.ok(await marker.locator(".sim-fall").isVisible());
  assert.ok(await marker.locator(".sim-crash").isVisible());
  const fault = await color();
  assert.notEqual(fault, normal);
  assert.notEqual(fault, warning);
  await root.getByRole("button", { name: "Поставить на ноги" }).click();
  assert.equal(await color(), fault);
  assert.equal(await marker.locator(".sim-fall").isVisible(), false);
  assert.equal(await marker.locator(".sim-crash").isVisible(), true);
  await root
    .getByRole("combobox", { name: "Режим выбранного робота" })
    .selectOption("static");
  await root
    .getByRole("combobox", { name: "Режим выбранного робота" })
    .selectOption("active");
  assert.equal(await marker.locator(".sim-crash").isVisible(), false);
  assert.deepEqual((await edits(page)).slice(-2), [
    { type: "setRobotMode", id: "red-1", mode: "static" },
    { type: "setRobotMode", id: "red-1", mode: "active" },
  ]);
  await page.evaluate(() => {
    window.rejectEdit = "Mode rejected";
  });
  await root
    .getByRole("combobox", { name: "Режим выбранного робота" })
    .selectOption("static");
  assert.equal(
    await root
      .getByRole("combobox", { name: "Режим выбранного робота" })
      .inputValue(),
    "active",
  );
  assert.match(await root.getByRole("alert").textContent(), /Mode rejected/);
});

test("timing settings are independent and overload explains reduced speed", async (t) => {
  const page = await panel(t, 235);
  await page.evaluate(() => {
    window.testWorld.timing = {
      cameraFps: 5,
      speedPercent: 100,
      actualFps: 4.7,
      actualFactor: 0.94,
      limited: true,
      camera: true,
    };
    window.handle.refresh();
  });
  const slow = page.locator(".sim-timing-warning");
  await slow.waitFor();
  assert.match(await slow.getAttribute("title"), /кадры не пропускаются/);
  assert.match(await page.locator("[data-sim-rate]").innerText(), /4,7 FPS/);
  await page
    .getByLabel("Скорость симуляции", { exact: true })
    .selectOption("50");
  await page.waitForFunction(() => window.testWorld.timing.speedPercent === 50);
  await page.getByLabel("Кадров на секунду симуляции").selectOption("15");
  await page.waitForFunction(() => window.testWorld.timing.cameraFps === 15);
  assert.deepEqual(await edits(page), [
    { type: "setTiming", cameraFps: 5, speedPercent: 50 },
    { type: "setTiming", cameraFps: 15, speedPercent: 50 },
  ]);
  await page.evaluate(() => {
    window.testWorld.timing.limited = false;
    window.handle.refresh();
  });
  await slow.waitFor({ state: "hidden" });
});
