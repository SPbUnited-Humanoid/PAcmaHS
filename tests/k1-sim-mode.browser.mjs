import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openSources } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function openDialog(t, scenario = "") {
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
    const jpeg = document
      .createElement("canvas")
      .toDataURL("image/jpeg")
      .split(",")[1];
    if (scenario === "sourceSwitch") {
      window.fieldPlayer = { id: "blue-1", epoch: 1 };
      window.readingPlayer = { id: "blue-1", epoch: 1 };
    }
    const telemetry = () => ({
      simulatorPlayer: window.readingPlayer,
      connection: {
        status: window.transitioning ? "connecting" : "connected",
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
      camera:
        (scenario === "sizes" || scenario === "sourceSwitch") &&
        !window.transitioning
          ? {
              status: "available",
              sample: {
                receivedAtMs: Date.now(),
                value: { jpegBase64: jpeg, fps: 25 },
              },
            }
          : missing,
      temperatures: missing,
      imu: missing,
      odometry: missing,
    });
    let prepared = false;
    let match;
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
        if (method === "sync_layout_menu") {
          window.layoutModel = args;
          return null;
        }
        if (!method.startsWith("k1_")) return null;
        window.calls.push([method, args]);
        if (method === "k1_connect" && args.request.source === "demo")
          return {
            connection: { status: "demo" },
            head: {},
            battery: { status: "demo", sample: { value: { percent: 73 } } },
          };
        if (method === "k1_sim_start") {
          if (scenario === "rejected" && !window.retry)
            throw new Error("Docker unavailable");
          prepared = args?.prepare === true;
          match = args.matchConfig;
          return { phase: "starting" };
        }
        if (method === "k1_sim_status") {
          if (scenario === "build" && !prepared)
            return {
              phase: "error",
              message: "Image missing",
              needsBuild: true,
            };
          if (scenario === "build" && prepared && window.buildProgress)
            return { phase: "starting", buildProgress: window.buildProgress };
          if (scenario === "pending")
            return new Promise(
              (resolve) =>
                (window.finishStatus = () => resolve({ phase: "running" })),
            );
          return {
            phase: window.phase,
            sessionId:
              scenario === "3d" && window.phase === "running"
                ? "owned-3d"
                : null,
            message: window.phase === "error" ? "Docker stopped" : null,
          };
        }
        if (method === "k1_connect" && scenario === "lateReader")
          return new Promise(
            (resolve) => (window.finishReader = () => resolve(telemetry())),
          );
        if (method === "k1_connect" || method === "k1_get_snapshot")
          return telemetry();
        if (method === "k1_open_simulator_3d" && scenario === "3d") {
          if (!window.allowScene) throw new Error("Не удалось открыть окно.");
          return null;
        }
        if (method === "k1_sim_request") {
          const size =
            match.format === "teams" ? 6 : match.format === "duel" ? 2 : 1;
          const robots = Array.from({ length: size }, (_, i) => {
            const blue = i < size / 2;
            const team = blue ? "blue" : "red";
            const n = (i % Math.ceil(size / 2)) + 1;
            const working =
              i === 0 ||
              match.working === "all" ||
              (blue && match.working === "team");
            return {
              id: team + "-" + n,
              team,
              active: i === 0,
              mode: working ? "active" : "static",
              codeStatus: working ? "running" : "inactive",
              generation: 1,
              fallen: false,
              x: blue ? -1 : 2,
              y: (blue ? 0 : 1) + (n - 1),
              yaw: 0,
            };
          });
          const world = {
            field: { length: 14, width: 9 },
            robots,
            ball: { x: 1, y: 0 },
            robotCount: { min: 1, max: 6 },
            presets: [{ id: "kickoff", label: "Старт" }],
            telemetrySource: window.fieldPlayer,
            ...(scenario === "3d" ? { matchEpoch: 5, paused: true } : {}),
          };
          if (scenario === "state") {
            world.presets.push({ id: "defense", label: "Защита" });
            if (args.request.type === window.hold)
              return new Promise((resolve) => {
                delete window.hold;
                window.release = () => {
                  delete window.release;
                  resolve(world);
                };
              });
          }
          if (scenario === "sizes" && args.request.type === "applyPreset")
            throw new Error("Симулятор не ответил вовремя.");
          return world;
        }
        if (method === "k1_disconnect") {
          if (scenario === "lateDisconnect")
            return new Promise(
              (resolve) =>
                (window.finishDisconnect = () =>
                  resolve({ connection: { status: "disconnected" } })),
            );
          return { connection: { status: "disconnected" } };
        }
        if (method === "k1_sim_stop")
          return window.failedStop
            ? { phase: "error", message: "Cleanup failed" }
            : { phase: "stopped" };
        throw new Error("Unexpected command: " + method);
      },
    };
  }, scenario);
  await page.goto(fixture.url);
  if (scenario === "demo") return page;
  await showSimulator(page);
  return page;
}
async function open(t, scenario = "") {
  const page = await openDialog(t, scenario);
  if (scenario === "state") await choice(page, "Формат", "1 на 1").click();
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
  await page.locator("#source-toggle").waitFor();
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  assert.equal(await page.locator("html[data-simulator]").count(), 0);
};
const launches = (page) =>
  page.evaluate(() =>
    window.calls.filter(([m]) => m === "k1_sim_start").map(([, args]) => args),
  );
const choice = (page, group, name) =>
  page
    .getByRole("group", { name: group, exact: true })
    .getByRole("button", { name, exact: true });

test("simulator docks its field and restores the exact former layout", async (t) => {
  const page = await openDialog(t);
  const dock = page.locator("#dock");
  const layout = () =>
    dock
      .locator("[data-panel]")
      .evaluateAll((cards) => cards.map((card) => card.dataset.panel));
  const native = (payload) =>
    page.evaluate((payload) => window.onLayout({ payload }), payload);
  await page.locator("#simulator-cancel").click();
  await native("add:motors");
  await dock.locator('[data-panel="motors"]').waitFor();
  const original = await layout();
  const stored = await page.evaluate(() => JSON.stringify(localStorage));
  await showSimulator(page);
  await page.locator("#simulator-start").click();
  await run(page);
  assert.deepEqual(await layout(), [
    ...original.filter(
      (id) => !["battery", "temperatures", "motors"].includes(id),
    ),
    "simulator",
  ]);
  const field = dock.locator('[data-panel="simulator"]');
  assert.ok(
    (await field.boundingBox()).x >
      (await dock.locator('[data-panel="camera"]').boundingBox()).x,
  );
  await page.waitForFunction(
    () =>
      window.layoutModel.panels.find((p) => p.id === "battery")?.unavailable,
  );
  for (const id of ["battery", "temperatures", "motors"]) {
    const option = page.locator('#add option[value="' + id + '"]');
    assert.equal(await option.isDisabled(), true);
    assert.match(await option.textContent(), /^× /);
    await native("add:" + id);
  }
  const width = (await field.boundingBox()).width;
  await dock.locator(":scope > .split > .gutter").press("ArrowLeft");
  assert.ok((await field.boundingBox()).width > width);
  const header = await field.locator(".panel-header").boundingBox();
  const joints = dock.locator('[data-panel="joints"]');
  const target = await joints.boundingBox();
  await page.mouse.move(header.x + header.width / 2, header.y + 12);
  await page.mouse.down();
  await page.mouse.move(
    target.x + target.width / 2,
    target.y + target.height - 18,
    { steps: 12 },
  );
  await dock.locator('[data-dock-slot="simulator"]').waitFor();
  await page.mouse.up();
  await page.waitForFunction(() =>
    document
      .querySelector('[data-panel="simulator"]')
      ?.parentElement.querySelector(':scope > [data-panel="joints"]'),
  );
  await field.getByRole("button", { name: /Закрыть панель/ }).click();
  await field.waitFor({ state: "detached" });
  await native("add:simulator");
  await field.waitFor();
  await native("select:p:3");
  assert.deepEqual(await layout(), ["joints", "simulator"]);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage)), stored);
  await page.locator("#simulator-stop").click();
  await stopped(page);
  assert.deepEqual(await layout(), original);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage)), stored);
});

test("only the chosen match is started, with all six valid controller combinations", async (t) => {
  const page = await openDialog(t);
  const dialog = page.locator("#simulator-dialog");
  const format = (name) => choice(page, "Формат", name);
  const workers = (name) => choice(page, "Роботы с контроллером", name);
  const expected = [];
  for (const [label, mode, options, size] of [
    ["Один", "solo", [["Синий №1", "one", 1]], [480, 520]],
    [
      "1 на 1",
      "duel",
      [
        ["Синий №1", "one", 1],
        ["Оба", "all", 2],
      ],
      [800, 600],
    ],
    [
      "3 на 3",
      "teams",
      [
        ["Синий №1", "one", 1],
        ["Все синие", "team", 3],
        ["Все шесть", "all", 6],
      ],
      [1360, 820],
    ],
  ]) {
    const [width, height] = size;
    await page.setViewportSize({ width, height });
    for (const [name, working, count] of options) {
      if (expected.length) await showSimulator(page);
      await format(label).click();
      assert.equal(await format(label).getAttribute("aria-pressed"), "true");
      assert.deepEqual(
        await dialog
          .getByRole("group", { name: "Роботы с контроллером" })
          .getByRole("button")
          .allTextContents(),
        options.map(([name]) => name),
      );
      assert.ok(await workers(name).isEnabled());
      await workers(name).click();
      assert.equal(await workers(name).getAttribute("aria-pressed"), "true");
      assert.equal(
        await dialog.locator("output").textContent(),
        count + " из " + options.at(-1)[2],
      );
      assert.equal(
        await dialog.locator("#sim-lineup [data-active]").count(),
        count,
      );
      assert.deepEqual(await launches(page), expected);
      assert.equal(
        await dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.scrollHeight <= el.clientHeight,
        ),
        true,
      );
      await page.locator("#simulator-start").click();
      await run(page);
      expected.push({ matchConfig: { format: mode, working } });
      assert.deepEqual(await launches(page), expected);
      await page.locator("#simulator-panel .sim-field-pitch").waitFor();
      assert.equal(
        await page
          .locator('#simulator-panel [data-entity]:not([data-entity="ball"])')
          .count(),
        options.at(-1)[2],
      );
      await page.locator("#simulator-stop").click();
      await stopped(page);
    }
  }
  assert.ok(!(await commands(page)).includes("k1_connect_pinned"));
  assert.equal(
    await page.evaluate(() =>
      window.calls.some(
        ([m, a]) => m === "k1_sim_request" && a.request.type !== "snapshot",
      ),
    ),
    false,
  );
});

test("changing format clears an incompatible choice, and Escape starts nothing", async (t) => {
  const page = await openDialog(t);
  await choice(page, "Формат", "3 на 3").click();
  await choice(page, "Роботы с контроллером", "Все синие").press("Space");
  await choice(page, "Формат", "1 на 1").press("Enter");
  assert.equal(
    await choice(page, "Роботы с контроллером", "Синий №1").getAttribute(
      "aria-pressed",
    ),
    "true",
  );
  await page.keyboard.press("Escape");
  await page.locator("#simulator-dialog").waitFor({ state: "hidden" });
  assert.deepEqual(await commands(page), []);
});

test("managed K1 starts only on request, uses a temporary palette and stops both services", async (t) => {
  const page = await open(t);
  const surfaces = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--bg"),
    );
  const bg = await surfaces();
  await page.locator("#simulator-stop").waitFor();
  assert.equal(await page.locator("#k1-stop").isVisible(), false);
  assert.deepEqual(
    (await commands(page)).filter((cmd) => cmd !== "k1_sim_status"),
    ["k1_sim_start"],
  );
  await run(page);
  await page.locator("#simulator-panel .sim-field-pitch").waitFor();
  assert.equal(await page.locator("#k1-stop").isVisible(), false);
  await page.getByRole("button", { name: "Поставить на ноги" }).click();
  await page.waitForFunction(() =>
    window.calls.some(
      ([m, a]) =>
        m === "k1_sim_request" &&
        a.request.type === "resetRobot" &&
        a.request.id === "blue-1",
    ),
  );
  await page.locator('[data-page="behavior-map"]').click();
  assert.equal(await page.locator(".sim-field").isVisible(), false);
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
  assert.equal(await page.locator("#simulator-panel").isVisible(), true);
  await page.locator("#simulator-stop").click();
  await stopped(page);
  assert.equal(await surfaces(), bg);
  assert.equal(await page.locator("html").getAttribute("data-accent"), "amber");
  assert.deepEqual((await commands(page)).slice(-2).sort(), [
    "k1_disconnect",
    "k1_sim_stop",
  ]);
  assert.ok(!(await commands(page)).includes("k1_connect_pinned"));
});
test("image preparation is opt-in and explicitly cancellable", async (t) => {
  const page = await openDialog(t, "build");
  await page.setViewportSize({ width: 480, height: 520 });
  await choice(page, "Формат", "3 на 3").click();
  await choice(page, "Роботы с контроллером", "Все синие").click();
  await page.locator("#simulator-start").click();
  await page.locator("#simulator-prepare").waitFor();
  assert.match(
    await page.locator("#simulator-dialog").innerText(),
    /интернет/i,
  );
  assert.match(
    await page.locator("#simulator-build").innerText(),
    /ориентировочно.*МБ/,
  );
  assert.equal(
    await choice(page, "Роботы с контроллером", "Все синие").getAttribute(
      "aria-pressed",
    ),
    "true",
  );
  assert.equal(
    await page
      .locator("#simulator-dialog")
      .evaluate((el) => el.scrollHeight <= el.clientHeight),
    true,
  );
  assert.equal(
    await page.locator("#simulator-dialog input[type=checkbox]").count(),
    0,
  );
  assert.ok(await page.locator("#simulator-prepare").isEnabled());
  assert.ok(!(await launches(page)).some((args) => args.prepare));
  await page.locator("#simulator-prepare").click();
  await page.waitForFunction(() =>
    window.calls.some(([m, a]) => m === "k1_sim_start" && a?.prepare === true),
  );
  const matchConfig = { format: "teams", working: "team" };
  assert.deepEqual(await launches(page), [
    { matchConfig },
    { prepare: true, matchConfig },
  ]);
  const dialog = page.locator("#simulator-download-dialog");
  const bar = dialog.locator("#simulator-download-progress");
  const total = dialog.locator("#simulator-download-overall");
  const percent = dialog.locator("#simulator-download-percent");
  const overallDetail = dialog.locator("#simulator-download-overall-detail");
  await dialog.waitFor();
  assert.equal(await bar.getAttribute("value"), null);
  assert.equal(await percent.textContent({ timeout: 1_000 }), "0%");
  assert.equal(await total.getAttribute("value"), "0");
  assert.match(await overallDetail.textContent(), /0 МБ из ≈ 210 МБ/);
  const position = await dialog.boundingBox();
  await page.evaluate(() => {
    window.buildProgress = {
      stage: "engine",
      downloadedBytes: 12_500_000,
      totalBytes: 25_000_000,
      overallDownloadedBytes: 112_500_000,
      overallTotalBytes: 175_000_000,
    };
  });
  await page.waitForFunction(
    () => document.querySelector("#simulator-download-progress").value === 50,
  );
  assert.match(await dialog.innerText(), /12,5 МБ из 25 МБ/);
  assert.match(await overallDetail.textContent(), /112,5 МБ из ≈ 175 МБ/);
  const mid = await total.evaluate((el) => el.value);
  assert.ok(mid > 0 && mid < 90);
  assert.equal(await percent.textContent(), `${mid}%`);
  assert.ok((await percent.boundingBox()).x > (await total.boundingBox()).x);
  await page.evaluate(() => {
    window.buildProgress.downloadedBytes = 2_500_000;
  });
  await page.waitForFunction(
    () => document.querySelector("#simulator-download-progress").value === 10,
  );
  assert.equal(await total.evaluate((el) => el.value), mid);
  assert.equal((await dialog.boundingBox()).height, position.height);
  await page.evaluate(() => {
    window.buildProgress = {
      stage: "compiling",
      overallDownloadedBytes: 176_000_000,
      overallTotalBytes: 176_000_000,
    };
  });
  await page.waitForFunction(() =>
    document
      .querySelector("#simulator-download-stage")
      .textContent.includes("Собираем"),
  );
  assert.equal(await bar.getAttribute("value"), null);
  assert.ok((await total.evaluate((el) => el.value)) > mid);
  assert.match(await overallDetail.textContent(), /176 МБ из 176 МБ/);
  await page.evaluate(() => {
    window.buildProgress = { stage: "launching" };
  });
  await page.waitForFunction(
    () =>
      document
        .querySelector("#simulator-download-progress")
        .getAttribute("value") === null &&
      document.querySelector("#simulator-download-percent").textContent ===
        "99%",
  );
  await page.locator("#simulator-download-cancel").click();
  await dialog.waitFor({ state: "hidden" });
  await stopped(page);
  assert.ok(!(await commands(page)).includes("k1_connect"));
});
test("total preparation reaches 100% only when simulator is ready", async (t) => {
  const page = await openDialog(t, "build");
  await page.locator("#simulator-start").click();
  assert.equal(
    await page.locator("#simulator-dialog input[type=checkbox]").count(),
    0,
  );
  assert.ok(await page.locator("#simulator-prepare").isEnabled());
  assert.ok(!(await launches(page)).some((args) => args.prepare));
  await page.locator("#simulator-prepare").click();
  const progress = page.locator("#simulator-download-percent");
  const detail = page.locator("#simulator-download-overall-detail");
  const count = 132_800_000;
  await page.evaluate((overallDownloadedBytes) => {
    window.buildProgress = {
      stage: "saving",
      overallDownloadedBytes,
      overallTotalBytes: overallDownloadedBytes,
    };
  }, count);
  await page.waitForFunction(() =>
    document
      .querySelector("#simulator-download-overall-detail")
      .textContent.includes("132,8"),
  );
  assert.equal(await progress.textContent(), "95%");
  await page.evaluate((overallDownloadedBytes) => {
    window.buildProgress = {
      stage: "launching",
      overallDownloadedBytes,
      overallTotalBytes: overallDownloadedBytes,
    };
  }, count);

  await page.waitForFunction(
    () =>
      document.querySelector("#simulator-download-percent").textContent ===
      "99%",
  );
  await page.evaluate(() => {
    window.buildProgress = undefined;
    window.phase = "running";
  });
  await page.waitForFunction(
    () =>
      document.querySelector("#simulator-download-percent").textContent ===
      "100%",
  );
  assert.equal(await progress.textContent(), "100%");
  assert.equal(await detail.textContent(), "Скачано: 132,8 МБ из 132,8 МБ");
  await page.locator("#simulator-download-dialog").waitFor({ state: "hidden" });
  await page.locator("#simulator-stop").click();
  await stopped(page);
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
      assert.ok((await commands(page)).includes("k1_sim_stop"));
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
  assert.equal(await page.locator("#k1-stop").isVisible(), false);
  await page.evaluate(() => (window.failedStop = false));
  await page.locator("#simulator-stop").click();
  await stopped(page);
});

test("an external read-only source uses the palette but owns no process or field", async (t) => {
  const page = await open(t, "external");
  await page.locator("html[data-simulator]").waitFor();
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  await showSimulator(page);
  await page.locator("#simulator-busy").waitFor();
  assert.equal(await page.locator("#simulator-match").isVisible(), false);
  assert.equal(await page.locator("#simulator-start").isVisible(), false);
  await page.locator("#simulator-cancel").click();
  assert.equal(await page.locator("#simulator-stop").isVisible(), false);
  await page.locator("#k1-stop").click();
  await stopped(page);
  assert.ok(!(await commands(page)).some((m) => m.startsWith("k1_sim_")));
});
test("launch rejection rolls back without attaching to an existing endpoint", async (t) => {
  const page = await openDialog(t, "rejected");
  await choice(page, "Формат", "1 на 1").click();
  await choice(page, "Роботы с контроллером", "Оба").click();
  await page.locator("#simulator-start").click();
  await page
    .locator("#state")
    .filter({ hasText: "Docker unavailable" })
    .waitFor();
  await stopped(page);
  assert.deepEqual(await commands(page), ["k1_sim_start", "k1_sim_stop"]);
  await page.evaluate(() => (window.retry = true));
  await showSimulator(page);
  assert.equal(
    await choice(page, "Роботы с контроллером", "Оба").getAttribute(
      "aria-pressed",
    ),
    "true",
  );
  await page.locator("#simulator-start").click();
  await run(page);
  const matchConfig = { format: "duel", working: "all" };
  assert.deepEqual(await launches(page), [{ matchConfig }, { matchConfig }]);
  await page.locator("#simulator-stop").click();
  await stopped(page);
});
test("a late reader is disconnected without repopulating a stopped field", async (t) => {
  const page = await open(t, "lateReader");
  await page.evaluate(() => (window.phase = "running"));
  await page.waitForFunction(() => !!window.finishReader);
  await page.locator("#simulator-stop").click();
  await page.waitForFunction(() =>
    window.calls.some(([m]) => m === "k1_sim_stop"),
  );
  assert.ok(!(await commands(page)).includes("k1_disconnect"));
  await page.evaluate(() => window.finishReader());
  await stopped(page);
  assert.deepEqual((await commands(page)).slice(-2), [
    "k1_sim_stop",
    "k1_disconnect",
  ]);
  assert.ok(!(await commands(page)).includes("k1_sim_request"));
});
test("a hung disconnect does not delay stopping Docker or start a duplicate detach", async (t) => {
  const page = await open(t, "lateDisconnect");
  await run(page);
  await page.locator("#simulator-stop").click();
  await page.waitForFunction(() =>
    window.calls.some(([m]) => m === "k1_sim_stop"),
  );
  await page
    .locator("#state")
    .filter({ hasText: "Отключение телеметрии не подтверждено." })
    .waitFor();
  await page.locator("#simulator-stop").click();
  await page.evaluate(() => window.finishDisconnect());
  await stopped(page);
  assert.equal(
    (await commands(page)).filter((m) => m === "k1_disconnect").length,
    1,
  );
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

test("the docked field and its controls remain reachable from compact to desktop", async (t) => {
  const page = await open(t, "sizes");
  await run(page);
  const field = page.locator("#simulator-panel");
  const camera = page.locator(".live-camera");
  const joints = page.getByText("sim_joint", { exact: true });
  const apply = field.getByRole("button", { name: "Применить расстановку" });
  const canvas = page.locator("#canvas");
  for (const [width, height] of [
    [800, 600],
    [480, 520],
    [500, 535],
    [1360, 820],
  ]) {
    await page.setViewportSize({ width, height });
    await joints.scrollIntoViewIfNeeded();
    assert.ok(await joints.isVisible());
    await camera.scrollIntoViewIfNeeded();
    assert.ok(await camera.isVisible());
    await apply.click();
    await field
      .getByRole("alert")
      .filter({ hasText: "Симулятор не ответил вовремя." })
      .waitFor();
    assert.ok(
      await page.getByRole("button", { name: "Выключить стенд" }).isVisible(),
    );
    const [box, viewport] = await Promise.all([
      field.boundingBox(),
      canvas.boundingBox(),
    ]);
    assert.ok(
      box.width >= 268 &&
        box.x >= viewport.x - 1 &&
        box.x + box.width <= viewport.x + viewport.width + 1,
      JSON.stringify({ box, viewport }),
    );
  }
});

test("switching the field source hides the former camera and readings until the new player arrives", async (t) => {
  const page = await open(t, "sourceSwitch");
  await run(page);
  const old = page.getByRole("img", { name: "Камера: Синий №1" });
  await old.waitFor();
  await page.evaluate(() => (window.fieldPlayer = { id: "red-1", epoch: 2 }));
  await old.waitFor({ state: "detached" });
  await page
    .getByText("sim_joint", { exact: true })
    .waitFor({ state: "hidden" });
  await page.evaluate(() => {
    window.readingPlayer = { id: "red-1", epoch: 2 };
    window.transitioning = true;
  });
  await page
    .locator("#state")
    .filter({ hasText: "Ожидаем данные симулятора" })
    .waitFor();
  assert.equal(await page.locator("#simulator-panel").isVisible(), true);
  assert.equal(await page.locator(".live-camera").count(), 0);
  await page.evaluate(() => (window.transitioning = false));
  await page.getByRole("img", { name: "Камера: Красный №1" }).waitFor();
  await page.getByText("sim_joint", { exact: true }).waitFor();
  await page.locator("#simulator-stop").click();
  await stopped(page);
});

test("the field pauses, retaining selections and accepted edits during tab changes", async (t) => {
  const page = await open(t, "state");
  await run(page);
  const object = page.getByRole("combobox", { name: "Объект на поле" });
  const preset = page.getByRole("combobox", { name: "Расстановка" });
  const closeField = page.locator('[data-panel="simulator"] .close');
  const reopenField = () =>
    page.evaluate(() => window.onLayout({ payload: "add:simulator" }));
  const map = page.locator('[data-page="behavior-map"]');
  const workspace = page.locator('[data-page="dashboard"]');
  const marker = page.locator('[data-entity="red-1"]');
  await object.selectOption("red-1");
  await preset.selectOption("defense");
  const checkChoice = async () => {
    assert.equal(await object.inputValue(), "red-1");
    assert.equal(await preset.inputValue(), "defense");
  };
  const hold = async (type) =>
    page.evaluate((type) => (window.hold = type), type);
  const held = async () => page.waitForFunction(() => !!window.release);
  const release = async () => page.evaluate(() => window.release());
  const edits = async () =>
    page.evaluate(() =>
      window.calls
        .filter(
          ([m, a]) => m === "k1_sim_request" && a.request.type !== "snapshot",
        )
        .map(([, a]) => a.request),
    );
  const checkPaused = async () => {
    const initial = await commands(page);
    const polls = initial.filter((m) => m === "k1_get_snapshot").length;
    await page.waitForFunction(
      (prev) =>
        window.calls.filter(([m]) => m === "k1_get_snapshot").length >=
        prev + 2,
      polls,
    );
    assert.ok(
      !(await commands(page)).slice(initial.length).includes("k1_sim_request"),
    );
  };

  await hold("snapshot");
  await held();
  await page.getByRole("button", { name: "Поставить на ноги" }).click();
  await closeField.click();
  await release();
  await page.waitForFunction(
    () =>
      window.calls.some(
        ([m, a]) => m === "k1_sim_request" && a.request.type === "resetRobot",
      ),
    undefined,
    { timeout: 2500 },
  );
  await checkPaused();
  await reopenField();
  await checkChoice();

  await hold("moveRobot");
  await marker.press("ArrowRight");
  await held();
  await map.click();
  await release();
  await checkPaused();
  await workspace.click();
  await checkChoice();
  assert.deepEqual(await edits(), [
    { type: "resetRobot", id: "red-1" },
    { type: "moveRobot", id: "red-1", x: 2.1, y: 1 },
  ]);
  await page.locator("#simulator-stop").click();
  await stopped(page);
  assert.equal(await page.locator(".sim-field").count(), 0);
  await showSimulator(page);
  await page.locator("#simulator-start").click();
  await marker.waitFor();
  assert.equal(await object.inputValue(), "blue-1");
  assert.equal(await preset.inputValue(), "kickoff");
});

test("source picker exits demo into setup without launching or rearranging panels", async (t) => {
  const page = await openDialog(t, "demo");
  page.setDefaultTimeout(2500);
  const source = page.getByRole("button", { name: "Источник", exact: true });
  const order = () =>
    page
      .locator("#dock [data-panel]")
      .evaluateAll((nodes) => nodes.map((x) => x.dataset.panel));
  const initial = await order();
  await source.click();
  await page.getByRole("button", { name: "Открыть демо" }).click();
  await page.locator("#state").filter({ hasText: "73%" }).waitFor();
  const plot = page.locator('[data-chart="battery"]');
  await plot.focus();
  await page.keyboard.press("End");
  assert.match(await plot.innerText(), /73 %/);
  await page.setViewportSize({ width: 480, height: 520 });
  assert.equal(
    await page
      .getByRole("button", { name: "Выйти из демо", exact: true })
      .isVisible(),
    true,
  );
  await source.click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#connection").isVisible(), false);
  await source.click();
  await showSimulator(page);
  await page
    .getByRole("button", { name: "Выйти из демо и настроить симулятор" })
    .click();
  await choice(page, "Формат", "3 на 3").click();
  await page.keyboard.press("Escape");
  await page.locator("#simulator-dialog").waitFor({ state: "hidden" });
  assert.deepEqual(await commands(page), ["k1_connect", "k1_disconnect"]);
  assert.deepEqual(await order(), initial);
  assert.equal(await page.locator("#dashboard").isVisible(), true);
});

async function showSimulator(page) {
  await openSources(page);
  await page.locator("#k1-simulator").click();
}

test("the simulator temporarily removes SPbUnited chrome gradients", async (t) => {
  const page = await openDialog(t, "demo");
  const chrome = page.locator(".console-bar");
  const gradient = () =>
    chrome.evaluate((el) => getComputedStyle(el).backgroundImage);
  await page.locator("#appearance-open").click();
  await page.locator("#appearance-theme").selectOption("spbunited");
  await page.locator("#appearance-close").click();
  const original = await gradient();
  assert.match(original, /linear-gradient/);
  await showSimulator(page);
  await page.locator("#simulator-start").click();
  await run(page);
  assert.equal(await gradient(), "none");
  await page.locator("#simulator-stop").click();
  await stopped(page);
  assert.equal(await gradient(), original);
});

test("the 3D button uses only the owned running session and never starts another one", async (t) => {
  const page = await open(t, "3d");
  const button = page.getByRole("button", { name: "Открыть 3D-сцену" });
  assert.equal(await button.count(), 0);
  await run(page);
  await button.click();
  const field = page.getByRole("region", { name: "Поле симулятора" });
  await field.getByText("Не удалось открыть окно.").waitFor();
  await page.evaluate(() => (window.allowScene = true));
  await button.click();
  const opened = await page.evaluate(() =>
    window.calls
      .filter(([method]) => method === "k1_open_simulator_3d")
      .map(([, args]) => args),
  );
  assert.deepEqual(opened, [
    { sessionId: "owned-3d" },
    { sessionId: "owned-3d" },
  ]);
  await field.getByText("Пауза", { exact: true }).waitFor();
  const upright = field.getByRole("button", { name: "Поставить на ноги" });
  await upright.click();
  await page.waitForFunction(() =>
    window.calls.some(
      ([method, args]) =>
        method === "k1_sim_request" && args.request.type === "resetRobot",
    ),
  );
  const guarded = await page.evaluate(
    () =>
      window.calls.find(
        ([method, args]) =>
          method === "k1_sim_request" && args.request.type === "resetRobot",
      )?.[1],
  );
  assert.deepEqual(guarded, {
    sessionId: "owned-3d",
    request: {
      type: "resetRobot",
      id: "blue-1",
      matchEpoch: 5,
      expectedGeneration: 1,
    },
  });
  assert.equal((await launches(page)).length, 1);
  await page.locator("#simulator-stop").click();
  await button.waitFor({ state: "hidden" });
});

test("K1 snapshot mode has accessible help and requests a single robot", async (t) => {
  const page = await openDialog(t);
  const help = page.getByRole("button", { name: "Чем отличаются модели" });
  await help.hover();
  await page.getByRole("tooltip").waitFor();
  assert.match(await page.getByRole("tooltip").textContent(), /MuJoCo/);
  await choice(page, "Формат", "3 на 3").click();
  await choice(page, "Модель", "Реальная · код K1").click();
  assert.equal(await page.locator("#sim-formats").isVisible(), false);
  await page.locator("#sim-model-note").waitFor();
  await choice(page, "Модель", "Облегчённая").click();
  assert.equal(
    await choice(page, "Формат", "3 на 3").getAttribute("aria-pressed"),
    "true",
  );
  await choice(page, "Модель", "Реальная · код K1").click();
  await page.locator("#simulator-start").click();
  await page.waitForFunction(() =>
    window.calls.some(([m]) => m === "k1_sim_start"),
  );
  assert.deepEqual(await launches(page), [
    {
      matchConfig: { format: "solo", working: "one" },
      controllerModel: "snapshot",
    },
  ]);
  await page.evaluate(() => (window.phase = "running"));
  await page.locator("html[data-simulator]").waitFor();
  assert.equal(await page.locator("#simulator-panel").isVisible(), false);
  await page.locator("#simulator-stop").click();
  await stopped(page);
});
