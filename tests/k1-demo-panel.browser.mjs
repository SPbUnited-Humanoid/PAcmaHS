import assert from "node:assert/strict";
import { test } from "node:test";
import { openSources, workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const initial = "a".repeat(40);
const newer = "b".repeat(40);
const testUrl = "https://github.com/SPbUnited-Humanoid/robocup_demo";

async function openPanel(t, width = 1280, native = true) {
  const page = await fixture.browser.newPage({
    viewport: { width, height: 800 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(9_000);
  if (native)
    await page.addInitScript(
      ({ initial, newer }) => {
        window.isTauri = true;
        window.demoCalls = [];
        window.newTag = false;
        window.demoPlayer = "blue-1";
        window.selectionEpoch = 1;
        const sessionId = "22222222-2222-4222-8222-222222222222";
        const missing = { status: "unavailable", reason: "no_sample" };
        const disconnected = {
          connection: { status: "disconnected" },
          head: {},
        };
        const snapshot = () => ({
          connection: { source: "simulator", status: "connected" },
          simulatorPlayer: {
            id: window.demoPlayer,
            epoch: window.selectionEpoch,
          },
          head: { feedback: missing },
          battery: missing,
          camera: missing,
          joints: {
            status: "available",
            sample: { receivedAtMs: Date.now(), value: [] },
          },
          temperatures: missing,
          imu: missing,
          odometry: missing,
        });
        const callback = [];
        const processes = {};
        let sim = false;
        let robot = false;
        const robotSnapshot = () => ({
          ...snapshot(),
          simulatorPlayer: undefined,
          connection: { source: "stock_sdk", status: "connected" },
          profile: { id: "robot-k1", label: "Проверочный K1" },
        });
        window.__TAURI_INTERNALS__ = {
          transformCallback: (handler) => callback.push(handler) - 1,
          invoke: async (method, args) => {
            if (method === "plugin:event|listen") {
              if (args.event === "workspace-layout-action")
                window.onLayout = callback[args.handler];
              return 1;
            }
            if (method === "sync_layout_menu") {
              window.layoutMenu = args;
              return;
            }
            if (method === "k1_sim_start") {
              sim = true;
              return { phase: "running", sessionId };
            }
            if (method === "k1_sim_status")
              return sim
                ? { phase: "running", sessionId }
                : { phase: "stopped" };
            if (method === "k1_sim_stop") {
              sim = false;
              return { phase: "stopped" };
            }
            if (method === "k1_connect_pinned") {
              robot = args.robotId === "robot-k1";
              return robot ? robotSnapshot() : disconnected;
            }
            if (method === "k1_connect") return sim ? snapshot() : disconnected;
            if (method === "k1_get_snapshot")
              return robot ? robotSnapshot() : sim ? snapshot() : disconnected;
            if (method === "k1_disconnect") {
              robot = false;
              return disconnected;
            }
            if (method === "k1_sim_request")
              return {
                field: { length: 14, width: 9 },
                robots: ["blue-1", "red-1"].map((id) => ({
                  id,
                  team: id.split("-")[0],
                  x: 0,
                  y: 0,
                  yaw: 0,
                  active: id === window.demoPlayer,
                  mode: "active",
                  codeStatus: "running",
                  fallen: false,
                  generation: id === "blue-1" ? 1 : 2,
                })),
                matchEpoch: 5,
                telemetrySource: snapshot().simulatorPlayer,
                ball: { x: 1, y: 0 },
                robotCount: { min: 1, max: 6 },
                presets: [],
              };
            if (method === "k1_list_profiles")
              return {
                readerAvailable: true,
                profiles: [{ id: "robot-k1", label: "Проверочный K1" }],
              };
            if (!method.startsWith("demo_")) return null;
            window.demoCalls.push([method, args]);
            if (method === "demo_run_status")
              return (
                processes[args.target.playerId] ?? {
                  phase: "stopped",
                  canStart: true,
                }
              );
            if (method === "demo_run_start") {
              const process = {
                phase: "running",
                sha: args.sha,
                runId: "33333333-3333-4333-8333-333333333333",
              };
              processes[args.target.playerId] = process;
              return process;
            }
            if (method === "demo_run_stop") {
              if (!processes[args.target.playerId])
                throw new Error("Нет процесса");
              delete processes[args.target.playerId];
              return { phase: "stopped", canStart: true };
            }
            if (method === "demo_repo_catalog")
              return {
                url: args.url,
                defaultRef: "refs/heads/main",
                refs: [
                  {
                    name: "refs/heads/main",
                    label: "main",
                    kind: "branch",
                    sha: initial,
                  },
                  {
                    name: "refs/tags/v1",
                    label: "v1",
                    kind: "tag",
                    sha: window.newTag ? newer : initial,
                  },
                ],
              };
            if (method === "demo_repo_history") {
              const sha =
                args.refName === "refs/tags/v1" && window.newTag
                  ? newer
                  : initial;
              return Array.from({ length: 12 }, (_, i) => ({
                sha: i ? i.toString(16).padStart(40, "0") : sha,
                date: "2026-12-17T13:15:00Z",
                title: i ? "Коммит " + i : "<mark>Не HTML</mark>",
              }));
            }
            if (method === "demo_repo_prepare")
              return { ...args, path: "/app-owned/versions/" + args.sha };
            return null;
          },
        };
      },
      { initial, newer },
    );
  await page.goto(fixture.url);
  if (native) {
    await page.waitForFunction(() =>
      window.layoutMenu?.panels.some((panel) => panel.id === "robocup"),
    );
    await page.evaluate(() => window.onLayout({ payload: "add:robocup" }));
  } else {
    await page.locator("#add").selectOption("robocup");
  }
  const panel = page.getByRole("article", { name: "RoboCup Demo" });
  await panel.waitFor();
  return { page, panel };
}

test("RoboCup panel lists and pins exact commits without treating Git text as markup", async (t) => {
  const { page, panel } = await openPanel(t);
  const input = panel.getByLabel("Репозиторий GitHub");
  await input.fill("https://secret@github.com/org/repo.git");
  await panel.getByRole("button", { name: "Получить версии" }).click();
  await panel.getByRole("alert").waitFor();
  assert.deepEqual(await page.evaluate(() => window.demoCalls), []);
  await input.fill(testUrl);
  await panel.getByRole("button", { name: "Получить версии" }).click();
  const refs = panel.getByLabel("Ветка или тег");
  await refs.waitFor();
  await refs.selectOption("refs/tags/v1");
  const commits = panel.getByRole("group", { name: "Последние коммиты" });
  await commits.getByText("<mark>Не HTML</mark>", { exact: true }).waitFor();
  assert.equal(await commits.locator("mark").count(), 0);
  assert.equal(await commits.getByRole("button").count(), 10);
  await page.evaluate(() => (window.newTag = true));
  await panel.getByRole("button", { name: "Обновить версии" }).click();
  await commits.getByText("bbbbbbbb").waitFor();
  await panel.getByRole("button", { name: "Подготовить версию" }).click();
  await panel.getByText("Версия подготовлена · aaaaaaaa").waitFor();
  await panel.getByRole("button", { name: "Открыть в VS Code" }).click();
  const calls = await page.evaluate(() => window.demoCalls);
  assert.deepEqual(calls.at(-2), [
    "demo_repo_prepare",
    { url: testUrl, sha: initial },
  ]);
  assert.deepEqual(calls.at(-1), [
    "demo_repo_open_vscode",
    { url: testUrl, sha: initial },
  ]);
  assert.equal(
    calls.some(([command]) => command.startsWith("demo_run_")),
    false,
  );
});

test("RoboCup panel is readable in narrow web mode without native controls", async (t) => {
  const { panel } = await openPanel(t, 780, false);
  assert.match(await panel.innerText(), /приложении PAcmaHS/);
  assert.equal(
    await panel.getByRole("button", { name: "Получить версии" }).isDisabled(),
    true,
  );
  assert.equal(
    await panel.getByRole("button", { name: "Запустить" }).isDisabled(),
    true,
  );
  const fits = await panel
    .locator(".robocup-panel")
    .evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  assert.equal(fits, true);
});

test("a running Demo stays attached to its selected simulator incarnation", async (t) => {
  const { page, panel } = await openPanel(t);
  await panel.getByRole("button", { name: "Получить версии" }).click();
  await panel.getByText("Выбрано aaaaaaaa").waitFor();
  await panel.getByRole("button", { name: "Подготовить версию" }).click();
  await panel.getByText("Версия подготовлена · aaaaaaaa").waitFor();
  await openSources(page);
  await page.locator("#k1-simulator").click();
  await page.locator("#simulator-start").click();
  await panel.getByText("Симулятор · Синий №1").waitFor();
  await panel.getByRole("button", { name: "Запустить", exact: true }).click();
  await panel.getByText("RoboCup Demo запущен · aaaaaaaa").waitFor();
  const first = await page.evaluate(
    () => window.demoCalls.find(([cmd]) => cmd === "demo_run_start")[1],
  );
  assert.deepEqual(first, {
    url: testUrl,
    sha: initial,
    target: {
      sessionId: "22222222-2222-4222-8222-222222222222",
      matchEpoch: 5,
      playerId: "blue-1",
      generation: 1,
    },
  });
  await page.evaluate(() => {
    window.demoPlayer = "red-1";
    window.selectionEpoch = 2;
  });
  await panel.getByText("Симулятор · Красный №1").waitFor();
  await panel.getByText("Код не запущен").waitFor();
  assert.equal(
    await panel.getByRole("button", { name: "Остановить" }).isDisabled(),
    true,
  );
  await page.evaluate(() => {
    window.demoPlayer = "blue-1";
    window.selectionEpoch = 3;
  });
  await panel.getByText("RoboCup Demo запущен · aaaaaaaa").waitFor();
  await panel.getByRole("button", { name: "Остановить" }).click();
  await panel.getByText("Код не запущен").waitFor();
  const calls = await page.evaluate(() => window.demoCalls);
  const mutations = calls.filter(([cmd]) =>
    ["demo_run_start", "demo_run_stop"].includes(cmd),
  );
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], [
    "demo_run_stop",
    {
      target: first.target,
      runId: "33333333-3333-4333-8333-333333333333",
    },
  ]);
});

test("a hardware profile visibly disables physical Demo actions", async (t) => {
  const { page, panel } = await openPanel(t);
  await openSources(page);
  await page
    .locator("#k1-robots button", { hasText: "Проверочный K1" })
    .click();
  await page.locator('#k1-profile-form button[type="submit"]').click();
  await panel.getByText("Проверочный K1", { exact: true }).waitFor();
  assert.match(await panel.innerText(), /запуск на K1 пока недоступны/);
  for (const name of [
    "Обновить на роботе",
    "Открыть на роботе",
    "Запустить",
    "Остановить",
  ])
    assert.equal(
      await panel.getByRole("button", { name, exact: true }).isDisabled(),
      true,
    );
  assert.deepEqual(await page.evaluate(() => window.demoCalls), []);
});
