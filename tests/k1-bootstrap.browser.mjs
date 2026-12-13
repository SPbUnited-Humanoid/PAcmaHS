import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openSources } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
async function setUp(page, serialSwitch = false) {
  await page.addInitScript((serialSwitch) => {
    window.robots = [
      {
        id: "blue",
        label: "Booster Alpha",
        serialNumber: "01032026080001",
        canPrepareBridges: true,
      },
      {
        id: "red",
        label: "Booster Beta",
        serialNumber: "01032026080002",
        canPrepareBridges: true,
      },
    ];
    window.isTauri = true;
    window.connectArgs = [];
    window.serialCalls = [];
    window.snapshotCount = 0;
    let active = null;
    let fallback = false;
    const missing = { status: "unavailable", reason: "no_sample" };
    const live = () => ({
      connection: {
        status: active ? "connected" : "disconnected",
        source: "stock_sdk",
      },
      profile: active,
      ...(fallback ? { stockPreviewAtMs: Date.now() } : {}),
      joints: {
        status: "available",
        sample: { receivedAtMs: Date.now(), value: [] },
      },
      head: { feedback: missing },
      imu: missing,
      temperatures: missing,
      battery: missing,
      camera: missing,
      odometry: missing,
    });
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 0,
      invoke: async (method, args) => {
        if (method === "k1_list_profiles")
          return { readerAvailable: true, profiles: window.robots };
        if (method === "k1_get_snapshot") {
          window.snapshotCount++;
          return live();
        }
        if (method === "k1_disconnect") {
          active = null;
          return live();
        }
        if (method === "k1_read_serial") {
          window.serialCalls.push(args.robotId);
          if (serialSwitch) {
            if (args.robotId === "blue")
              return new Promise((resolve) => {
                window.finishBlueSerial = () =>
                  resolve({ status: "verified", serial: "STALE_BLUE" });
              });
            if (!window.finishBegan) {
              window.finishBegan = true;
              return { status: "deferred" };
            }
            if (active?.id === "red") active = null;
            return { status: "mismatch" };
          }
          return {
            status: "verified",
            serial: {
              blue: "01032026080001",
              red: "01032026080002",
              green: "01032026080003",
            }[args.robotId],
          };
        }
        if (method === "k1_add_profile") {
          window.addArgs = args;
          const robot = {
            id: "green",
            label: args.label,
            canPrepareBridges: true,
          };
          window.robots.push(robot);
          return robot;
        }
        if (method === "k1_rename_profile") {
          const item = window.robots.find((p) => p.id === args.robotId);
          item.label = args.label;
          return item;
        }
        if (method === "k1_remove_profile") {
          window.removed = args.robotId;
          window.robots = window.robots.filter((p) => p.id !== args.robotId);
          if (active?.id === args.robotId) active = null;
          return null;
        }
        if (method !== "k1_connect_pinned") return null;
        window.connectArgs.push(args);
        if (!args.ssh) {
          active = window.robots.find((p) => p.id === args.robotId);
          fallback = active.id === "blue";
          return live();
        }
        if (args.ssh.kind === "saved") {
          throw {
            kind: "credentials",
            username: "booster",
            message: "Первый вход",
          };
        }
        return new Promise((resolve, reject) => {
          window.resolveSsh = () => {
            fallback = false;
            active = window.robots.find((p) => p.id === args.robotId);
            resolve(live());
          };
          window.rejectSsh = () =>
            reject({
              kind: "credentials",
              username: args.ssh.username,
              message: "Неверный пароль",
            });
          window.dropReaderDuringSsh = () => {
            active = null;
            reject({ kind: "error", message: "Мост не прислал данные" });
          };
        });
      },
    };
  }, serialSwitch);
  await page.goto(fixture.url);
  await openSources(page);
}

for (const width of [580, 1100])
  test(`K1 sidebar SSH appears only after fallback connects at ${width}px`, async () => {
    const page = await fixture.browser.newPage({
      viewport: { width, height: 650 },
    });
    try {
      page.setDefaultTimeout(4500);
      await setUp(page);
      const sidebar = page.locator(".source-bar");
      const size = (await sidebar.boundingBox()).width;
      await openSources(page);
      assert.equal((await sidebar.boundingBox()).width, size);
      assert.equal(await page.locator("#dashboard").isVisible(), true);
      assert.equal(
        await page
          .locator("#robot .robot-icon")
          .evaluate((icon) => icon.complete && icon.naturalWidth > 0),
        true,
      );
      const red = page.locator('[data-k1-profile-id="red"]');
      const connect = page.locator('#k1-profile-form button[type="submit"]');
      const ssh = page.locator("#k1-ssh-connect");
      assert.equal(
        await red.locator(".k1-robot-serial").textContent(),
        "01032026080002",
      );
      assert.equal(await ssh.isVisible(), false);
      await red.click();
      await connect.click();
      await page
        .locator("#state")
        .filter({ hasText: "Booster Beta" })
        .waitFor();
      await openSources(page);
      assert.equal(await ssh.isVisible(), false);
      await page.locator('[data-k1-profile-id="blue"]').click();
      assert.equal(await ssh.isVisible(), false);
      await connect.click();
      await openSources(page);
      await ssh.waitFor();
      await ssh.click();
      const dialog = page.locator("#k1-ssh-dialog");
      await dialog.waitFor();
      assert.equal(await page.locator("#k1-ssh-user").inputValue(), "booster");
      await page.locator("#k1-ssh-user").fill("operator");
      const password = page.locator("#k1-ssh-password");
      const submit = page.locator("#k1-ssh-submit");
      await password.fill("mock-old");
      await submit.click();
      await page.locator("#k1-ssh-working").waitFor();
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await password.inputValue(), "");
      await page.keyboard.press("Escape");
      assert.equal(await dialog.isVisible(), true);
      await page.evaluate(() => window.rejectSsh());
      await page.getByText("Неверный пароль").waitFor();
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await page.locator("#k1-ssh-user").inputValue(), "operator");
      await password.fill("mock-new");
      await submit.click();
      await page.locator("#k1-ssh-working").waitFor();
      await page.evaluate(() => window.resolveSsh());
      await dialog.waitFor({ state: "hidden" });
      await openSources(page);
      assert.equal(await ssh.isVisible(), false);
      assert.deepEqual(await page.evaluate(() => window.connectArgs), [
        { robotId: "red" },
        { robotId: "blue" },
        { robotId: "blue", ssh: { kind: "saved" } },
        {
          robotId: "blue",
          ssh: { kind: "password", username: "operator", password: "mock-old" },
        },
        {
          robotId: "blue",
          ssh: { kind: "password", username: "operator", password: "mock-new" },
        },
      ]);
    } finally {
      await page.close();
    }
  });

test("add a K1 from a dialog, fetch its serial, and rename or remove saved peers", async () => {
  const page = await fixture.browser.newPage();
  try {
    page.setDefaultTimeout(4500);
    await setUp(page);
    await openSources(page);
    const add = page.locator("#robot");
    await add.click();
    await page.locator("#k1-new-name").fill("Третий K1");
    await page.locator("#k1-new-address").fill("192.168.10.8");
    await page.locator("#k1-new-submit").click();
    await page.locator("#k1-new-dialog").waitFor({ state: "hidden" });
    await openSources(page);
    assert.deepEqual(await page.evaluate(() => window.addArgs), {
      label: "Третий K1",
      address: "192.168.10.8",
    });
    await page
      .locator('[data-k1-profile-id="green"]')
      .getByText("01032026080003")
      .waitFor();
    assert.equal(await page.locator("#k1-robots button").count(), 3);
    await add.click();
    await page.locator("#k1-tab-saved").click();
    await page.locator("#k1-saved-profile").selectOption("blue");
    await page.locator("#k1-saved-name").fill("Запасной");
    await page.locator("#k1-saved-save").click();
    await page.getByText("Имя сохранено.").waitFor();
    await page.locator("#k1-saved-profile").selectOption("red");
    await page.locator("#k1-saved-delete").click();
    assert.equal(await page.evaluate(() => window.removed ?? null), null);
    await page.locator("#k1-delete-yes").click();
    await page.getByText("Робот удалён из списка.").waitFor();
    await page.locator("#k1-saved-close").click();
    await openSources(page);
    assert.equal(await page.locator('[data-k1-profile-id="red"]').count(), 0);
    await page
      .locator('[data-k1-profile-id="blue"]')
      .getByText("Запасной")
      .waitFor();
    await page
      .locator('[data-k1-profile-id="blue"]')
      .getByText("01032026080001")
      .waitFor();
  } finally {
    await page.close();
  }
});

test("a deferred serial check retries on B and cannot publish A's stale answer", async () => {
  const page = await fixture.browser.newPage();
  try {
    page.setDefaultTimeout(4500);
    await setUp(page, true);
    const select = (id) => page.locator(`[data-k1-profile-id="${id}"]`).click();
    const connect = page.locator('#k1-profile-form button[type="submit"]');
    await select("blue");
    await connect.click();
    await page.waitForFunction(() => window.finishBlueSerial);
    await openSources(page);
    await select("red");
    await connect.click();
    await page.waitForFunction(() => window.serialCalls.includes("red"));
    await page.evaluate(() => window.finishBlueSerial());
    await page
      .locator("#state")
      .filter({ hasText: "другим серийным номером" })
      .waitFor();
    assert.equal(await page.locator("#k1-stop").isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.serialCalls), [
      "blue",
      "red",
      "red",
    ]);
    assert.equal(
      await page
        .locator('[data-k1-profile-id="blue"] .k1-robot-serial')
        .textContent(),
      "01032026080001",
    );
  } finally {
    await page.close();
  }
});

for (const cancelWith of ["Escape", "button"]) {
  test(`cancelling SSH with ${cancelWith} preserves the connected reader and its polling`, async () => {
    const page = await fixture.browser.newPage();
    try {
      page.setDefaultTimeout(4500);
      await setUp(page);
      await page.locator('[data-k1-profile-id="blue"]').click();
      await page.locator('#k1-profile-form button[type="submit"]').click();
      await openSources(page);
      await page.locator("#k1-ssh-connect").click();
      const dialog = page.locator("#k1-ssh-dialog");
      await dialog.waitFor();
      const before = await page.evaluate(() => window.snapshotCount);
      if (cancelWith === "Escape") await page.keyboard.press("Escape");
      else await page.locator("#k1-ssh-cancel").click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await page.locator("#k1-stop").isVisible(), true);
      assert.match(await page.locator("#state").textContent(), /Booster Alpha/);
      await page.waitForFunction(
        (before) => window.snapshotCount > before,
        before,
      );
      await page.locator("#k1-stop").click();
      await page
        .locator("#state")
        .filter({ hasText: "Нет подключения" })
        .waitFor();
    } finally {
      await page.close();
    }
  });
}

test("an SSH failure after replacement follows the native disconnected state", async () => {
  const page = await fixture.browser.newPage();
  try {
    page.setDefaultTimeout(4500);
    await setUp(page);
    await page.locator('[data-k1-profile-id="blue"]').click();
    await page.locator('#k1-profile-form button[type="submit"]').click();
    await openSources(page);
    await page.locator("#k1-ssh-connect").click();
    const dialog = page.locator("#k1-ssh-dialog");
    await dialog.waitFor();
    await page.locator("#k1-ssh-password").fill("mock-valid");
    await page.locator("#k1-ssh-submit").click();
    await page.waitForFunction(() => window.dropReaderDuringSsh);
    await page.evaluate(() => window.dropReaderDuringSsh());
    await page.getByText("Мост не прислал данные").waitFor();
    await page.locator("#k1-ssh-cancel").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#k1-stop").isVisible(), false);
    assert.match(await page.locator("#state").textContent(), /Нет подключения/);
  } finally {
    await page.close();
  }
});
